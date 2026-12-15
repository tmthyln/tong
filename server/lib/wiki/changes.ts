/**
 * Change detection for the wiki (spec §6.2): the scope's fact map is compared
 * with the snapshot taken at its last review, and the difference is split into
 * one delta per page it touches. Detection is event-agnostic: ingest,
 * coreference re-runs, entity edits, manual deletes and promotion re-runs all
 * show up the same way, so no pipeline needs a hook.
 *
 * Fact map keys (values are fingerprints unless noted):
 *   rel:<a>|<EDGE>|<b>     relationFp (evidence chunks + quotes)
 *   ent:<TYPE>:<label>     entityFp with aliases (names, preferred translation)
 *   appear:<TYPE>:<label>  the entity's document ids, comma-joined (readable, so a diff names new documents)
 */
import { entityFp, fnv1a, relationFp } from './facts'
import { entityKey, resolvePageEntity, type ScopeGraph } from './graph'
import { rankEntities, selectPages } from './selection'
import type { PageDelta, StoredSection } from '../../../shared/wiki/types'

export type FactMap = Record<string, string>

/**
 * The scope's facts, content-addressed: `rel:` relations, `ent:` entities (names),
 * `appear:` the documents an entity appears in, and `elig:` the entities eligible
 * for a page (so "newly eligible" is an added key, mention counts included).
 */
export function scopeFactMap(graph: ScopeGraph, opts: { excludedTypes?: string[] } = {}): FactMap {
  const out: FactMap = {}
  for (const c of rankEntities(graph, { excludedTypes: opts.excludedTypes })) if (c.eligible) out[`elig:${c.type}:${c.label}`] = '1'
  for (const r of graph.relations) out[r.key] = relationFp(r)
  for (const e of graph.entities.values()) {
    out[entityKey(e.type, e.label)] = entityFp(e, true)
    out[`appear:${e.type}:${e.label}`] = [...e.documentIds].sort((a, b) => a - b).join(',')
  }
  return out
}

export function factMapFp(map: FactMap): string {
  return fnv1a(
    Object.keys(map)
      .sort()
      .map((k) => `${k}=${map[k]}`)
      .join('\n'),
  )
}

export interface ScopeDiff {
  added: string[]
  removed: string[]
  changed: string[]
}

export function diffFactMaps(before: FactMap, after: FactMap): ScopeDiff {
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const k of Object.keys(after)) {
    if (!(k in before)) added.push(k)
    else if (before[k] !== after[k]) changed.push(k)
  }
  for (const k of Object.keys(before)) if (!(k in after)) removed.push(k)
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() }
}

export const isEmptyDiff = (d: ScopeDiff) => d.added.length + d.removed.length + d.changed.length === 0

/** rel:a|EDGE|b → [a, EDGE, b] */
export function parseRelKey(key: string): [string, string, string] | null {
  if (!key.startsWith('rel:')) return null
  const [a, e, b] = key.slice(4).split('|')
  return a !== undefined && e !== undefined && b !== undefined ? [a, e, b] : null
}

/** ent: / appear: / elig:TYPE:label → [TYPE, label] (types may contain dots, never colons). */
export function parseEntKey(key: string): [string, string] | null {
  const m = /^(?:ent|appear|elig):([^:]+):(.*)$/.exec(key)
  return m ? [m[1], m[2]] : null
}

export interface PageForDelta {
  pageId: number
  entityId: number | null
  label: string
  type: string
  aliases: string[]
  sections: StoredSection[]
}

/**
 * The slice of a scope diff that concerns one page: facts on its subject, facts
 * its sections were written from, entities it links (changes/removals only),
 * and documents its subject newly appears in. Relations whose other end has an
 * excluded type (states, times) are ignored: they would trigger reviews on
 * extraction noise. Returns null when nothing touches the page.
 */
