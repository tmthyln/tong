// Advanced dictionary search: ranked sequences of entries that together cover
// the whole query — "woaini" → 我 爱 你, "喝[water]" → 喝 水, "我?你",
// "北京大学图书馆" → 北京大学 图书馆, a pasted sentence with punctuation.
//
// The query's tokens form a chain of positions; every dictionary entry that
// matches a contiguous stretch of them becomes an edge, and a k-best Viterbi
// pass over the chain ranks complete paths by the sum of the entries' unigram
// log-probabilities (word frequency), so fewer, commoner words win. Stretches
// no entry covers become "unmatched" gaps instead of failing the whole query.

import { parseQuery, isAnchor, type PosToken, type QueryPart } from '../../../shared/dictionary/query'
import { entryForm, matchTokens, matchedScript } from '../../../shared/dictionary/match'
import { plainPinyin } from '../../../shared/dictionary/pinyin'
import {
  ENTRY_COLUMNS, ENTRY_FROM, ENTRY_ORDER, FREQ_TOTAL, candidateCondition, ftsDefinitionQuery,
  definitionTier, isCrossReference, fetchDefinitions, type DictEntry, type EntryRow,
} from './entries'

export interface SequenceSegment {
  kind: 'word' | 'unmatched' | 'separator'
  /** Headword (in the script the query used) or the query text for gaps/separators. */
  text: string
  /** Offsets of the query text this segment covers. */
  from: number
  to: number
  /** Entries for this word (several readings / homographs); [] for gaps and separators. */
  entries: DictEntry[]
}

export interface Sequence {
  segments: SequenceSegment[]
  score: number
}

export interface SequenceResult {
  query: string
  parts: QueryPart[]
  errors: string[]
  segmentations: Sequence[]
}

const MAX_SPAN = 12          // positions one entry may cover
const SPAN_LIMIT = 60        // candidates per wildcard span
const GLOSS_LIMIT = 30       // candidates per English word slot
const BEAM = 24              // partial paths kept per position
const UNMATCHED_SCORE = -25  // below any real word (log(1/FREQ_TOTAL) ≈ -17.9)
// English word slots: how far a definition match sits from "this word means X".
const GLOSS_TIER_PENALTY = [0, -2, -4, -6]
const GLOSS_SENSE_PENALTY = 0.6   // per definition before the matching one

interface Edge {
  i: number
  j: number
  /** Query offsets covered (set once the edge list is complete). */
  from: number
  to: number
  kind: SequenceSegment['kind']
  text: string
  score: number
  rows: EntryRow[]
}

function logProb(freq: number): number {
  return Math.log((freq + 1) / FREQ_TOTAL)
}

export async function sequenceSearch(env: Env, rawQuery: string, limit = 10): Promise<SequenceResult> {
  const parsed = parseQuery(rawQuery ?? '', 'advanced')
  const result: SequenceResult = { query: parsed.raw, parts: parsed.parts, errors: parsed.errors, segmentations: [] }
  if (parsed.errors.length || !parsed.patterns.length) return result
  const topN = Math.max(1, Math.min(limit, 20))

  const all: Array<{ seq: Edge[]; score: number }> = []
  const glossCache = new Map<string, Array<{ row: EntryRow; penalty: number }>>()
  for (const tokens of parsed.patterns) {
    const edges = await buildEdges(env, tokens, glossCache)
    all.push(...kBest(tokens, edges, topN))
  }

  // Merge readings of the query that produced the same words; best score wins.
  const byKey = new Map<string, { seq: Edge[]; score: number }>()
  for (const p of all) {
    const key = p.seq.filter((e) => e.kind !== 'separator').map((e) => `${e.kind}:${e.text}`).join('|')
    const prev = byKey.get(key)
    if (!prev || p.score > prev.score) byKey.set(key, p)
  }
  const best = [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, topN)

  // Definitions only for what is shown.
  const ids = new Set<number>()
  for (const p of best) for (const e of p.seq) for (const r of e.rows) ids.add(r.id)
  const defs = await fetchDefinitions(env, [...ids])

  result.segmentations = best.map((p) => ({
    score: Math.round(p.score * 100) / 100,
    segments: mergeGaps(p.seq.map((e) => ({
      kind: e.kind,
      text: e.kind === 'word' ? e.text : rawQuery.slice(e.from, e.to),
      from: e.from,
      to: e.to,
      entries: rankEntries(e.rows.map((r) => ({ ...r, definitions: defs.get(r.id) ?? [] }))),
    })), rawQuery),
  }))
  return result
}

