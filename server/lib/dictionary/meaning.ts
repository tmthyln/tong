// Search by meaning (issue #17): "a person who will not spend money", "cheerful",
// or a Chinese word to find near-synonyms of.
//
//   1. An LLM proposes words for the meaning (MEANING_MODEL, JSON list).
//   2. Each proposal is checked against CEDICT; unknown words are dropped, so only
//      real entries with CEDICT's own definitions are shown.
//   3. DICT_VECTORS neighbours the LLM did not propose follow as "related".
//
// In the probe (see the design doc) LLM proposals found a right entry in the top
// 10 for 14/14 descriptions against 7/14 for embeddings alone, at ~0.9 s and
// ~$0.0001 a query; a second LLM pass to rerank added latency and nothing else.
// The LLM's word list is cached (Cache API) by query + filters + model + prompt
// version; when the LLM fails or is slow the vector results are returned alone.
//
// docs/superpowers/specs/2026-12-15-semantic-dictionary-search-design.md

import { workersAiClient, type LlmClient } from '../extraction/llm'
import { ENTRY_COLUMNS, ENTRY_FROM, ENTRY_ORDER, headwordKey, isCrossReference, withDefinitions, type DictEntry, type EntryRow } from './entries'
import {
  QUERY_FLOOR, adjustedScore, entryKind, relevantMatches, similarEntries, vectorSearch, vectorsAvailable,
  type EntryKind, type VectorFilter, type VectorMatch,
} from './vectors'
import { definitionMatches } from './basic'

/**
 * deepseek-v4.1-flash: best on descriptions in the probe (MRR .96), ~0.9 s. Re-run eval/dictionary-meaning when
 * changing it. The 1214 snapshot replaced 1017 (retired 2026-12-28) at equal quality: backgen llm 32/59 MRR .40
 * vs .38, probe .96 vs .97.
 */
export const MEANING_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214'
/**
 * When MEANING_MODEL fails — usually its 20 requests/minute account limit (a paid
 * model, shared with the wiki), error 3021 — gemma-4-26b answers instead: 300/min,
 * nearly as good in the probe (descriptions MRR .93), ~1.4 s.
 */
export const MEANING_FALLBACK_MODEL = '@cf/google/gemma-4-26b-a4b-it'
/** Bump when the prompts change: cached proposals are keyed by it. */
export const MEANING_PROMPT_VERSION = 'm2'

export type MeaningKind = 'any' | Exclude<EntryKind, 'name'>
export const MEANING_KINDS: readonly MeaningKind[] = ['any', 'char', 'word', 'idiom']

export interface MeaningParams {
  q?: string
  kind?: MeaningKind
  /** Include proper nouns (default false). */
  names?: boolean
  limit?: number
}

export interface MeaningResult extends DictEntry {
  /**
   * query: the word itself ("similar to" mode); ai: proposed by the LLM; definition:
   * CEDICT defines it with the (short English) query; related: vector neighbour.
   */
  source: 'query' | 'ai' | 'definition' | 'related'
  /** Cosine similarity, when the vector index knows the entry. */
  score?: number
}

export interface MeaningResponse {
  query: string
  /** describe: find words for a meaning; similar: near-synonyms of a word in the dictionary. */
  mode: 'describe' | 'similar'
  results: MeaningResult[]
  /** The LLM failed or timed out: results are vector neighbours only. */
  degraded: boolean
  /** Why (for logs and debugging; not shown to users). */
  degradedReason?: string
  /** Proper nouns the AI suggested but the names filter left out. */
  hiddenNames?: number
  /** The vector index exists for this database. */
  indexed: boolean
  error?: string
}

const MAX_QUERY_CHARS = 200
const DEFAULT_LIMIT = 30
const MAX_PROPOSALS = 12
/** Vector neighbours shown after the LLM's words (their scores can't be thresholded; keep the tail short). */
const RELATED_CAP = 8
/** When the LLM is unavailable, related entries are the whole answer: show more. */
const DEGRADED_RELATED_CAP = 15
const LLM_TIMEOUT_MS = 6000
const VECTOR_TOP_K = 40

const KIND_HINT: Record<MeaningKind, string> = {
  any: '',
  char: ' Only single characters.',
  word: ' Only words of two or more characters, not four-character idioms.',
  idiom: ' Only four-character idioms (chengyu).',
}

export function normalizeMeaningQuery(q: string | undefined): string {
  return (q ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS)
}

