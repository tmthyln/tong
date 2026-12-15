/**
 * Content-addressed graph facts and their fingerprints, for staleness.
 *
 *   chunk:<id>                    content of a cited source chunk
 *   rel:<from>|<edge>|<to>        a lifted relation; fp over its evidence (chunk + quote), not row ids,
 *                                 so re-extraction that reproduces the same facts is not a change
 *   ent:<type>:<label>            a linked entity; fp over label/type/preferred translation
 *                                 (the subject's fp also covers its alias set)
 *
 * Keys never contain ids of extracted_entity rows, which churn on re-resolution.
 */
import { entityKey, type ScopeGraph, type WikiEntity, type WikiRelation } from './graph'
import type { FactRef } from '../../../shared/wiki/types'
export type { FactRef }

/** FNV-1a 32-bit, hex. Sync and dependency-free; collisions only cause a missed "changed". */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export const chunkFp = (content: string) => fnv1a(content)

export function relationFp(r: WikiRelation): string {
  return fnv1a(
    [...new Set(r.evidence.flatMap((e) => e.chunkIds.map((c) => `${c}:${e.explanation ?? ''}`)))].sort().join('\n'),
  )
}

export function entityFp(e: WikiEntity, withAliases: boolean): string {
  const parts = [e.type, e.label, e.preferredTranslation ?? '']
  if (withAliases) parts.push(e.aliases.map((a) => a.text).sort().join('/'))
  return fnv1a(parts.join('\t'))
}

export const subjectKey = (e: WikiEntity) => `subject:${entityKey(e.type, e.label)}`

/** Look up the current fingerprint of a fact key; null when the fact no longer exists. */
export function currentFp(
  key: string,
  graph: ScopeGraph,
  chunkContent: (chunkId: number) => string | undefined,
  index = indexGraph(graph),
): string | null {
  if (key.startsWith('chunk:')) {
    const c = chunkContent(Number(key.slice(6)))
    return c === undefined ? null : chunkFp(c)
  }
  if (key.startsWith('rel:')) {
    const r = index.relations.get(key)
    return r ? relationFp(r) : null
  }
  if (key.startsWith('subject:')) {
    const e = index.entities.get(key.slice(8))
    return e ? entityFp(e, true) : null
  }
  if (key.startsWith('ent:')) {
    const e = index.entities.get(key)
    return e ? entityFp(e, false) : null
  }
  return null
}

export function indexGraph(graph: ScopeGraph) {
  return {
    relations: new Map(graph.relations.map((r) => [r.key, r])),
    entities: new Map([...graph.entities.values()].map((e) => [entityKey(e.type, e.label), e])),
  }
}
