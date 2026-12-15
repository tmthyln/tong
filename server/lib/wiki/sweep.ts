/**
 * Wire change sweeps to the review workflow: used by the cron (server/index.ts),
 * the wiki index (lazy) and the manual "Review changes" button. Pure env access,
 * no cloudflare:* imports, so routes that use it still load in Node tests.
 */
import { sweepScope, type SweepResult } from './review'

export async function sweepAndReview(
  env: Env,
  scopeId: number,
  opts: { force?: boolean; trigger?: 'graph-change' | 'manual'; userId?: string | null } = {},
): Promise<SweepResult & { workflowId: string | null }> {
  const result = await sweepScope(env.DB, scopeId, opts)
  if (result.reviewIds.length === 0) return { ...result, workflowId: null }
  const instance = await env.GENERATE_WIKI_WORKFLOW.create({
    params: { scopeId, pageIds: [], mode: 'full', reviewIds: result.reviewIds, userId: opts.userId ?? null },
  })
  return { ...result, workflowId: instance.id }
}

/** Cron: sweep every scope that has at least one wiki page. Errors are logged per scope. */
export async function sweepAllWikis(env: Env): Promise<void> {
  const scopes = await env.DB.prepare('SELECT DISTINCT knowledge_scope_id AS id FROM wiki_page').all<{ id: number }>()
  for (const { id } of scopes.results) {
    try {
      const r = await sweepAndReview(env, id)
      if (r.status === 'reviewed') console.log(`[wiki] scope ${id}: ${r.reviewIds.length} page reviews (${JSON.stringify(r.changes)})`)
    } catch (err) {
      console.error(`[wiki] sweep of scope ${id} failed`, err)
    }
  }
}
