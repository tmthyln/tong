/**
 * Deterministic infobox from the graph (the Wikidata → Wikipedia half): no LLM,
 * so it is always current and every value carries its evidence chunks.
 */
import { relationsOf, type ScopeGraph } from './graph'

export interface InfoboxValue {
  /** Linked entity id, or null for a plain value. */
  entityId: number | null
  text: string
  /** Evidence chunk ids (first few) and quotes backing this value. */
  chunkIds: number[]
  quotes: string[]
}

export interface InfoboxRow {
  label: string
  values: InfoboxValue[]
}

export interface EdgeTypeName {
  name: string
  reverseName: string | null
}

/** MEMBER_OF → "Member of"; reverse names likewise. */
export function humanizeEdge(name: string): string {
  const s = name.toLowerCase().replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

const MAX_VALUES = 8

export function buildInfobox(graph: ScopeGraph, entityId: number, edgeTypes: EdgeTypeName[] = []): InfoboxRow[] {
  const e = graph.entities.get(entityId)
  if (!e) return []
  const reverse = new Map(edgeTypes.map((t) => [t.name, t.reverseName]))
  const rows: InfoboxRow[] = []
  const plain = (text: string, chunkIds: number[] = []): InfoboxValue => ({ entityId: null, text, chunkIds, quotes: [] })

  rows.push({ label: 'Type', values: [plain(e.type)] })
  if (e.preferredTranslation) rows.push({ label: 'English', values: [plain(e.preferredTranslation)] })
  const aliases = e.aliases.filter((a) => a.text !== e.label).slice(0, 6)
  if (aliases.length) {
    rows.push({
      label: 'Also called',
      values: aliases.map((a) => plain(a.text, firstChunks(e.mentions.filter((m) => m.text === a.text).map((m) => m.chunkId)))),
    })
  }
  const first = e.mentions[0]
  if (first) {
    rows.push({ label: 'First appearance', values: [plain(graph.documents.get(first.documentId)?.title ?? `Document ${first.documentId}`, [first.chunkId])] })
  }
  rows.push({ label: 'Appears in', values: [plain(`${e.documentIds.length} document${e.documentIds.length === 1 ? '' : 's'}, ${e.mentions.length} mentions`)] })

  // Relation rows, grouped by (direction, edge type), most-evidenced first.
  const groups = new Map<string, { label: string; values: Array<InfoboxValue & { n: number }> }>()
  for (const r of relationsOf(graph, entityId)) {
    const outgoing = r.from === entityId
    const other = graph.entities.get(outgoing ? r.to : r.from)
    if (!other) continue
    const label = outgoing ? humanizeEdge(r.edgeType) : reverse.get(r.edgeType) ? humanizeEdge(reverse.get(r.edgeType)!) : `${humanizeEdge(r.edgeType)} (of)`
    const gk = `${outgoing ? '>' : '<'}${r.edgeType}`
    let g = groups.get(gk)
    if (!g) groups.set(gk, (g = { label, values: [] }))
    g.values.push({
      entityId: other.id,
      text: other.label,
      chunkIds: firstChunks(r.evidence.flatMap((x) => x.chunkIds)),
      quotes: [...new Set(r.evidence.map((x) => x.explanation?.trim()).filter((x): x is string => !!x))].slice(0, 3),
      n: r.evidence.length,
    })
  }
  const relRows = [...groups.values()]
    .map((g) => ({ ...g, total: g.values.reduce((s, v) => s + v.n, 0) }))
    .sort((a, b) => b.total - a.total)
  for (const g of relRows) {
    rows.push({
      label: g.label,
      values: g.values
        .sort((a, b) => b.n - a.n)
        .slice(0, MAX_VALUES)
        .map(({ n: _n, ...v }) => v),
    })
  }
  return rows
}

function firstChunks(ids: number[], n = 3): number[] {
  return [...new Set(ids)].slice(0, n)
}
