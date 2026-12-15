// Semantic dictionary search, the vector half (issue #17): one EmbeddingGemma
// vector per CEDICT entry in the DICT_VECTORS Vectorize index (tong-dictionary).
//
//   document  `title: <simplified> | text: <senses>`  (cross-references, CL:, pinyin dropped)
//   id        vectorKey(): sha1(source|traditional|simplified|pinyin) — stable across
//             databases; dictionary_entry_vector maps it to this database's entry id
//   metadata  { kind: char|word|idiom|name, len, h: text hash } — kind/len are indexed
//
// Good at near-synonyms and short English meanings ("fridge" → 冰箱); weak on
// descriptions, which meaning.ts hands to an LLM. Scores are compressed: within
// one query, junk sits barely below good matches, so only two cuts are safe —
// QUERY_FLOOR on the best query→entry score (gibberish never reaches it) and a
// window below the best match (relevantMatches).
// Built by RefreshDictionaryVectorsWorkflow; see the design doc
// docs/superpowers/specs/2026-12-15-semantic-dictionary-search-design.md.

import { EMBEDDING_VERSION, embedTexts } from '../embedding'
import { ENTRY_COLUMNS, ENTRY_FROM, headwordKey, withDefinitions, type DictEntry, type EntryRow } from './entries'

/** Bump the suffix when entryDocument() changes: every entry is re-embedded. */
export const DICT_VECTORS_VERSION = `${EMBEDDING_VERSION}:dict1`

export type EntryKind = 'char' | 'word' | 'idiom' | 'name'
export const ENTRY_KINDS: readonly EntryKind[] = ['char', 'word', 'idiom', 'name']

const MAX_DOCUMENT_CHARS = 1000
const DROP_SENSE = /^(old |archaic |ancient |japanese |korean |erhua |obscure )?variant of |^(also )?see( also)? \S|^used in |^surname [A-Z]|^CL:|^(Taiwan |also )pr\.|^also written /i

// ── Documents ────────────────────────────────────────────────────────────────

function cleanSense(sense: string): string {
  return sense
    .replace(/([\p{Script=Han}·]+)\|([\p{Script=Han}·]+)/gu, '$2') // 個|个 → 个
    .replace(/\[[^\]]*\]/g, '') // [ge4]
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,;.)])/g, '$1')
    .trim()
}

/** The senses worth embedding: no cross-references, classifiers or pronunciation notes. */
export function embeddingSenses(definitions: string[]): string[] {
  return definitions
    .flatMap((d) => d.split(' / '))
    .map(cleanSense)
    .filter((s) => s.length > 0 && !DROP_SENSE.test(s))
}

/** What gets embedded for an entry, or null when nothing is left (pure cross-references). */
export function entryDocument(e: { simplified: string; definitions: string[] }): { title: string; text: string } | null {
  const senses = embeddingSenses(e.definitions)
  if (!senses.length) return null
  let text = senses.join('; ')
  if (text.length > MAX_DOCUMENT_CHARS) text = text.slice(0, MAX_DOCUMENT_CHARS).replace(/;[^;]*$/, '')
  return { title: headwordKey(e.simplified), text }
}

/**
 * Idioms (CEDICT's "(idiom)" tag, 3+ characters: 画蛇添足 but also 依样画葫芦 and
 * 欲加之罪，何患无辞) first: CEDICT capitalises the pinyin of idioms that start with a
 * place or person (杞人忧天 Qi3 ren2 you1 tian1), which would otherwise read as names.
 */
export function entryKind(e: { simplified: string; pinyin: string; definitions: string[] }): EntryKind {
  const len = [...headwordKey(e.simplified)].length
  if (len >= 3 && e.definitions.some((d) => /\(idiom\)/.test(d))) return 'idiom'
  if (/^[A-Z]/.test(e.pinyin)) return 'name'
  if (len === 1) return 'char'
  return 'word'
}

