// Basic dictionary search: single entries matching a query.
//
// Chinese / pinyin / wildcard patterns match in tiers — exact, then entries
// starting with the query, then (Chinese only) entries containing it — unless
// the query has its own * (then it means exactly what it says). Latin input
// that is valid pinyin is also searched as English; the two come back as
// separate groups. Results are ranked by word frequency within each tier.
// When nothing matches an English reading ("fridge" — CEDICT says "refrigerator"),
// entries close in meaning come from the vector index instead (a 'meaning' group).

import { parseQuery, type ParsedQuery, type PosToken, type QueryPart } from '../../../shared/dictionary/query'
import { entryForm, matchTokens } from '../../../shared/dictionary/match'
import {
  ENTRY_COLUMNS, ENTRY_FROM, ENTRY_ORDER, candidateCondition, ftsDefinitionQuery,
  definitionTier, isCrossReference, withDefinitions, englishScore, simplifications, type DictEntry, type EntryRow,
} from './entries'
import { QUERY_FLOOR, adjustedScore, relevantMatches, vectorSearch, vectorsAvailable } from './vectors'

export type { DictEntry } from './entries'

/** Entries in the "close in meaning" fallback group. */
const MEANING_FALLBACK = 8
/** A light frequency tiebreak among the fallback's close neighbours (a full prior promotes junk). */
const FALLBACK_FREQ_WEIGHT = 0.01

export interface SearchParams {
  q?: string
  /** Legacy filter: some syllable has this tone (1–5). */
  tone?: string
  /** Legacy filter: definition contains these words (same as def: in q). */
  def?: string
  /** Exact headword / pinyin matches only, no English (the reader's lookup popup). */
  headwordsOnly?: boolean
  /** Results per group (default 50, max 200). */
  limit?: number
  /** Fall back to entries close in meaning when an English reading finds nothing (default true). */
  semantic?: boolean
}

export interface SearchGroup {
  kind: 'hanzi' | 'pinyin' | 'english' | 'meaning'
  results: DictEntry[]
  hasMore: boolean
}

export interface BasicSearchResult {
  groups: SearchGroup[]
  parts: QueryPart[]
  errors: string[]
}

type Tier = 'exact' | 'prefix' | 'contains'

export async function basicSearch(env: Env, params: SearchParams): Promise<BasicSearchResult> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 200))
  let raw = params.q?.trim() ?? ''
  if (params.def?.trim()) raw += ` def:"${params.def.trim().replace(/"/g, '')}"`
  const parsed = parseQuery(raw, 'basic')
  const out: BasicSearchResult = { groups: [], parts: parsed.parts, errors: parsed.errors }
  if (parsed.errors.length) return out
  const tone = /^[1-5]$/.test(params.tone ?? '') ? Number(params.tone) : null

  if (parsed.patterns.length) {
    const results = await patternSearch(env, parsed, limit + 1, params.headwordsOnly ?? false, tone)
    out.groups.push({
      kind: parsed.hasHanzi || (!parsed.hasPinyin && parsed.patterns.some((p) => p.some((t) => t.kind === 'lit'))) ? 'hanzi' : 'pinyin',
      results: results.entries.slice(0, limit),
      hasMore: results.entries.length > limit || results.truncated,
    })
  }
  if (parsed.english && !params.headwordsOnly) {
    const results = await englishSearch(env, parsed.english, parsed.defFilters, limit + 1, tone)
    out.groups.push({ kind: 'english', results: results.slice(0, limit), hasMore: results.length > limit })
  }
  // A pinyin reading that found nothing is noise next to English results.
  if (out.groups.length > 1) out.groups = out.groups.filter((g) => g.results.length)
  // English first when the other reading is a guess: unfinished pinyin ("big" → bi·g…)
  // or Latin letters as headword characters ("I").
  const strongPattern = parsed.hasHanzi ||
    (parsed.hasPinyin && parsed.patterns.some((p) => p.some((t) => t.kind === 'syl') && !p.some((t) => t.kind === 'syl' && t.partial)))
  if (!strongPattern && out.groups.length > 1) out.groups.sort((a, b) => Number(b.kind === 'english') - Number(a.kind === 'english'))

  // Nothing at all matched, and the query has an English reading: entries close in
  // meaning instead. Only then — vector neighbours' scores can't be thresholded, so
  // they never sit next to real lexical matches.
  if (parsed.english && !params.headwordsOnly && params.semantic !== false && !parsed.parts.some((p) => p.kind === 'def') && out.groups.every((g) => !g.results.length)) {
    const near = await meaningFallback(env, parsed.english)
    if (near.length) out.groups = [{ kind: 'meaning', results: near, hasMore: false }]
  }
  return out
}