function mergeGaps(segments: SequenceSegment[], raw: string): SequenceSegment[] {
  const out: SequenceSegment[] = []
  for (const s of segments) {
    const last = out.at(-1)
    if (s.kind === 'unmatched' && last?.kind === 'unmatched') {
      last.to = s.to
      last.text = raw.slice(last.from, last.to).trim()
    } else {
      out.push({ ...s })
    }
  }
  return out
}

function rankEntries(entries: DictEntry[]): DictEntry[] {
  return entries
    .map((e, i) => ({ e, i, x: isCrossReference(e.definitions) ? 1 : 0, p: /^[A-Z]/.test(e.pinyin) ? 1 : 0 }))
    .sort((a, b) => (b.e.freq ?? 0) - (a.e.freq ?? 0) || a.x - b.x || a.p - b.p || a.i - b.i)
    .map((x) => x.e)
}

// ── Edges ─────────────────────────────────────────────────────────────────────

async function buildEdges(env: Env, tokens: PosToken[], glossCache: Map<string, Array<{ row: EntryRow; penalty: number }>>): Promise<Edge[]> {
  const n = tokens.length
  const litSpans = new Map<string, Array<[number, number]>>()
  const plainSpans = new Map<string, Array<[number, number]>>()
  const complex = new Map<string, { sql: string; binds: string[]; spans: Array<[number, number]> }>()

  for (let i = 0; i < n; i++) {
    let positions = 0
    for (let j = i + 1; j <= n; j++) {
      const t = tokens[j - 1]!
      if (t.kind === 'sep' || t.kind === 'gloss') break
      if (t.kind !== 'star') positions++
      if (positions > MAX_SPAN) break
      const span = tokens.slice(i, j)
      if (!span.some((x) => x.kind === 'lit' || x.kind === 'syl')) continue
      if (span.every((x) => x.kind === 'lit')) {
        push(litSpans, span.map((x) => (x as { char: string }).char).join(''), [i, j])
      } else if (span.every((x) => x.kind === 'syl')) {
        push(plainSpans, span.map((x) => (x as { syl: string }).syl).join(''), [i, j])
      } else {
        const c = candidateCondition(span)
        const key = c.sql + '\0' + c.binds.join('\0')
        const entry = complex.get(key) ?? { ...c, spans: [] }
        entry.spans.push([i, j])
        complex.set(key, entry)
      }
    }
  }

  const stmts: D1PreparedStatement[] = []
  const kinds: Array<'lit' | 'plain' | { spans: Array<[number, number]> }> = []
  if (litSpans.size) {
    const json = JSON.stringify([...litSpans.keys()])
    stmts.push(env.DB.prepare(
      `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
       WHERE e.id IN (SELECT id FROM dictionary_entry WHERE simplified IN (SELECT value FROM json_each(?1))
                      UNION SELECT id FROM dictionary_entry WHERE traditional IN (SELECT value FROM json_each(?1)))`,
    ).bind(json))
    kinds.push('lit')
  }
  if (plainSpans.size) {
    stmts.push(env.DB.prepare(
      `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE e.pinyin_plain IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify([...plainSpans.keys()])))
    kinds.push('plain')
  }
  for (const c of complex.values()) {
    stmts.push(env.DB.prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE ${c.sql} ${ENTRY_ORDER} LIMIT ${SPAN_LIMIT}`).bind(...c.binds))
    kinds.push({ spans: c.spans })
  }
  const results = stmts.length ? await env.DB.batch<EntryRow>(stmts) : []

  // (i, j, headword) → edge
  const edges = new Map<string, Edge>()
  const addMatch = (i: number, j: number, row: EntryRow, form: ReturnType<typeof entryForm>, span: PosToken[]) => {
    if (!matchTokens(span, form)) return
    const text = matchedScript(span, form) === 'traditional' ? row.traditional : row.simplified
    const key = `${i}:${j}:${text}`
    const e = edges.get(key)
    if (e) {
      if (!e.rows.some((r) => r.id === row.id)) e.rows.push(row)
      e.score = Math.max(e.score, logProb(row.freq))
    } else {
      edges.set(key, { i, j, from: 0, to: 0, kind: 'word', text, score: logProb(row.freq), rows: [row] })
    }
  }
  results.forEach((res, k) => {
    const kind = kinds[k]!
    for (const row of res.results) {
      const form = entryForm(row)
      let spans: Array<[number, number]>
      if (kind === 'lit') spans = [...(litSpans.get(row.simplified) ?? []), ...(row.traditional !== row.simplified ? litSpans.get(row.traditional) ?? [] : [])]
      else if (kind === 'plain') spans = plainSpans.get(plainPinyin(row.pinyin)) ?? []
      else spans = kind.spans
      for (const [i, j] of spans) addMatch(i, j, row, form, tokens.slice(i, j))
    }
  })

  // English word slots.
  for (let i = 0; i < n; i++) {
    const t = tokens[i]!
    if (t.kind !== 'gloss') continue
    let cands = glossCache.get(t.text)
    if (!cands) {
      cands = await glossCandidates(env, t.text)
      glossCache.set(t.text, cands)
    }
    for (const { row, penalty } of cands) {
      const key = `${i}:${i + 1}:${row.simplified}`
      const score = logProb(row.freq) + penalty
      const e = edges.get(key)
      if (e) { e.rows.push(row); e.score = Math.max(e.score, score) }
      else edges.set(key, { i, j: i + 1, from: 0, to: 0, kind: 'word', text: row.simplified, score, rows: [row] })
    }
  }

  const list = [...edges.values()]
  // Separators, and gaps for anything nothing covers.
  for (let i = 0; i < n; i++) {
    const t = tokens[i]!
    if (t.kind === 'sep') list.push({ i, j: i + 1, from: 0, to: 0, kind: 'separator', text: t.text, score: 0, rows: [] })
    else if (t.kind !== 'star') list.push({ i, j: i + 1, from: 0, to: 0, kind: 'unmatched', text: '', score: UNMATCHED_SCORE, rows: [] })
  }
  for (const e of list) {
    const covered = tokens.slice(e.i, e.j).filter((x) => x.from >= 0)
    e.from = covered[0]?.from ?? 0
    e.to = covered.at(-1)?.to ?? e.from
  }
  return list
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k)
  if (list) list.push(v)
  else m.set(k, [v])
}

