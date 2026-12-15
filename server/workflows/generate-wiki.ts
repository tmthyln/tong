/**
 * Generate, regenerate and review wiki pages. Started by the wiki routes
 * (server/routes/wiki.ts) and the cron sweep (server/index.ts).
 *
 * - pageIds: per page draft → verify → save, each a retried step. Status goes
 *   generating → ready, or failed with the error.
 * - reviewIds: per change review, assess (none / revise / rewrite), then apply
 *   it when the scope's review policy allows (or `approved` says the user did):
 *   revise → an `update` revision, rewrite → a full one. Otherwise it is queued.
 * - talk: the critic reviews pages (critiques become talk threads; with
 *   draftCritiques the editor then answers each), the editor answers threads.
 */
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import { workersAiClient, type LlmClient } from '../lib/extraction/llm'
import { embedText } from '../lib/embedding'
import { draftPage, saveDraft, verifyDraft, type PageDraft } from '../lib/wiki/pipeline'
import { assessReview, autoApplies, REVIEW_MODEL } from '../lib/wiki/review'
import { getConfig, getPage, getRevision, getReview, setPageStatus, updateReview, type GenerationMode } from '../lib/wiki/store'
import { respondToThread, runCritic } from '../lib/wiki/talk-agents'

export interface GenerateWikiParams {
  scopeId: number
  pageIds: number[]
  mode: GenerationMode
  instructions?: string | null
  /** stale-sections mode: section ordinals per page id. */
  sections?: Record<string, number[]>
  /** Change reviews to assess and (policy permitting) apply. */
  reviewIds?: number[]
  /** The user approved these reviews' decisions: apply without re-assessing. */
  approved?: boolean
  /** feedback mode: the talk threads to address (default: every open one). */
  threadIds?: number[]
  /** Talk agents: critic on pages, editor on threads. */
  talk?: { critic?: number[]; editor?: number[]; draftCritiques?: boolean }
  userId: string | null
}

const LLM_RETRIES = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '5 minutes' } as const

export class GenerateWikiWorkflow extends WorkflowEntrypoint<Env, GenerateWikiParams> {
  async run(event: WorkflowEvent<GenerateWikiParams>, step: WorkflowStep) {
    const { pageIds, mode, instructions, sections, userId, reviewIds = [], approved, threadIds, talk } = event.payload
    const client = workersAiClient(this.env.AI)
    const results: Array<{ pageId?: number; reviewId?: number; revisionId?: number; decision?: string; error?: string }> = []

    for (const pageId of pageIds) {
      try {
        const revisionId = await this.generate(step, client, `${pageId}`, { pageId, mode, instructions, sections: sections?.[String(pageId)], threadIds }, userId)
        results.push({ pageId, revisionId })
      } catch (err) {
        results.push({ pageId, error: err instanceof Error ? err.message : String(err) })
      }
    }

    for (const reviewId of reviewIds) {
      try {
        const outcome = await step.do(`assess-${reviewId}`, LLM_RETRIES, async () => {
          const review = await getReview(this.env.DB, reviewId)
          if (!review?.pageId) return null
          const page = await getPage(this.env.DB, review.pageId)
          if (!page?.currentRevisionId) return null
          const config = await getConfig(this.env.DB, page.knowledgeScopeId)
          if (approved && review.decision && review.decision !== 'suggest') {
            return { pageId: page.id, decision: review.decision, sections: review.sections, apply: true }
          }
          const revision = await getRevision(this.env.DB, page.currentRevisionId)
          if (!revision) return null
          const a = await assessReview(client, revision, review.delta, page.entityLabel)
          const apply = autoApplies(config.reviewPolicy, a.decision)
          await updateReview(this.env.DB, reviewId, {
            decision: a.decision,
            sections: a.sections,
            rationale: a.rationale,
            model: REVIEW_MODEL,
            status: a.decision === 'none' ? 'assessed' : apply ? 'applying' : 'queued',
          })
          return { pageId: page.id, decision: a.decision, sections: a.sections, apply }
        })
        if (!outcome || outcome.decision === 'none' || !outcome.apply) {
          results.push({ reviewId, decision: outcome?.decision })
          continue
        }
        await step.do(`applying-${reviewId}`, async () => updateReview(this.env.DB, reviewId, { status: 'applying' }))
        const revisionId = await this.generate(
          step,
          client,
          `r${reviewId}`,
          { pageId: outcome.pageId, mode: outcome.decision === 'rewrite' ? 'full' : 'update', sections: outcome.sections, reviewId },
          userId,
        )
        await step.do(`applied-${reviewId}`, async () => updateReview(this.env.DB, reviewId, { status: 'applied', revisionId }))
        results.push({ reviewId, decision: outcome.decision, revisionId })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        await step.do(`review-fail-${reviewId}`, async () => updateReview(this.env.DB, reviewId, { status: 'failed', error: msg.slice(0, 500) }))
        results.push({ reviewId, error: msg })
      }
    }
    const editorQueue = [...(talk?.editor ?? [])]
    for (const pageId of talk?.critic ?? []) {
      try {
        const opened = await step.do(`critic-${pageId}`, LLM_RETRIES, async () => (await runCritic(this.env.DB, client, { pageId })).map((t) => t.id))
        results.push({ pageId, decision: `critic: ${opened.length} threads` })
        if (talk?.draftCritiques) editorQueue.push(...opened)
      } catch (err) {
        results.push({ pageId, error: err instanceof Error ? err.message : String(err) })
      }
    }
    for (const threadId of editorQueue) {
      try {
        await step.do(`editor-${threadId}`, LLM_RETRIES, async () => (await respondToThread(this.env.DB, client, { threadId })).id)
      } catch (err) {
        results.push({ error: `thread ${threadId}: ${err instanceof Error ? err.message : String(err)}` })
      }
    }
    return { results }
  }

