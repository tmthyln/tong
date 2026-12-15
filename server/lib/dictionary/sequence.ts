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
  definitionTier, isCrossReference, fetchDefinitions, headwordKey, simplifications, type DictEntry, type EntryRow,
} from './entries'
import { QUERY_FLOOR, relevantMatches, vectorSearchMany, vectorsAvailable, type VectorMatch } from './vectors'
import { meaningSearch, type MeaningResult } from './meaning'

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
const MAX_MIXED_SPAN = 6     // positions for spans mixing characters, pinyin and wildcards
const SPAN_LIMIT = 60        // candidates per wildcard span
const MIXED_BUDGET = 40      // wildcard/mixed-span queries per search (D1 caps queries per request)
const GLOSS_LIMIT = 30       // candidates per English word slot
const BEAM = 24              // partial paths kept per position
const UNMATCHED_SCORE = -25  // below any real word (log(1/FREQ_TOTAL) ≈ -17.9)
// English word slots: how far a definition match sits from "this word means X".
const GLOSS_TIER_PENALTY = [0, -2, -4, -6]
const GLOSS_SENSE_PENALTY = 0.6   // per definition before the matching one
// Entries close in meaning from the vector index ("[fridge]" → 冰箱): ranked by
// closeness to the slot's best neighbour, with frequency capped (a frequency prior
// promotes common words that are merely nearby: 冷 over 冰箱), and shifted below the
// slot's best strong definition match (see prefetchGloss).
const GLOSS_VECTOR_PENALTY = -7
const GLOSS_VECTOR_SLOPE = 20
const GLOSS_VECTOR_TOP_K = 20
const GLOSS_MEANING_FREQ_CAP = 1000
// Slots of this many words or more are descriptions ("[afraid of his wife]"): the
// Meaning search (LLM proposals checked against CEDICT) fills them.
const DESCRIPTION_WORDS = 3
const GLOSS_MEANING_PENALTY = -1
const GLOSS_MEANING_RANK_PENALTY = 0.5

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
  const cache = new Retrieval(env)
  const lits = parsed.patterns.flatMap((p) => p.filter((t) => t.kind === 'lit').map((t) => (t as { char: string }).char))
  if (lits.length) cache.simplified = await simplifications(env, lits)
  const glossTexts = [...new Set(parsed.patterns.flatMap((p) => p.filter((t) => t.kind === 'gloss').map((t) => (t as { text: string }).text)))]
  await prefetchGloss(cache, glossTexts)
  for (const tokens of parsed.patterns) {
    const edges = await buildEdges(tokens, cache)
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
      text: e.kind === 'word' ? e.text : parsed.raw.slice(e.from, e.to),
      from: e.from,
      to: e.to,
      entries: rankEntries(e.rows.map((r) => ({ ...r, definitions: defs.get(r.id) ?? [] }))),
    })), parsed.raw),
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

/**
 * Candidate entries, cached across the query's pinyin readings (they share most
 * spans): exact headwords and toneless pinyin are looked up in one statement each
 * per reading; mixed / wildcard spans get one statement each, within a budget.
 */
class Retrieval {
  readonly lit = new Map<string, EntryRow[]>()
  readonly plain = new Map<string, EntryRow[]>()
  readonly mixed = new Map<string, EntryRow[]>()
  /** Scored candidates per English slot text (prefetchGloss). */
  readonly gloss = new Map<string, Array<{ row: EntryRow; score: number }>>()
  /** Traditional → simplified characters of the query (学習 is looked up as 学习 too). */
  simplified = new Map<string, string>()
  private budget = MIXED_BUDGET
  constructor(readonly env: Env) {}

