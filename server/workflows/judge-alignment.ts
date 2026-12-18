/**
 * Judge a whole document's stored alignments with the mistranslation judge (on demand: POST /api/aligner/document/:id/judge;
 * GLiDE over Fastino's API when FASTINO_API_KEY is set, else clef on Workers AI: the route picks it and passes it here).
 *
 * One step per chunk: judge its not-yet-judged aligned content groups (concurrency 8), merge the verdicts into the
 * stored classification, and hand new mistranslations to the user's translation agent. Spend is metered from the judge's
 * reported input tokens and capped per run (JUDGE_CAP_USD); once the cap is near, the remaining groups are left
 * unjudged and the run is marked truncated. Recorded as a `alignment_judgement` enrichment run.
 */
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import { JUDGES, type JudgeName } from '../../shared/alignment/clef'
import { applyVerdicts, judgeGroup, judgeTargets, mapLimitUntil, type Verdict } from '../lib/alignment-judge'
export { JUDGE_CAP_USD } from '../lib/alignment-judge'
import { followUpIssues, parseClassification, type AlignmentRow } from '../lib/alignment-store'
import { completeEnrichmentRun, failEnrichmentRun } from '../lib/enrichment-run'
import type { Span, Link } from '../../shared/alignment/types'

const CONCURRENCY = 8

export interface JudgeAlignmentParams {
  documentId: number
  userId: string
  runId: number
  capUsd: number
  /** Absent in runs started before GLiDE: those were clef. */
  judge?: JudgeName
}

interface ChunkResult {
  chunkId: number
  judged: number
  mistranslations: number
  usd: number
  truncated: boolean
}

export class JudgeAlignmentWorkflow extends WorkflowEntrypoint<Env, JudgeAlignmentParams> {
  async run(event: WorkflowEvent<JudgeAlignmentParams>, step: WorkflowStep) {
    const { documentId, userId, runId, capUsd } = event.payload
    const judge = event.payload.judge ?? 'clef'
    try {
      const chunks = await step.do('list-chunks', async () => {
        const { results } = await this.env.DB.prepare(
          `SELECT a.text_chunk_id AS id, a.model FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
           WHERE t.source_document_id = ? AND a.classification IS NOT NULL AND a.source_text IS NOT NULL
           ORDER BY t.chunk_order`,
        ).bind(documentId).all<{ id: number; model: string }>()
        return results
      })

      let spent = 0
      const results: ChunkResult[] = []
      for (const ch of chunks) {
        const remaining = capUsd - spent
        const r = await step.do(`judge-chunk-${ch.id}`, { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' } },
          () => this.judgeChunk(ch.id, ch.model, userId, remaining, judge))
        results.push(r)
        spent += r.usd
        if (r.truncated) break
      }

      const summary = {
        chunks: results.length, chunksAligned: chunks.length,
        groupsJudged: results.reduce((s, r) => s + r.judged, 0),
        mistranslations: results.reduce((s, r) => s + r.mistranslations, 0),
        usd: Math.round(spent * 1e4) / 1e4, capUsd, truncated: results.some((r) => r.truncated),
      }
      await step.do('complete', () => completeEnrichmentRun(this.env.DB, runId, summary))
    } catch (err) {
      await step.do('fail', () => failEnrichmentRun(this.env.DB, runId, err instanceof Error ? err.message : String(err)))
      throw err
    }
  }

  private async judgeChunk(chunkId: number, model: string, userId: string, budgetUsd: number, judge: JudgeName): Promise<ChunkResult> {
    const row = await this.env.DB.prepare('SELECT * FROM chunk_alignment WHERE text_chunk_id = ? AND model = ?')
      .bind(chunkId, model).first<AlignmentRow>()
    const c = parseClassification(row?.classification ?? null)
    if (!row || !c || row.source_text == null || row.target_text == null) return { chunkId, judged: 0, mistranslations: 0, usd: 0, truncated: false }
    const a = JSON.parse(row.alignment) as { srcWords: Span[]; tgtWords: Span[]; links: Link[] }
    const targets = judgeTargets(c)
    let tokens = 0
    const { pricePerM, tokensPerGroup } = JUDGES[judge]
    const usd = () => (tokens * pricePerM) / 1e6
    // stop before a request could take the run over the cap (each group ~tokensPerGroup tokens, CONCURRENCY in flight)
    const margin = (CONCURRENCY * tokensPerGroup * pricePerM) / 1e6
    const overBudget = () => usd() + margin > budgetUsd
    const verdicts = await mapLimitUntil(targets, CONCURRENCY, overBudget, async (k): Promise<Verdict> => {
      const v = await judgeGroup(this.env, judge, row.source_text!, row.target_text!, a.srcWords, a.tgtWords, c.groups[k]!)
      tokens += v.tokens
      return { k, type: v.type, p: v.p, pShift: v.pShift }
    })
    const truncated = verdicts.length < targets.length
    let next = c
    if (verdicts.length) {
      next = applyVerdicts(c, verdicts, row.source_text, row.target_text, a.srcWords, a.tgtWords, new Date().toISOString(), judge)
      await this.env.DB.prepare('UPDATE chunk_alignment SET classification = ? WHERE text_chunk_id = ? AND model = ?')
        .bind(JSON.stringify(next), chunkId, model).run()
    }
    // The run is the only path from alignment issues to the agent (stored alignments are not followed up): hand over the
    // deterministic checks' issues too, including in chunks with nothing left to judge. ('clef' tags the meaning judge's
    // issues, whichever model ran.)
    try {
      await followUpIssues(this.env, userId, chunkId, model, row.source_text, row.target_text, next,
        JSON.parse(row.followed_up ?? '[]') as string[], verdicts.length ? 'clef' : 'checks')
    } catch (err) {
      console.error('[judge] agent follow-up failed', chunkId, err) // the judgement itself is stored; don't retry the step for this
    }
    return {
      chunkId, judged: verdicts.length, usd: usd(), truncated,
      mistranslations: verdicts.filter((v) => v.type === 'shifted').length,
    }
  }
}