async function meaningFallback(env: Env, english: string): Promise<DictEntry[]> {
  try {
    if (!(await vectorsAvailable(env))) return []
    // None for gibberish ("asdfqwer"); among close neighbours, commoner words first (冰箱 before 冰棺).
    const matches = relevantMatches(
      await vectorSearch(env, english, { topK: MEANING_FALLBACK * 2, filter: { excludeNames: true } }),
      { floor: QUERY_FLOOR },
    )
    return matches
      .map((m) => ({ m, s: adjustedScore(m) + FALLBACK_FREQ_WEIGHT * Math.log10((m.entry.freq ?? 0) + 1) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, MEANING_FALLBACK)
      .map(({ m }) => ({ ...m.entry, match: 'meaning' as const, score: Math.round(m.score * 1000) / 1000 }))
  } catch {
    return []
  }
}

/**
 * Flat result list (the agent's dictionarySearch tool and older callers). Lexical
 * only: a caller that flattens groups can't tell "close in meaning" from a match.
 */
export async function searchDictionary(env: Env, params: SearchParams): Promise<DictEntry[]> {
  const { groups } = await basicSearch(env, { semantic: false, ...params })
  return groups.flatMap((g) => g.results)
}

/** Entries defined with an English word or phrase itself — a whole sense, or one item of it (tiers 0–1) — best first. */
export async function definitionMatches(env: Env, english: string, limit: number): Promise<DictEntry[]> {
  const results = await englishSearch(env, english, [], Math.max(limit * 4, 40), null)
  return results.filter((e) => (definitionTier(e.definitions, english)?.[0] ?? 9) <= 1).slice(0, limit)
}

// ── Pattern (Chinese / pinyin / wildcards) ───────────────────────────────────

function tierPatterns(tokens: PosToken[], tier: Tier): PosToken[] | null {
  // With its own wildcards (? or *) a query means exactly that pattern.
  const explicit = tokens.some((t) => t.kind === 'star' || t.kind === 'any')
  const star: PosToken = { kind: 'star', from: -1, to: -1 }
  if (tier === 'exact') return tokens
  if (explicit) return null
  if (tier === 'prefix') return [...tokens, star]
  // contains: only for patterns with Chinese characters ("好" → 你好); for pinyin it is noise.
  return tokens.some((t) => t.kind === 'lit' && /\p{Script=Han}/u.test(t.char)) ? [star, ...tokens, star] : null
}

async function patternSearch(env: Env, parsed: ParsedQuery, want: number, exactOnly: boolean, tone: number | null): Promise<{ entries: DictEntry[]; truncated: boolean }> {
  const seen = new Set<number>()
  const collected: DictEntry[] = []
  let truncated = false

  // Mixed scripts within a word (学習): also look the all-simplified form up.
  const lits = parsed.patterns.flatMap((p) => p.filter((t) => t.kind === 'lit').map((t) => (t as { char: string }).char))
  const simp = lits.length ? await simplifications(env, lits) : new Map<string, string>()
  const patterns = [...parsed.patterns]
  if (simp.size) {
    for (const p of parsed.patterns) {
      if (!p.some((t) => t.kind === 'lit' && simp.has(t.char))) continue
      patterns.push(p.map((t) => (t.kind === 'lit' && simp.has(t.char) ? { ...t, char: simp.get(t.char)! } : t)))
    }
  }
  const tiers: Tier[] = exactOnly ? ['exact'] : ['exact', 'prefix', 'contains']
  const defFts = parsed.defFilters.map((d) => ftsDefinitionQuery(d)).filter((x): x is string => !!x)

  for (const tier of tiers) {
    if (collected.length >= want) break
    const alternatives = patterns.map((p) => tierPatterns(p, tier)).filter((p): p is PosToken[] => !!p)
    if (!alternatives.length) continue

    // One SQL query per distinct candidate condition (pinyin readings often share one).
    const conditions = new Map<string, { sql: string; binds: string[] }>()
    for (const alt of alternatives) {
      const c = candidateCondition(alt)
      conditions.set(c.sql + '\0' + c.binds.join('\0'), c)
    }
    const fetchN = Math.min(Math.max((want - collected.length) * 4, 80), 800)
    const rows: EntryRow[] = []
    for (const c of conditions.values()) {
      const binds: (string | number)[] = [...c.binds]
      let where = c.sql
      for (const f of defFts) { where += ` AND e.id IN (SELECT rowid FROM dictionary_fts WHERE dictionary_fts MATCH ?)`; binds.push(f) }
      const { results } = await env.DB
        .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE ${where} ${ENTRY_ORDER} LIMIT ?`)
        .bind(...binds, fetchN)
        .all<EntryRow>()
      if (results.length >= fetchN) truncated = true
      rows.push(...results)
    }

    // The simplified-key alternative only finds candidates; each must still match the query as typed.
    const verify = parsed.patterns.map((p) => tierPatterns(p, tier)).filter((p): p is PosToken[] => !!p)
    const matched = rows.filter((r) => {
      if (seen.has(r.id)) return false
      const form = entryForm(r)
      if (tone !== null && !form.syl?.some((s) => s.tone === tone)) return false
      return verify.some((alt) => matchTokens(alt, form))
    })
    matched.forEach((r) => seen.add(r.id))
    const entries = await withDefinitions(env, dedupeById(matched))
    const kept = entries.filter((e) => parsed.defFilters.every((d) => definitionTier(e.definitions, d) !== null))
    collected.push(...rank(kept).map((e) => ({ ...e, match: tier })))
  }
  return { entries: collected.slice(0, want), truncated }
}

function dedupeById<T extends { id: number }>(rows: T[]): T[] {
  const seen = new Set<number>()
  return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
}

/** Frequency first; within a headword, real senses before cross-references and proper nouns. */
function rank(entries: DictEntry[]): DictEntry[] {
  return entries
    .map((e, i) => ({ e, i, xref: isCrossReference(e.definitions) ? 1 : 0, proper: /^[A-Z]/.test(e.pinyin) ? 1 : 0 }))
    .sort((a, b) =>
      (b.e.freq ?? 0) - (a.e.freq ?? 0) ||
      [...a.e.simplified].length - [...b.e.simplified].length ||
      a.xref - b.xref || a.proper - b.proper || a.i - b.i)
    .map((x) => x.e)
}

// ── English ───────────────────────────────────────────────────────────────────

async function englishSearch(env: Env, english: string, defFilters: string[], want: number, tone: number | null): Promise<DictEntry[]> {
  const run = async (prefixLast: boolean) => {
    const fts = ftsDefinitionQuery(english, prefixLast)
    if (!fts) return []
    const binds: (string | number)[] = [fts]
    let where = `e.id IN (SELECT rowid FROM dictionary_fts WHERE dictionary_fts MATCH ?)`
    for (const d of defFilters) {
      const f = ftsDefinitionQuery(d)
      if (f) { where += ` AND e.id IN (SELECT rowid FROM dictionary_fts WHERE dictionary_fts MATCH ?)`; binds.push(f) }
    }
    // Rank a generous frequency-ordered slice: the best definition matches are
    // nearly always among the commoner words.
    const { results } = await env.DB
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE ${where} ${ENTRY_ORDER} LIMIT 600`)
      .bind(...binds)
      .all<EntryRow>()
    return results
  }
  let rows = await run(false)
  let prefix = false
  if (!rows.length && /[a-z]$/i.test(english)) { rows = await run(true); prefix = true }
  if (tone !== null) rows = rows.filter((r) => entryForm(r).syl?.some((s) => s.tone === tone))

  const entries = await withDefinitions(env, rows)
  const scored = entries
    .map((e, i) => {
      const t = definitionTier(e.definitions, english)
      const tier = t ? t[0] : prefix ? 3 : null
      const score = tier === null ? 0 : englishScore(e.freq ?? 0, tier, t ? t[1] : 4, isCrossReference(e.definitions))
      return { e, i, tier, score }
    })
    .filter((x) => x.tier !== null)
    .sort((a, b) => b.score - a.score || a.i - b.i)
  return scored.slice(0, want).map((x) => ({ ...x.e, match: 'definition' as const }))
}