  async load(litKeys: string[], plainKeys: string[], mixed: Array<{ key: string; sql: string; binds: string[] }>): Promise<void> {
    const db = this.env.DB
    const stmts: D1PreparedStatement[] = []
    const kinds: Array<'lit' | 'plain' | string> = []
    const newLit = litKeys.filter((k) => !this.lit.has(k))
    const newPlain = plainKeys.filter((k) => !this.plain.has(k))
    if (newLit.length) {
      stmts.push(db.prepare(
        `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
         WHERE e.id IN (SELECT id FROM dictionary_entry WHERE simplified_key IN (SELECT value FROM json_each(?1))
                        UNION SELECT id FROM dictionary_entry WHERE traditional_key IN (SELECT value FROM json_each(?1)))`,
      ).bind(JSON.stringify(newLit)))
      kinds.push('lit')
      for (const k of newLit) this.lit.set(k, [])
    }
    if (newPlain.length) {
      stmts.push(db.prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE e.pinyin_plain IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(newPlain)))
      kinds.push('plain')
      for (const k of newPlain) this.plain.set(k, [])
    }
    for (const m of mixed) {
      if (this.mixed.has(m.key) || this.budget <= 0) continue
      this.budget--
      this.mixed.set(m.key, [])
      stmts.push(db.prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE ${m.sql} ${ENTRY_ORDER} LIMIT ${SPAN_LIMIT}`).bind(...m.binds))
      kinds.push(m.key)
    }
    if (!stmts.length) return
    const results = await db.batch<EntryRow>(stmts)
    results.forEach((res, k) => {
      const kind = kinds[k]!
      for (const row of res.results) {
        if (kind === 'lit') {
          for (const key of new Set([headwordKey(row.simplified), headwordKey(row.traditional)])) this.lit.get(key)?.push(row)
        } else if (kind === 'plain') {
          this.plain.get(plainPinyin(row.pinyin))?.push(row)
        } else {
          this.mixed.get(kind)!.push(row)
        }
      }
    })
  }
}

async function buildEdges(tokens: PosToken[], cache: Retrieval): Promise<Edge[]> {
  const n = tokens.length
  const litSpans = new Map<string, Array<[number, number]>>()
  const plainSpans = new Map<string, Array<[number, number]>>()
  const mixed = new Map<string, { key: string; sql: string; binds: string[]; spans: Array<[number, number]> }>()

  for (let i = 0; i < n; i++) {
    let positions = 0
    for (let j = i + 1; j <= n; j++) {
      const t = tokens[j - 1]!
      if (t.kind === 'sep' || t.kind === 'gloss') break
      if (t.kind !== 'star') positions++
      if (positions > MAX_SPAN) break
      const span = tokens.slice(i, j)
      // Something to look for: a character, a syllable, or (tone-only words like ?3?4) toned wildcards only.
      const anchored = span.some((x) => x.kind === 'lit' || x.kind === 'syl') ||
        span.every((x) => x.kind === 'star' || (x.kind === 'any' && x.tone !== null))
      if (!anchored || span.every((x) => x.kind === 'star')) continue
      if (span.every((x) => x.kind === 'lit')) {
        const text = span.map((x) => (x as { char: string }).char).join('')
        push(litSpans, text, [i, j])
        const simp = [...text].map((c) => cache.simplified.get(c) ?? c).join('')
        if (simp !== text) push(litSpans, simp, [i, j])
      } else if (span.every((x) => x.kind === 'syl')) {
        push(plainSpans, span.map((x) => (x as { syl: string }).syl).join(''), [i, j])
      } else if (positions <= MAX_MIXED_SPAN) {
        const c = candidateCondition(span)
        const key = c.sql + '\0' + c.binds.join('\0')
        const entry = mixed.get(key) ?? { key, ...c, spans: [] }
        entry.spans.push([i, j])
        mixed.set(key, entry)
      }
    }
  }
  // Shorter mixed spans first: they matter most when the budget runs out.
  const mixedList = [...mixed.values()].sort((a, b) => Math.min(...a.spans.map(([i, j]) => j - i)) - Math.min(...b.spans.map(([i, j]) => j - i)))
  await cache.load([...litSpans.keys()], [...plainSpans.keys()], mixedList)

  // (i, j, headword) → edge
  const edges = new Map<string, Edge>()
  const addMatch = (i: number, j: number, row: EntryRow) => {
    const span = tokens.slice(i, j)
    const form = entryForm(row)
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
  for (const [key, spans] of litSpans) for (const row of cache.lit.get(key) ?? []) for (const [i, j] of spans) addMatch(i, j, row)
  for (const [key, spans] of plainSpans) for (const row of cache.plain.get(key) ?? []) for (const [i, j] of spans) addMatch(i, j, row)
  for (const m of mixedList) for (const row of cache.mixed.get(m.key) ?? []) for (const [i, j] of m.spans) addMatch(i, j, row)

  // English word slots.
  for (let i = 0; i < n; i++) {
    const t = tokens[i]!
    if (t.kind !== 'gloss') continue
    let cands = cache.gloss.get(t.text)
    if (!cands) {
      cands = (await glossCandidates(cache.env, t.text)).map((c) => ({ row: c.row, score: logProb(c.row.freq) + c.penalty }))
      cache.gloss.set(t.text, cands)
    }
    for (const { row, score } of cands) {
      const key = `${i}:${i + 1}:${row.simplified}`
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

type GlossCandidate = { row: EntryRow; penalty: number; tier: number }

const toRow = (e: DictEntry): EntryRow => ({ id: e.id, traditional: e.traditional, simplified: e.simplified, pinyin: e.pinyin, freq: e.freq ?? 0 })

/** Definition matches this good or better (a whole sense, an item of one, or a sense starting with the word) outrank meaning candidates. */
const STRONG_GLOSS_TIER = 2
/**
 * A strong definition match that the meaning index also puts near the slot gets up to this
 * much: "[stingy]" → 小气 (main sense "stingy") over 咸 ("salted; salty; stingy"),
 * whose single-character frequency comes from its other senses.
 */
const GLOSS_CONSENSUS_BONUS = 1.5
const GLOSS_CONSENSUS_WINDOW = 0.1

/**
 * Candidates for every English word slot at once: definition matches (FTS), plus
 * entries close in meaning — vector neighbours for words and short phrases (one
 * embedding call for all slots), the Meaning search for descriptions.
 *
 * Meaning candidates are ranked among themselves (closeness, capped frequency) and
 * the whole group is shifted below the slot's best *strong* definition match, so
 * "[stingy]" keeps 小气 (sense "stingy") on top while "[really like]" — whose only
 * definition match is a stray "…what it's really like" — lets 喜欢 compete.
 */
async function prefetchGloss(cache: Retrieval, texts: string[]): Promise<void> {
  if (!texts.length) return
  const env = cache.env
  const isDescription = (t: string) => t.trim().split(/\s+/).length >= DESCRIPTION_WORDS
  const indexed = await vectorsAvailable(env).catch(() => false)
  const short = indexed ? texts.filter((t) => !isDescription(t)) : []
  const [lexical, vectors, meanings] = await Promise.all([
    Promise.all(texts.map((t) => glossCandidates(env, t))),
    short.length ? vectorSearchMany(env, short, { topK: GLOSS_VECTOR_TOP_K, filter: { excludeNames: true } }).catch(() => short.map(() => [] as VectorMatch[])) : Promise.resolve([] as VectorMatch[][]),
    Promise.all(texts.map((t) => (isDescription(t) ? meaningSearch(env, { q: t, limit: 20 }).then((r) => r.results).catch(() => [] as MeaningResult[]) : Promise.resolve([] as MeaningResult[])))),
  ])
  const meaningScore = (row: EntryRow, penalty: number) => logProb(Math.min(row.freq, GLOSS_MEANING_FREQ_CAP)) + penalty
  texts.forEach((t, i) => {
    const cands = new Map<number, { row: EntryRow; score: number }>()
    const offer = (row: EntryRow, score: number) => {
      const prev = cands.get(row.id)
      if (!prev || score > prev.score) cands.set(row.id, { row, score })
    }
    const lex = lexical[i]!
    // Vector neighbours: none for gibberish, ranked by closeness to the best one.
    const nearList = relevantMatches(vectors[short.indexOf(t)] ?? [], { floor: QUERY_FLOOR, window: GLOSS_CONSENSUS_WINDOW })
    const top = Math.max(0, ...nearList.map((m) => m.score))
    const closeness = new Map(nearList.map((m) => [m.entry.id, 1 - (top - m.score) / GLOSS_CONSENSUS_WINDOW]))
    for (const c of lex) {
      const bonus = c.tier <= STRONG_GLOSS_TIER ? GLOSS_CONSENSUS_BONUS * (closeness.get(c.row.id) ?? 0) : 0
      offer(c.row, logProb(c.row.freq) + c.penalty + bonus)
    }

    const near: Array<{ row: EntryRow; score: number }> = []
    for (const m of nearList) near.push({ row: toRow(m.entry), score: meaningScore(toRow(m.entry), GLOSS_VECTOR_PENALTY - GLOSS_VECTOR_SLOPE * (top - m.score)) })
    const meaning = meanings[i]!
    meaning.filter((r) => r.source === 'ai' || r.source === 'definition')
      .forEach((r, rank) => near.push({ row: toRow(r), score: meaningScore(toRow(r), GLOSS_MEANING_PENALTY - GLOSS_MEANING_RANK_PENALTY * rank) }))
    const relatedTop = Math.max(0, ...meaning.filter((r) => r.source === 'related').map((r) => r.score ?? 0))
    for (const r of meaning) {
      if (r.source === 'related') near.push({ row: toRow(r), score: meaningScore(toRow(r), GLOSS_VECTOR_PENALTY - GLOSS_VECTOR_SLOPE * (relatedTop - (r.score ?? 0))) })
    }
    const strong = lex.filter((c) => c.tier <= STRONG_GLOSS_TIER).map((c) => cands.get(c.row.id)!.score)
    const ceiling = strong.length ? Math.max(...strong) - 1 : Infinity
    const best = Math.max(-Infinity, ...near.map((c) => c.score))
    const shift = best > ceiling ? best - ceiling : 0
    for (const c of near) offer(c.row, c.score - shift)
    cache.gloss.set(t, [...cands.values()].sort((a, b) => b.score - a.score).slice(0, GLOSS_LIMIT))
  })
}

async function glossCandidates(env: Env, text: string): Promise<GlossCandidate[]> {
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
    .map((c) => ({ row: c.row, tier: c.t![0], penalty: (GLOSS_TIER_PENALTY[c.t![0]] ?? -6) - GLOSS_SENSE_PENALTY * Math.min(c.t![1], 6) }))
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
