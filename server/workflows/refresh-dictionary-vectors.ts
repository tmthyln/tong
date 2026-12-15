import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import {
  ITEMS_PER_STEP, VectorPlanner, embedAndStoreVectors, forEachVectorSourcePage, loadExistingVectors, forgetVectors,
  type VectorItem,
} from '../lib/dictionary/vector-refresh'

// Builds / updates the DICT_VECTORS index for semantic dictionary search (#17):
// embeds every CEDICT entry whose text changed since its last vector, records keys
// in dictionary_entry_vector, and forgets keys of entries that are gone (their
// vectors stay: the index is shared with other environments).
// The first run embeds ~120k entries (~170 steps); later runs only what changed.
// Re-run after a CEDICT refresh. Work lists are staged in R2.

interface Params { jobId: string }

export class RefreshDictionaryVectorsWorkflow extends WorkflowEntrypoint<Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { jobId } = event.payload
    const prefix = `dictionary-vectors/${jobId}`
    const setJob = (fields: string, ...binds: (string | number)[]) =>
      this.env.DB.prepare(`UPDATE dictionary_vectors_job SET ${fields} WHERE id = ?`).bind(...binds, jobId).run()

    try {
      const { steps, total, removed } = await step.do('plan', async () => {
        await setJob(`stage = 'planning'`)
        // Chunks go to R2 as they fill, so the first build (~120k items) never sits in memory at once.
        const planner = new VectorPlanner(await loadExistingVectors(this.env))
        let steps = 0
        let total = 0
        const put = async (chunk: VectorItem[]) => {
          await this.env.DOCUMENTS.put(`${prefix}/embed-${steps++}.json`, JSON.stringify(chunk))
          total += chunk.length
        }
        await forEachVectorSourcePage(this.env, async (page) => {
          await planner.add(page)
          for (const chunk of planner.drain(ITEMS_PER_STEP)) await put(chunk)
        })
        const plan = planner.finish()
        if (plan.embed.length) await put(plan.embed)
        await this.env.DOCUMENTS.put(`${prefix}/remove.json`, JSON.stringify(plan.remove))
        await setJob(`stage = 'embedding', total = ?, processed = 0`, total)
        return { steps, total, removed: plan.remove.length }
      })

      for (let i = 0; i < steps; i++) {
        await step.do(`embed-${i}`, { retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' } }, async () => {
          const obj = await this.env.DOCUMENTS.get(`${prefix}/embed-${i}.json`)
          if (!obj) throw new Error(`missing ${prefix}/embed-${i}.json`)
          const items: VectorItem[] = await obj.json()
          await embedAndStoreVectors(this.env, items)
          // Cumulative, so a retried step can't count twice.
          await setJob(`processed = MAX(processed, ?)`, Math.min(total, (i + 1) * ITEMS_PER_STEP))
        })
      }

      await step.do('cleanup', async () => {
        await setJob(`stage = 'cleanup'`)
        const obj = await this.env.DOCUMENTS.get(`${prefix}/remove.json`)
        const keys: string[] = obj ? await obj.json() : []
        await forgetVectors(this.env, keys)
        await setJob(`removed = ?`, keys.length)
      })

      await step.do('finalize', async () => {
        await setJob(`status = 'completed', completed_at = datetime('now')`)
        const keys = [`${prefix}/remove.json`]
        for (let i = 0; i < steps; i++) keys.push(`${prefix}/embed-${i}.json`)
        await this.env.DOCUMENTS.delete(keys)
        return { total, removed }
      })
    } catch (err) {
      await step.do('mark-failed', async () => {
        await setJob(`status = 'failed', completed_at = datetime('now'), error = ?`, err instanceof Error ? err.message : String(err))
      })
      throw err
    }
  }
}
