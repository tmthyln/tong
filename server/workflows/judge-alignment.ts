/**
 * Judge stored alignments with the decision model (GLiDE over Fastino's API when FASTINO_API_KEY is set, else clef on
 * Workers AI). Starts by itself: for one chunk whenever its alignment is stored (`startChunkJudgement`), and for the
 * chunks still unjudged when a document is opened (POST /api/aligner/document/:id/judge).
 *
 * Per chunk, two steps: ask about every claim without a verdict (shared/alignment/judgement.ts), look for the
 * counterparts of the words left unlinked (shared/alignment/counterparts.ts) and store the verdicts —
 * over the alignment they were made of only — then hand the confirmed issues to the user's translation agent. Alignments
 * of anything but the chunk's current shared draft are skipped. Spend is metered from the judge's reported input tokens
 * and capped per document and day. Document runs are recorded as an `alignment_judgement` enrichment run.
 */
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import type { JudgeName } from '../../shared/alignment/clef'
import { askJudge, judgeClassification, type JudgeEnv } from '../lib/alignment-judge'
import {
  classifyRow, followUpIssues, isCurrentDraft, rowInput, saveJudgement, spentToday, type AlignmentRow,
} from '../lib/alignment-store'
import { completeEnrichmentRun, failEnrichmentRun } from '../lib/enrichment-run'
import { validatedIssues } from '../../shared/alignment/judgement'

export interface JudgeAlignmentParams {
  documentId: number
  /** Whose translation agent gets the confirmed issues; null = nobody yet (they are handed over when the document is opened). */
  userId: string | null
  /** The chunks to judge; absent = every stored alignment of the document. */
  chunkIds?: number[]
  /** The enrichment run to record the outcome in (document runs only). */
  runId: number | null
  /** Per document and day. */
  capUsd: number
  /** Absent in runs started before GLiDE: those were clef. */
  judge?: JudgeName
}

interface ChunkResult {
  judged: number
  issues: number
  kickedBack: number
  recovered: number
  usd: number
  truncated: boolean
}

const RETRIES = { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' } } as const

export class JudgeAlignmentWorkflow extends WorkflowEntrypoint<Env, JudgeAlignmentParams> {
  async run(event: WorkflowEvent<JudgeAlignmentParams>, step: WorkflowStep) {
    const { documentId, userId, runId, capUsd, chunkIds } = event.payload
    const judge = event.payload.judge ?? 'clef'
    try {
      const chunks = await step.do('list-chunks', async () => {
        const { results } = await this.env.DB.prepare(
          `SELECT a.text_chunk_id AS id, a.model FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
           WHERE t.source_document_id = ?1 AND a.classification IS NOT NULL AND a.source_text IS NOT NULL
             AND (?2 IS NULL OR a.text_chunk_id IN (SELECT value FROM json_each(?2)))
           ORDER BY t.chunk_order`,
        ).bind(documentId, chunkIds ? JSON.stringify(chunkIds) : null).all<{ id: number; model: string }>()
        return results
      })

      const results: ChunkResult[] = []
      let failure: string | null = null
      for (const ch of chunks) {
        try {
          const r = await step.do(`judge-chunk-${ch.id}`, RETRIES, () => this.judgeChunk(documentId, ch.id, ch.model, capUsd, judge))
          results.push(r)
          if (r.issues && userId) await step.do(`follow-up-${ch.id}`, RETRIES, () => this.followUp(documentId, ch.id, ch.model, userId))
          if (r.truncated) break
        } catch (err) {
          // one chunk's failure must not leave the rest of the document unjudged; it stays pending and is tried again
          // the next time the document is opened or the draft changes
          failure ??= `chunk ${ch.id}: ${err instanceof Error ? err.message : String(err)}`
          console.error('[judge]', failure)
        }
      }

      const sum = (f: (r: ChunkResult) => number) => results.reduce((s, r) => s + f(r), 0)
      const summary = {
        chunks: results.length, chunksAligned: chunks.length, claimsJudged: sum((r) => r.judged), issues: sum((r) => r.issues),
        kickedBack: sum((r) => r.kickedBack), recovered: sum((r) => r.recovered), usd: Math.round(sum((r) => r.usd) * 1e4) / 1e4, capUsd,
        truncated: results.some((r) => r.truncated),
      }
      if (failure) throw new Error(failure)
      if (runId != null) await step.do('complete', () => completeEnrichmentRun(this.env.DB, runId, summary))
    } catch (err) {
      if (runId != null) await step.do('fail', () => failEnrichmentRun(this.env.DB, runId, err instanceof Error ? err.message : String(err)))
      throw err
    }
  }

  private row(chunkId: number, model: string) {
    return this.env.DB.prepare('SELECT * FROM chunk_alignment WHERE text_chunk_id = ? AND model = ?').bind(chunkId, model).first<AlignmentRow>()
  }

  private async judgeChunk(documentId: number, chunkId: number, model: string, capUsd: number, judge: JudgeName): Promise<ChunkResult> {
    const none: ChunkResult = { judged: 0, issues: 0, kickedBack: 0, recovered: 0, usd: 0, truncated: false }
    const row = await this.row(chunkId, model)
    if (!row || !(await isCurrentDraft(this.env.DB, row))) return none
    // reclassified first: rules or preferred translations may have changed since it was stored
    const [inp, c] = await Promise.all([rowInput(this.env.DB, row), classifyRow(this.env.DB, row, row)])
    if (!inp || !c) return none
    const budget = capUsd - (await spentToday(this.env.DB, documentId))
    const r = await judgeClassification((state, questions) => askJudge(this.env as JudgeEnv, judge, state, questions), judge, inp, c, budget)
    const saved = await saveJudgement(this.env.DB, row, r.classification)
    const issues = saved ? validatedIssues(r.classification).length : 0
    if (r.error && saved) throw new Error(r.error) // the verdicts so far are stored: the retry asks only for the rest
    // reported per run in the summary and per chunk in the classification (`judged.spent`)
    return { judged: r.judged, issues, kickedBack: r.kickedBack, recovered: r.recovered, usd: r.usd, truncated: r.truncated }
  }

  private async followUp(documentId: number, chunkId: number, model: string, userId: string): Promise<number> {
    const row = await this.row(chunkId, model)
    const c = row?.classification ? await classifyRow(this.env.DB, row, row) : null
    if (!row || !c || !(await isCurrentDraft(this.env.DB, row))) return 0 // edited since: its own run follows
    return followUpIssues(this.env, userId, documentId, row, c)
  }
}