async function sha1(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function vectorKey(e: { source: string; traditional: string; simplified: string; pinyin: string }): Promise<string> {
  return sha1(`${e.source}|${e.traditional}|${e.simplified}|${e.pinyin}`)
}

export function documentHash(doc: { title: string; text: string }): Promise<string> {
  return sha1(`${DICT_VECTORS_VERSION}\n${doc.title}\n${doc.text}`)
}

/**
 * The DICT_VECTORS binding as the V2 API it is at runtime. `wrangler types` declares
 * Vectorize bindings as the legacy VectorizeIndex, which lacks queryById.
 */
export function dictVectors(env: Env): Vectorize {
  return env.DICT_VECTORS as unknown as Vectorize
}

// ── Queries ──────────────────────────────────────────────────────────────────

export interface VectorMatch {
  entry: DictEntry
  /** Cosine similarity. */
  score: number
}

export interface VectorFilter {
  /** Only these kinds. */
  kinds?: EntryKind[]
  /** Leave out proper nouns (ignored when `kinds` is given). */
  excludeNames?: boolean
}

export function vectorizeFilter(f: VectorFilter = {}): VectorizeVectorMetadataFilter | undefined {
  if (f.kinds?.length) return f.kinds.length === 1 ? { kind: f.kinds[0]! } : { kind: { $in: f.kinds } }
  if (f.excludeNames) return { kind: { $ne: 'name' } }
  return undefined
}

/** Rare single characters (frequency 0) crowd near-synonym lists; nudge them down. */
const RARE_CHAR_PENALTY = 0.03

/**
 * Best query→entry score below which a query has no real neighbours: measured
 * 2026-12-15, real queries (fridge, henpecked, umbrella, descriptions) top out at
 * ≥ 0.50, gibberish (blorftangle, asdfqwer, xkcd, lorem ipsum) at ≤ 0.455.
 * Entry→entry scores ("similar words") run higher and don't use it. Re-measure
 * when the embedding model changes.
 */
export const QUERY_FLOOR = 0.47
/** Matches further than this below the best one are mostly noise. */
export const RELEVANCE_WINDOW = 0.05

/** Matches worth showing: none when the best is under `floor`, else those within `window` of it. */
export function relevantMatches(matches: VectorMatch[], opts: { floor?: number; window?: number } = {}): VectorMatch[] {
  if (!matches.length) return matches
  const best = Math.max(...matches.map((m) => m.score))
  if (opts.floor !== undefined && best < opts.floor) return []
  const window = opts.window ?? RELEVANCE_WINDOW
  return matches.filter((m) => m.score >= best - window)
}

export function adjustedScore(m: VectorMatch): number {
  return m.score - ([...m.entry.simplified].length === 1 && !m.entry.freq ? RARE_CHAR_PENALTY : 0)
}

/** Entries for vector keys, in this database. Keys without a mapping are dropped. */
export async function entriesForKeys(env: Env, keys: string[]): Promise<Map<string, DictEntry>> {
  const out = new Map<string, DictEntry>()
  if (!keys.length) return out
  const { results } = await env.DB
    .prepare(`SELECT v.vector_key, ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
              JOIN dictionary_entry_vector v ON v.entry_id = e.id
              WHERE v.vector_key IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(keys))
    .all<EntryRow & { vector_key: string }>()
  const entries = await withDefinitions(env, results.map(({ vector_key: _key, ...row }) => row))
  results.forEach((r, i) => out.set(r.vector_key, entries[i]!))
  return out
}

async function resolveMatches(env: Env, matches: VectorizeMatch[]): Promise<VectorMatch[]> {
  const entries = await entriesForKeys(env, matches.map((m) => m.id))
  const out: VectorMatch[] = []
  const seen = new Set<number>()
  for (const m of matches) {
    const entry = entries.get(m.id)
    // Two keys can map to one entry for a while (its source changed; the old key
    // is forgotten at the end of the next index update).
    if (entry && !seen.has(entry.id)) { seen.add(entry.id); out.push({ entry, score: m.score }) }
  }
  return out.sort((a, b) => adjustedScore(b) - adjustedScore(a))
}

/** Whether the index has been built for this database (no vectors → no semantic search). */
export async function vectorsAvailable(env: Env): Promise<boolean> {
  if (!env.DICT_VECTORS) return false
  const row = await env.DB.prepare(`SELECT 1 AS ok FROM dictionary_entry_vector LIMIT 1`).first<{ ok: number }>()
  return !!row
}

/**
 * Nearest entries to each text (English meanings or Chinese), one embedding call
 * for all of them. topK ≤ 100 (Vectorize's limit without metadata).
 */
export async function vectorSearchMany(
  env: Env,
  texts: string[],
  opts: { topK?: number; filter?: VectorFilter } = {},
): Promise<VectorMatch[][]> {
  if (!texts.length) return []
  const vectors = await embedTexts(env, texts, 'query')
  const topK = Math.min(opts.topK ?? 30, 100)
  const filter = vectorizeFilter(opts.filter)
  const results = await Promise.all(vectors.map((v) => dictVectors(env).query(v, { topK, filter, returnMetadata: 'none' })))
  return Promise.all(results.map((r) => resolveMatches(env, r.matches ?? [])))
}

export async function vectorSearch(env: Env, text: string, opts: { topK?: number; filter?: VectorFilter } = {}): Promise<VectorMatch[]> {
  return (await vectorSearchMany(env, [text], opts))[0] ?? []
}

/**
 * Entries closest in meaning to a given entry, from its own stored vector (no
 * embedding call). Other readings of the same headword are left out, and so are
 * proper nouns unless the entry is one (or `filter` says otherwise).
 */
export async function similarEntries(
  env: Env, entryId: number, limit = 8, filter?: VectorFilter,
): Promise<{ indexed: boolean; exists: boolean; results: VectorMatch[] }> {
  const row = await env.DB
    .prepare(`SELECT v.vector_key, e.simplified, e.pinyin FROM dictionary_entry_vector v
              JOIN dictionary_entry e ON e.id = v.entry_id WHERE v.entry_id = ?`)
    .bind(entryId)
    .first<{ vector_key: string; simplified: string; pinyin: string }>()
  if (!row) {
    const exists = await env.DB.prepare(`SELECT 1 AS ok FROM dictionary_entry WHERE id = ?`).bind(entryId).first<{ ok: number }>()
    return { indexed: false, exists: !!exists, results: [] }
  }
  let res: VectorizeMatches
  try {
    res = await dictVectors(env).queryById(row.vector_key, {
      topK: Math.min(limit * 2 + 6, 100),
      filter: vectorizeFilter(filter ?? { excludeNames: !/^[A-Z]/.test(row.pinyin) }),
      returnMetadata: 'none',
    })
  } catch {
    // The vector isn't (yet) in the index: upserts are applied asynchronously.
    return { indexed: true, exists: true, results: [] }
  }
  const self = headwordKey(row.simplified)
  const matches = await resolveMatches(env, (res.matches ?? []).filter((m) => m.id !== row.vector_key))
  const seen = new Set<string>([self])
  const results: VectorMatch[] = []
  for (const m of matches) {
    const key = headwordKey(m.entry.simplified)
    if (seen.has(key)) continue
    seen.add(key)
    results.push(m)
    if (results.length >= limit) break
  }
  return { indexed: true, exists: true, results }
}