export function meaningMessages(query: string, mode: 'describe' | 'similar', kind: MeaningKind): Array<{ role: 'system' | 'user'; content: string }> {
  const system = 'You are a Chinese–English lexicographer helping a learner find Mandarin words. Give only established dictionary headwords (words, set phrases, idioms as listed in a dictionary such as CC-CEDICT), never phrases you compose. Reply with JSON {"words": [...]} only.'
  const user = mode === 'similar'
    ? `List up to ${MAX_PROPOSALS} Mandarin words (simplified characters) closest in meaning to ${JSON.stringify(query)}: near-synonyms, the most common first. Do not include ${JSON.stringify(query)} itself.${KIND_HINT[kind]}`
    : `List up to ${MAX_PROPOSALS} different Mandarin words, set phrases or idioms (simplified characters) whose dictionary meaning best matches: ${JSON.stringify(query)}. Most fitting first.${KIND_HINT[kind]}`
  return [{ role: 'system', content: system }, { role: 'user', content: user }]
}

/** The LLM's word list from its reply (JSON, or failing that any runs of Chinese characters). */
export function parseProposals(content: string | null): string[] {
  if (!content) return []
  let words: unknown = null
  try {
    const json = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1)) as { words?: unknown }
    words = json.words
  } catch { /* fall through */ }
  const list = Array.isArray(words) ? words.map(String) : content.match(/[\p{Script=Han}·]+/gu) ?? []
  const out: string[] = []
  for (const w of list) {
    const k = headwordKey(w.normalize('NFC').replace(/[\s"'“”「」()（）]/g, ''))
    if (/^[\p{Script=Han}]+$/u.test(k) && !out.includes(k)) out.push(k)
  }
  return out.slice(0, MAX_PROPOSALS)
}

/**
 * The LLM's word list, from the Cache API when it has been asked before. Only
 * MEANING_MODEL's answers are cached (a fallback answer would otherwise stand in
 * for 30 days), and the write rides on `waitUntil` so it survives a timed-out request.
 */
async function cachedProposals(
  key: string, compute: () => Promise<{ words: string[]; model: string }>, waitUntil?: (p: Promise<unknown>) => void,
): Promise<string[]> {
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined
  const req = new Request(`https://tong.internal/dictionary/meaning/${MEANING_PROMPT_VERSION}?${key}`)
  if (cache) {
    const hit = await cache.match(req).catch(() => undefined)
    if (hit) return hit.json() as Promise<string[]>
  }
  const work = compute().then(async ({ words, model }) => {
    if (cache && words.length && model === MEANING_MODEL) {
      await cache.put(req, new Response(JSON.stringify(words), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=2592000' },
      })).catch(() => undefined)
    }
    return words
  })
  waitUntil?.(work.catch(() => undefined))
  return work
}

export async function proposeWords(
  llm: LlmClient, query: string, mode: 'describe' | 'similar', kind: MeaningKind, model = MEANING_MODEL,
): Promise<string[]> {
  const res = await llm.chat({ model, messages: meaningMessages(query, mode, kind), temperature: 0, maxCompletionTokens: 400 })
  return parseProposals(res.content)
}

/** MEANING_MODEL, or MEANING_FALLBACK_MODEL when it fails (rate limit, capacity, outage). */
async function proposeWithFallback(llm: LlmClient, query: string, mode: 'describe' | 'similar', kind: MeaningKind): Promise<{ words: string[]; model: string }> {
  try {
    return { words: await proposeWords(llm, query, mode, kind, MEANING_MODEL), model: MEANING_MODEL }
  } catch (err) {
    console.warn(`meaning search: ${MEANING_MODEL} failed (${err instanceof Error ? err.message : String(err)}); using ${MEANING_FALLBACK_MODEL}`)
    return { words: await proposeWords(llm, query, mode, kind, MEANING_FALLBACK_MODEL), model: MEANING_FALLBACK_MODEL }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!Number.isFinite(ms)) return p
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))])
}

function kindMatches(e: DictEntry, kind: MeaningKind, names: boolean): boolean {
  const k = entryKind(e)
  if (k === 'name') return names && kind === 'any'
  return kind === 'any' || k === kind
}

/**
 * A proposal that isn't a headword stands for its longest headword covering at
 * least this share of it, of 3+ characters (术后并发症 → 并发症; but not 老婆奴 → 老婆:
 * two characters of a compound usually mean something else).
 */
const SALVAGE_COVERAGE = 0.6
const SALVAGE_MIN_CHARS = 3

/** Substrings worth looking up for an unknown proposal, longest first. */
export function salvageCandidates(word: string): string[] {
  const chars = [...word]
  const out: string[] = []
  for (let len = chars.length - 1; len >= SALVAGE_MIN_CHARS; len--) {
    if (len / chars.length < SALVAGE_COVERAGE) break
    for (let i = 0; i + len <= chars.length; i++) out.push(chars.slice(i, i + len).join(''))
  }
  return out
}

