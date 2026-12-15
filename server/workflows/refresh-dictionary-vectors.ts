import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import {
  ITEMS_PER_STEP, VectorPlanner, embedAndStoreVectors, forEachVectorSourcePage, loadExistingVectors, removeVectors,
  type VectorItem,
} from '../lib/dictionary/vector-refresh'

// Builds / updates the DICT_VECTORS index for semantic dictionary search (#17):
// embeds every CEDICT entry whose text changed since its last vector, deletes the
// vectors of entries that are gone, and records keys in dictionary_entry_vector.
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
        const planner = new VectorPlanner(await loadExistingVectors(this.env))
        await forEachVectorSourcePage(this.env, (page) => planner.add(page))
        const plan = planner.finish()
        const steps = Math.ceil(plan.embed.length / ITEMS_PER_STEP)
        await Promise.all([
          this.env.DOCUMENTS.put(`${prefix}/remove.json`, JSON.stringify(plan.remove)),
          ...Array.from({ length: steps }, (_, i) =>
            this.env.DOCUMENTS.put(`${prefix}/embed-${i}.json`, JSON.stringify(plan.embed.slice(i * ITEMS_PER_STEP, (i + 1) * ITEMS_PER_STEP)))),
        ])
        await setJob(`stage = 'embedding', total = ?, processed = 0`, plan.embed.length)
        return { steps, total: plan.embed.length, removed: plan.remove.length }
      })

      for (let i = 0; i < steps; i++) {
        await step.do(`embed-${i}`, { retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' } }, async () => {
          const obj = await this.env.DOCUMENTS.get(`${prefix}/embed-${i}.json`)
          if (!obj) throw new Error(`missing ${prefix}/embed-${i}.json`)
          const items: VectorItem[] = await obj.json()
          await embedAndStoreVectors(this.env, items)
          await setJob(`processed = processed + ?`, items.length)
        })
      }

      await step.do('cleanup', async () => {
        await setJob(`stage = 'cleanup'`)
        const obj = await this.env.DOCUMENTS.get(`${prefix}/remove.json`)
        const keys: string[] = obj ? await obj.json() : []
        await removeVectors(this.env, keys)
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