  /** draft → verify → save as retried steps; marks the page failed on error (and rethrows). */
  private async generate(
    step: WorkflowStep,
    client: LlmClient,
    tag: string,
    req: { pageId: number; mode: GenerationMode; instructions?: string | null; sections?: number[]; reviewId?: number; threadIds?: number[] },
    userId: string | null,
  ): Promise<number> {
    const { pageId } = req
    try {
      await step.do(`start-${tag}`, async () => setPageStatus(this.env.DB, pageId, 'generating'))
      const draft = await step.do(`draft-${tag}`, LLM_RETRIES, async () => {
        const d = await draftPage(this.env.DB, req, { client, retrieve: (q, k) => this.retrieve(q, k), vectors: (ids) => this.vectors(ids) })
        return JSON.parse(JSON.stringify(d)) as PageDraft
      })
      const verified = await step.do(`verify-${tag}`, LLM_RETRIES, async () => JSON.parse(JSON.stringify(await verifyDraft(client, draft))) as PageDraft)
      return await step.do(`save-${tag}`, async () => saveDraft(this.env.DB, verified, userId))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await step.do(`fail-${tag}`, async () => setPageStatus(this.env.DB, pageId, 'failed', msg.slice(0, 500)))
      throw err
    }
  }

  /** Stored chunk embeddings (Vectorize getByIds, 20 per call). */
  private async vectors(chunkIds: number[]): Promise<Map<number, number[]>> {
    const out = new Map<number, number[]>()
    for (let i = 0; i < chunkIds.length; i += 20) {
      const got = await this.env.CHUNK_VECTORS.getByIds(chunkIds.slice(i, i + 20).map(String))
      for (const v of got) if (v.values) out.set(Number(v.id), Array.from(v.values as ArrayLike<number>))
    }
    return out
  }

  /** Semantic strategy: nearest chunk vectors to the query (scope filtering happens in assembleContext). */
  private async retrieve(query: string, topK: number): Promise<number[]> {
    const vector = await embedText(this.env, query, 'query')
    if (!vector) return []
    const res = await this.env.CHUNK_VECTORS.query(vector, { topK: Math.min(topK, 50), namespace: 'document' })
    return (res.matches ?? []).map((m) => parseInt(m.id, 10)).filter((n) => !Number.isNaN(n))
  }
}