async function glossCandidates(env: Env, text: string): Promise<Array<{ row: EntryRow; penalty: number }>> {
  const fts = ftsDefinitionQuery(text)
  if (!fts) return []
  const { results } = await env.DB
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
              WHERE e.id IN (SELECT rowid FROM dictionary_fts WHERE dictionary_fts MATCH ?) ${ENTRY_ORDER} LIMIT 400`)
    .bind(fts)
    .all<EntryRow>()
  const defs = await fetchDefinitions(env, results.map((r) => r.id))
  return results
    .map((row) => ({ row, t: definitionTier(defs.get(row.id) ?? [], text), x: isCrossReference(defs.get(row.id) ?? []) }))
    .filter((c) => c.t !== null && !c.x)
    .map((c) => ({ row: c.row, penalty: (GLOSS_TIER_PENALTY[c.t![0]] ?? -6) - GLOSS_SENSE_PENALTY * Math.min(c.t![1], 6) }))
    .sort((a, b) => (logProb(b.row.freq) + b.penalty) - (logProb(a.row.freq) + a.penalty))
    .slice(0, GLOSS_LIMIT)
}

// ── k-best paths over the token chain ─────────────────────────────────────────

interface PathNode { score: number; edge: Edge | null; prev: PathNode | null }

function kBest(tokens: PosToken[], edges: Edge[], topN: number): Array<{ seq: Edge[]; score: number }> {
  const n = tokens.length
  const from = new Map<number, Edge[]>()
  for (const e of edges) push(from, e.i, e)
  const beams: PathNode[][] = Array.from({ length: n + 1 }, () => [])
  beams[0] = [{ score: 0, edge: null, prev: null }]
  for (let i = 0; i < n; i++) {
    const here = beams[i]!.sort((a, b) => b.score - a.score).slice(0, i === 0 ? 1 : BEAM)
    beams[i] = here
    if (!here.length) continue
    // A * may match nothing: skip it for free.
    if (tokens[i]!.kind === 'star') for (const p of here) beams[i + 1]!.push({ score: p.score, edge: null, prev: p })
    for (const e of from.get(i) ?? []) {
      for (const p of here) beams[e.j]!.push({ score: p.score + e.score, edge: e, prev: p })
    }
  }
  const finals = beams[n]!.sort((a, b) => b.score - a.score)
  const out: Array<{ seq: Edge[]; score: number }> = []
  const seen = new Set<string>()
  for (const f of finals) {
    const seq: Edge[] = []
    for (let p: PathNode | null = f; p; p = p.prev) if (p.edge) seq.unshift(p.edge)
    const key = seq.map((e) => `${e.i}:${e.j}:${e.text}`).join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ seq, score: f.score })
    if (out.length >= topN * 2) break
  }
  return out.filter((p) => p.seq.some((e) => e.kind === 'word') || !tokens.some(isAnchor))
}