export function pageDelta(
  page: PageForDelta,
  diff: ScopeDiff,
  before: FactMap,
  after: FactMap,
  graph: ScopeGraph,
  opts: { excludedTypes?: string[]; documentTitle?: (id: number) => string } = {},
): PageDelta | null {
  const subject = resolvePageEntity(graph, { entityId: page.entityId, label: page.label, type: page.type, aliases: page.aliases })
  const label = subject?.label ?? page.label
  const type = subject?.type ?? page.type
  const used = new Set(page.sections.flatMap((s) => s.facts.map((f) => f.key)))
  const linkedEnt = new Set([...used].filter((k) => k.startsWith('ent:')))
  const excluded = new Set(opts.excludedTypes ?? [])
  const typeOf = typeIndex(graph, before)
  const title = opts.documentTitle ?? ((id: number) => graph.documents.get(id)?.title ?? `Document ${id}`)

  const touches = (key: string, kind: 'added' | 'removed' | 'changed'): boolean => {
    const rel = parseRelKey(key)
    if (rel) {
      const [a, , b] = rel
      if (a !== label && b !== label) return used.has(key) && kind !== 'added'
      const other = a === label ? b : a
      return !excluded.has(typeOf(other) ?? '')
    }
    if (key === entityKey(type, label) || key === `appear:${type}:${label}`) return kind !== 'added'
    return kind !== 'added' && linkedEnt.has(key)
  }
  const added = diff.added.filter((k) => touches(k, 'added'))
  const removed = diff.removed.filter((k) => touches(k, 'removed'))
  const changed = diff.changed.filter((k) => touches(k, 'changed'))
  if (added.length + removed.length + changed.length === 0) return null

  const lines: string[] = []
  const chunkIds: number[] = []
  const relByKey = new Map(graph.relations.map((r) => [r.key, r]))
  for (const k of [...added, ...changed]) {
    const rel = parseRelKey(k)
    if (rel) {
      const r = relByKey.get(k)
      const quote = r?.evidence.find((e) => e.explanation)?.explanation?.trim()
      const docs = [...new Set(r?.evidence.map((e) => e.documentId) ?? [])].map(title)
      lines.push(
        `${added.includes(k) ? '+' : '~'} ${rel[0]} —${rel[1]}→ ${rel[2]}${added.includes(k) ? '' : ' (evidence changed)'}${quote ? `: 「${quote}」` : ''}${docs.length ? ` in 《${docs.join('》《')}》` : ''}`,
      )
      for (const e of r?.evidence ?? []) for (const c of e.chunkIds) if (!chunkIds.includes(c)) chunkIds.push(c)
      continue
    }
    const ent = parseEntKey(k)
    if (!ent) continue
    if (k.startsWith('appear:')) {
      const old = new Set((before[k] ?? '').split(',').filter(Boolean).map(Number))
      const now = (after[k] ?? '').split(',').filter(Boolean).map(Number)
      const fresh = now.filter((d) => !old.has(d))
      const gone = [...old].filter((d) => !now.includes(d))
      if (fresh.length) lines.push(`+ ${ent[1]} now also appears in 《${fresh.map(title).join('》《')}》`)
      if (gone.length) lines.push(`− ${ent[1]} no longer appears in ${gone.length} document${gone.length === 1 ? '' : 's'} (removed or re-resolved)`)
      if (subject && ent[1] === label) {
        for (const d of fresh) for (const m of subject.mentions.filter((x) => x.documentId === d).slice(0, 4)) if (!chunkIds.includes(m.chunkId)) chunkIds.push(m.chunkId)
      }
    } else {
      const e = [...graph.entities.values()].find((x) => x.type === ent[0] && x.label === ent[1])
      lines.push(
        `~ ${ent[1]}: names changed${e?.preferredTranslation ? ` (preferred translation "${e.preferredTranslation}")` : ''}${e ? `; also called ${e.aliases.slice(0, 5).map((a) => a.text).join(', ')}` : ''}`,
      )
    }
  }
  for (const k of removed) {
    const rel = parseRelKey(k)
    const ent = parseEntKey(k)
    if (rel) lines.push(`− ${rel[0]} —${rel[1]}→ ${rel[2]} (no longer in the knowledge graph)`)
    else if (ent && k.startsWith('ent:')) lines.push(`− ${ent[1]} (${ent[0]}) is no longer an entity (deleted, merged or renamed)`)
  }
  return { added, removed, changed, lines, chunkIds: chunkIds.slice(0, 12) }
}

function typeIndex(graph: ScopeGraph, before: FactMap): (label: string) => string | null {
  const m = new Map<string, string>()
  for (const k of Object.keys(before)) {
    const e = k.startsWith('ent:') ? parseEntKey(k) : null
    if (e && !m.has(e[1])) m.set(e[1], e[0])
  }
  for (const e of graph.entities.values()) m.set(e.label, e.type)
  return (label) => m.get(label) ?? null
}

/**
 * Entities without a page that became eligible for one: their `elig:` key is new.
 * A snapshot from before `elig:` keys existed announces nothing (rather than every
 * candidate at once); they are all listed under Suggested anyway.
 */
export function newlyEligible(
  graph: ScopeGraph,
  diff: ScopeDiff,
  pageEntityIds: Set<number>,
  opts: { excludedTypes?: string[]; before?: FactMap } = {},
): Array<{ entityId: number; label: string; type: string }> {
  if (opts.before && !Object.keys(opts.before).some((k) => k.startsWith('elig:'))) return []
  const fresh = new Set(diff.added.filter((k) => k.startsWith('elig:')).map((k) => parseEntKey(k)?.join(':')))
  return selectPages(graph, { excludedTypes: opts.excludedTypes })
    .filter((c) => !pageEntityIds.has(c.entityId) && fresh.has(`${c.type}:${c.label}`))
    .map((c) => ({ entityId: c.entityId, label: c.label, type: c.type }))
}

