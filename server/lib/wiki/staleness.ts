/**
 * Staleness: which sections of which pages rest on graph facts that changed.
 * Pure SQL + hashing (no LLM), cheap enough to run on every page or index view.
 *
 * Cascade comes for free: fact keys are shared across pages, so deleting one
 * wrong relation, re-splitting a chunk or setting a preferred translation flags
 * every section, on every page, that was written from that fact.
 */
import { currentFp, indexGraph } from './facts'
import { loadChunks, relationsOf, type ScopeGraph } from './graph'
import type { FactRef, PageStaleness, StaleSection, WikiContext } from '../../../shared/wiki/types'
export type { PageStaleness, StaleSection }

export interface SectionFacts {
  pageId: number
  ordinal: number
  heading: string | null
  facts: FactRef[]
}

/** Stale sections per page id (pages with none are absent). */
export async function staleSections(db: D1Database, graph: ScopeGraph, sections: SectionFacts[]): Promise<Map<number, StaleSection[]>> {
  const chunkIds = new Set<number>()
  for (const s of sections) for (const f of s.facts) if (f.key.startsWith('chunk:')) chunkIds.add(Number(f.key.slice(6)))
  const chunks = await loadChunks(db, [...chunkIds])
  const index = indexGraph(graph)
  const out = new Map<number, StaleSection[]>()
  for (const s of sections) {
    const removed: string[] = []
    const changed: string[] = []
    for (const f of s.facts) {
      const fp = currentFp(f.key, graph, (id) => chunks.get(id)?.content, index)
      if (fp === null) removed.push(f.key)
      else if (fp !== f.fp) changed.push(f.key)
    }
    if (removed.length || changed.length) {
      out.set(s.pageId, [...(out.get(s.pageId) ?? []), { ordinal: s.ordinal, heading: s.heading, removed, changed }])
    }
  }
  return out
}

/** Relations of the subject the revision was not written from (keys), most-evidenced first. */
export function newFacts(graph: ScopeGraph, entityId: number, context: WikiContext | null): string[] {
  if (!context) return []
  const known = new Set([...(context.subjectFactKeys ?? []), ...context.facts.map((f) => f.key), ...context.passages.flatMap((p) => p.factKeys)])
  return relationsOf(graph, entityId)
    .filter((r) => !known.has(r.key))
    .map((r) => r.key)
}
