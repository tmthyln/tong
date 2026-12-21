/**
 * Align a document's current drafts on the server (server/lib/server-aligner.ts; the aligner container), after an import
 * or a background retranslation. One step per chunk; each stored alignment starts its own judge run
 * (JudgeAlignmentWorkflow). Recorded as an `alignment` enrichment run, which is also how an open page knows to leave the
 * document's unaligned drafts to the server and to look for results.
 */
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import { MODEL_ID } from '../../src/aligner/config'
import { completeEnrichmentRun, failEnrichmentRun, startEnrichmentRun } from '../lib/enrichment-run'
import { alignChunk, containerAligner, type AlignDocumentParams, type AlignOutcome } from '../lib/server-aligner'

/** A cold container (start + 195 MB model) and other documents' passages ahead in its queue fit in one attempt. */
const CHUNK_STEP = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '10 minutes' } as const

export class AlignDocumentWorkflow extends WorkflowEntrypoint<Env, AlignDocumentParams> {
  async run(event: WorkflowEvent<AlignDocumentParams>, step: WorkflowStep) {
    const { documentId, chunkIds, userId, reason } = event.payload
    // The user who set the term usually still has the page open, and its browser aligns what lands: let it go first.
    if (reason === 'retranslation') await step.sleep('let an open page go first', '1 minute')

    const chunks = await step.do('list-chunks', async () => {
      const { results } = await this.env.DB.prepare(
        `SELECT id FROM text_chunk WHERE source_document_id = ?1 AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2))) ORDER BY chunk_order`,
      ).bind(documentId, chunkIds ? JSON.stringify(chunkIds) : null).all<{ id: number }>()
      return results.map((r) => r.id)
    })
    if (!chunks.length) return

    const runId = await step.do('start-run', () => startEnrichmentRun(this.env.DB, {
      documentId, kind: 'alignment', model: MODEL_ID, params: { reason, chunk_count: chunks.length }, ontology: [],
    }))
    const outcomes: Partial<Record<AlignOutcome, number>> = {}
    let failed = 0, failure = ''
    for (const id of chunks) {
      try {
        const o = await step.do(`align-chunk-${id}`, CHUNK_STEP, () => alignChunk(this.env, id, userId ?? null, containerAligner(this.env, documentId)))
        outcomes[o] = (outcomes[o] ?? 0) + 1
      } catch (e) {
        failed++
        failure ||= e instanceof Error ? e.message : String(e)
        // the container cannot be reached at all: don't wait out every other chunk's retries as well
        if (failed === 3 && !outcomes.aligned) break
      }
    }
    await step.do('finish-run', () => (failed
      ? failEnrichmentRun(this.env.DB, runId, `${failed} of ${chunks.length} passages not aligned: ${failure}`)
      : completeEnrichmentRun(this.env.DB, runId, outcomes)))
  }
}