/**
 * Entries for proposed words, in proposal order (a word's readings by frequency,
 * at most 2), skipping pure cross-references when the word has another entry. A
 * proposal that isn't a headword is replaced by its longest headword substring
 * covering most of it, if any.
 */
export async function verifyWords(env: Env, words: string[]): Promise<Map<string, DictEntry[]>> {
  const exact = await lookupWords(env, words)
  const missing = words.filter((w) => !exact.has(w))
  const salvage = new Map(missing.map((w) => [w, salvageCandidates(w)]))
  const found = await lookupWords(env, [...new Set([...salvage.values()].flat())])
  const out = new Map<string, DictEntry[]>()
  for (const w of words) {
    const hit = exact.get(w) ?? salvage.get(w)?.map((c) => found.get(c)).find((x) => x)
    if (hit) out.set(w, hit)
  }
  return out
}

async function lookupWords(env: Env, words: string[]): Promise<Map<string, DictEntry[]>> {
  const out = new Map<string, DictEntry[]>()
  if (!words.length) return out
  const { results } = await env.DB
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
              WHERE e.simplified_key IN (SELECT value FROM json_each(?1)) OR e.traditional_key IN (SELECT value FROM json_each(?1))
              ${ENTRY_ORDER}`)
    .bind(JSON.stringify(words))
    .all<EntryRow>()
  const entries = await withDefinitions(env, results)
  for (const w of words) {
    const all = entries.filter((e) => headwordKey(e.simplified) === w || headwordKey(e.traditional) === w)
    const real = all.filter((e) => !isCrossReference(e.definitions))
    const list = (real.length ? real : all).slice(0, 2)
    if (list.length) out.set(w, list)
  }
  return out
}

function vectorFilter(kind: MeaningKind, names: boolean): VectorFilter {
  if (kind !== 'any') return { kinds: [kind] }
  return { excludeNames: !names }
}

/** The query's own entries when it is exactly one headword ("similar to" mode). Exact only: 不怕老婆 is a description, not 怕老婆. */
async function headwordEntries(env: Env, query: string): Promise<DictEntry[]> {
  if (!/^[\p{Script=Han}·]+$/u.test(query)) return []
  const key = headwordKey(query)
  return (await lookupWords(env, [key])).get(key) ?? []
}

/** Single English words or short phrases also get CEDICT's own close definition matches ("henpecked"). */
const DEFINITION_MAX_WORDS = 2
const DEFINITION_CAP = 6
/** Similar mode: neighbours sharing a character with the word are usually just that (小气 → 小小, 矮小). */
const SHARED_CHAR_PENALTY = 0.04
const SIMILAR_WINDOW = 0.06
/** Related entries within this of the best one, after the shared-character and rare-character penalties. */
const RELATED_WINDOW = 0.04
/** A second reading of a proposed word stays only if it is about as close to the query as the best one. */
const READING_WINDOW = 0.05

function isShortEnglish(q: string): boolean {
  return /^[a-z][a-z' -]*$/i.test(q) && q.trim().split(/\s+/).length <= DEFINITION_MAX_WORDS
}

export interface MeaningDeps {
  llm?: LlmClient
  /** Default LLM_TIMEOUT_MS; the eval measures quality without one. */
  timeoutMs?: number
  /** ExecutionContext.waitUntil, so a cache write outlives the response. */
  waitUntil?: (p: Promise<unknown>) => void
}

export async function meaningSearch(env: Env, params: MeaningParams, deps: MeaningDeps = {}): Promise<MeaningResponse> {
  const query = normalizeMeaningQuery(params.q)
  const kind: MeaningKind = MEANING_KINDS.includes(params.kind as MeaningKind) ? params.kind as MeaningKind : 'any'
  const limit = Math.min(Math.max(params.limit ?? DEFAULT_LIMIT, 1), 60)
  if ([...query].length < 2 && !/\p{Script=Han}/u.test(query)) {
    return { query, mode: 'describe', results: [], degraded: false, indexed: await vectorsAvailable(env) }
  }

  const [indexed, own] = await Promise.all([vectorsAvailable(env), headwordEntries(env, query)])
  const mode = own.length ? 'similar' : 'describe'
  // Near-synonyms of a name may well be names (北京 → 北平, 燕京).
  const names = !!params.names || own.some((e) => entryKind(e) === 'name')
  const llm = deps.llm ?? workersAiClient(env.AI, { attempts: 1 })
  // 高兴 and 高興 share an answer.
  const askAbout = mode === 'similar' ? headwordKey(own[0]!.simplified) : query

  const proposalsP = withTimeout(
    cachedProposals(
      new URLSearchParams({ q: askAbout, mode, kind, m: MEANING_MODEL }).toString(),
      () => proposeWithFallback(llm, askAbout, mode, kind),
      deps.waitUntil,
    ),
    deps.timeoutMs ?? LLM_TIMEOUT_MS,
  )
  const vectorsP: Promise<VectorMatch[]> = !indexed
    ? Promise.resolve([])
    : mode === 'similar'
      ? similarEntries(env, own[0]!.id, VECTOR_TOP_K, vectorFilter(kind, names)).then((r) => r.results)
      : vectorSearch(env, query, { topK: VECTOR_TOP_K, filter: vectorFilter(kind, names) })
  const definitionsP = mode === 'describe' && isShortEnglish(query) ? definitionMatches(env, query, DEFINITION_CAP * 2) : Promise.resolve([])
  const [proposals, vectors, definitions] = await Promise.allSettled([proposalsP, vectorsP, definitionsP])

  const results: MeaningResult[] = []
  const seen = new Set<number>()
  const add = (e: DictEntry, source: MeaningResult['source'], score?: number) => {
    if (seen.has(e.id)) return
    seen.add(e.id)
    results.push({ ...e, source, ...(score !== undefined ? { score } : {}) })
  }
  const ownKeys = new Set(own.flatMap((e) => [headwordKey(e.simplified), headwordKey(e.traditional)]))
  for (const e of own) add(e, 'query')

  const vectorList = vectors.status === 'fulfilled' ? vectors.value : []
  const scoreOf = new Map(vectorList.map((m) => [m.entry.id, m.score]))
  const degraded = proposals.status === 'rejected'
  let hiddenNames = 0
  if (proposals.status === 'fulfilled') {
    const words = proposals.value.filter((w) => !ownKeys.has(w))
    for (const readings of (await verifyWords(env, words)).values()) {
      // A word's readings: those the meaning index puts near the query (乐 le4 "happy",
      // not yue4 "music"), else just the commonest.
      const near = readings.filter((e) => scoreOf.has(e.id)).sort((a, b) => scoreOf.get(b.id)! - scoreOf.get(a.id)!)
      const keep = near.filter((e) => scoreOf.get(e.id)! >= scoreOf.get(near[0]!.id)! - READING_WINDOW)
      for (const e of keep.length ? keep : readings.slice(0, 1)) {
        if (kindMatches(e, kind, names)) add(e, 'ai', scoreOf.get(e.id))
        else if (entryKind(e) === 'name' && kind === 'any') hiddenNames++
      }
    }
  }
  if (definitions.status === 'fulfilled') {
    let n = 0
    for (const e of definitions.value) {
      if (n >= DEFINITION_CAP) break
      if (seen.has(e.id) || ownKeys.has(headwordKey(e.simplified)) || !kindMatches(e, kind, names)) continue
      add(e, 'definition', scoreOf.get(e.id))
      n++
    }
  }

  // Related: neighbours worth showing (none for gibberish), minus noise.
  const relevant = mode === 'similar'
    ? relevantMatches(vectorList, { window: SIMILAR_WINDOW })
    : relevantMatches(vectorList, { floor: QUERY_FLOOR })
  const queryChars = new Set([...ownKeys].flatMap((k) => [...k]))
  const related = relevant
    .filter((m) => !ownKeys.has(headwordKey(m.entry.simplified)) && !seen.has(m.entry.id) && kindMatches(m.entry, kind, names))
    .filter((m) => !([...m.entry.simplified].length === 1 && !m.entry.freq))
    .map((m) => ({ m, s: adjustedScore(m) - ([...m.entry.simplified].some((c) => queryChars.has(c)) ? SHARED_CHAR_PENALTY : 0) }))
    .sort((a, b) => b.s - a.s)
  // The window again after the penalties, so they drop noise rather than only reorder it —
  // unless the AI is unavailable and the related entries are all there is.
  const bestRelated = related[0]?.s ?? 0
  const relatedOnly = degraded
  const kept = relatedOnly ? related.slice(0, DEGRADED_RELATED_CAP) : related.filter((r) => r.s >= bestRelated - RELATED_WINDOW).slice(0, RELATED_CAP)
  for (const { m } of kept) add(m.entry, 'related', m.score)

  const out: MeaningResponse = { query, mode, results: results.slice(0, limit), degraded, indexed }
  if (hiddenNames) out.hiddenNames = hiddenNames
  if (proposals.status === 'rejected') {
    out.degradedReason = proposals.reason instanceof Error ? proposals.reason.message : String(proposals.reason)
    console.warn(`meaning search degraded for ${JSON.stringify(query)}: ${out.degradedReason}`)
  }
  if (degraded && !indexed) out.error = 'Search by meaning is unavailable: the AI suggestions failed and the meaning index has not been built (Settings → Dictionary).'
  else if (vectors.status === 'rejected' && proposals.status === 'rejected') out.error = 'Search by meaning failed. Try again in a moment.'
  return out
}
