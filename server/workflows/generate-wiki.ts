/**
 * Generate (or regenerate) wiki pages: per page draft → verify → save, each a
 * retried step. Started by the wiki routes (server/routes/wiki.ts). Page status
 * goes generating → ready, or failed with the error.
 */
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import { workersAiClient } from '../lib/extraction/llm'
import { embedText } from '../lib/embedding'
import { draftPage, saveDraft, verifyDraft, type PageDraft } from '../lib/wiki/pipeline'
import { setPageStatus, type GenerationMode } from '../lib/wiki/store'

export interface GenerateWikiParams {
  scopeId: number
  pageIds: number[]
  mode: GenerationMode
  instructions?: string | null
  /** stale-sections mode: section ordinals per page id. */
  sections?: Record<string, number[]>
  userId: string | null
}

const LLM_RETRIES = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '5 minutes' } as const

export class GenerateWikiWorkflow extends WorkflowEntrypoint<Env, GenerateWikiParams> {
  async run(event: WorkflowEvent<GenerateWikiParams>, step: WorkflowStep) {
    const { pageIds, mode, instructions, sections, userId } = event.payload
    const client = workersAiClient(this.env.AI)
    const results: Array<{ pageId: number; revisionId?: number; error?: string }> = []

    for (const pageId of pageIds) {
      try {
        await step.do(`start-${pageId}`, async () => setPageStatus(this.env.DB, pageId, 'generating'))
        const draft = await step.do(`draft-${pageId}`, LLM_RETRIES, async () => {
          const d = await draftPage(
            this.env.DB,
            { pageId, mode, instructions, sections: sections?.[String(pageId)] },
            { client, retrieve: (q, k) => this.retrieve(q, k) },
          )
          return JSON.parse(JSON.stringify(d)) as PageDraft
        })
        const verified = await step.do(`verify-${pageId}`, LLM_RETRIES, async () =>
          JSON.parse(JSON.stringify(await verifyDraft(client, draft))) as PageDraft,
        )
        const revisionId = await step.do(`save-${pageId}`, async () => saveDraft(this.env.DB, verified, userId))
        results.push({ pageId, revisionId })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        await step.do(`fail-${pageId}`, async () => setPageStatus(this.env.DB, pageId, 'failed', msg.slice(0, 500)))
        results.push({ pageId, error: msg })
      }
    }
    return { results }
  }

  /** Semantic strategy: nearest chunk vectors to the query (scope filtering happens in assembleContext). */
  private async retrieve(query: string, topK: number): Promise<number[]> {
    const vector = await embedText(this.env, query, 'query')
    if (!vector) return []
    const res = await this.env.CHUNK_VECTORS.query(vector, { topK: Math.min(topK, 50), namespace: 'document' })
    return (res.matches ?? []).map((m) => parseInt(m.id, 10)).filter((n) => !Number.isNaN(n))
  }
}
