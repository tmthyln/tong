// Shared row types and lookups for dictionary search.

import type { PosToken } from '../../../shared/dictionary/query'

export interface DictEntry {
  id: number
  traditional: string
  simplified: string
  pinyin: string
  definitions: string[]
  /** Word frequency (jieba count of the simplified form; 0 = unknown). */
  freq?: number
  /** How the entry matched a basic search ('meaning': close in meaning, from the vector index). */
  match?: 'exact' | 'prefix' | 'contains' | 'definition' | 'meaning'
  /** Cosine similarity, for 'meaning' matches. */
  score?: number
}

export interface EntryRow {
  id: number
  traditional: string
  simplified: string
  pinyin: string
  freq: number
}

/**
 * SELECT list / FROM clause for entry rows with their word frequency. A single
 * character's frequency is split between its readings by char_reading
 * (说 shuo1 keeps ~all of it, 说 shui4 almost none).
 */
export const ENTRY_COLUMNS = `e.id, e.traditional, e.simplified, e.pinyin,
  CAST(coalesce(f.freq, 0) * coalesce(r.share, 1) AS INTEGER) AS freq`
export const ENTRY_FROM = `dictionary_entry e
  LEFT JOIN dictionary_word_freq f ON f.word = e.simplified
  LEFT JOIN char_reading r ON length(e.simplified) = 1 AND r.character = e.simplified AND r.reading = e.pinyin_norm`
/** Most frequent first; proper nouns (capitalised pinyin) after common words. */
export const ENTRY_ORDER = `ORDER BY freq DESC, length(e.simplified), (e.pinyin GLOB '[A-Z]*'), e.id`

/** Total of jieba's frequencies (≈ corpus size) for unigram log-probabilities. */
export const FREQ_TOTAL = 60_101_964

export async function fetchDefinitions(env: Env, ids: number[]): Promise<Map<number, string[]>> {
  const defs = new Map<number, string[]>()
  if (!ids.length) return defs
  const { results } = await env.DB
    .prepare(
      `SELECT entry_id, definition FROM dictionary_definition
       WHERE entry_id IN (SELECT value FROM json_each(?))
       ORDER BY entry_id, sort_order`,
    )
    .bind(JSON.stringify(ids))
    .all<{ entry_id: number; definition: string }>()
  for (const r of results) {
    const list = defs.get(r.entry_id) ?? []
    list.push(r.definition)
    defs.set(r.entry_id, list)
  }
  return defs
}

export async function withDefinitions(env: Env, rows: EntryRow[]): Promise<DictEntry[]> {
  const defs = await fetchDefinitions(env, [...new Set(rows.map((r) => r.id))])
  return rows.map((r) => ({ ...r, definitions: defs.get(r.id) ?? [] }))
}

// ── GLOB patterns from query tokens (SQL narrows; matchTokens() decides) ──────

function globChar(c: string): string {
  if (/[*?[\]]/.test(c)) return `[${c}]`
  const lo = c.toLowerCase()
  const up = c.toUpperCase()
  return lo !== up ? `[${lo}${up}]` : c
}

/** Headword without name dots / idiom commas, as in the simplified_key / traditional_key columns. */
export function headwordKey(headword: string): string {
  return headword.replace(/[·・，,]/g, '')
}

/** Headword GLOB (over the *_key columns): literal chars kept, any one position → ?, star → *. */
export function headwordGlob(tokens: PosToken[]): string {
  return tokens.map((t) => (t.kind === 'lit' ? globChar(t.char) : t.kind === 'star' ? '*' : '?')).join('')
}

/**
 * GLOB over ' ' || pinyin_norm || ' ' (" ni3 hao3 "), a superset of what the tokens
 * accept. Every syllable starts after a space, so "*hao" cannot match "zhao3".
 */
export function pinyinGlob(tokens: PosToken[]): string {
  let out = ''
  for (const t of tokens) {
    if (t.kind === 'star') { out += '*'; continue }
    if (t.kind === 'syl') out += t.partial ? ` ${t.syl}*` : ` ${t.syl}${t.tone ?? '[1-5]'}`
    else if (t.kind === 'any') out += t.tone ? ` *${t.tone}` : ' *'
    else out += ' *'
  }
  return tokens.at(-1)?.kind === 'star' ? out : out + ' '
}

/** If tokens are only syllables (optionally a trailing star / partial syllable): the pinyin_plain lookup. */
export function plainLookup(tokens: PosToken[]): { plain: string; prefix: boolean } | null {
  let plain = ''
  let prefix = false
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.kind === 'syl') {
      plain += t.syl
      if (t.partial) { if (i !== tokens.length - 1 && tokens[i + 1]?.kind !== 'star') return null; prefix = true }
    } else if (t.kind === 'star' && i === tokens.length - 1 && i > 0) {
      prefix = true
    } else {
      return null
    }
  }
  return plain ? { plain, prefix } : null
}

/** D1 caps LIKE / GLOB patterns at 50 bytes (SQLITE_LIMIT_LIKE_PATTERN_LENGTH); longer ones fail the query. */
export const GLOB_MAX_BYTES = 50

const utf8 = new TextEncoder()
const fitsGlob = (pattern: string) => utf8.encode(pattern).length <= GLOB_MAX_BYTES

/** Runs of consecutive literal characters, longest first. */
function literalRuns(tokens: PosToken[]): string[] {
  const runs: string[] = []
  let cur = ''
  for (const t of tokens) {
    if (t.kind === 'lit') cur += t.char
    else if (cur) { runs.push(cur); cur = '' }
  }
  if (cur) runs.push(cur)
  return runs.sort((x, y) => y.length - x.length)
}

/**
 * SQL condition + binds for entries that may match `tokens` as a whole: a superset,
 * as precise as the indexes allow (equality / range where possible, GLOB within D1's
 * pattern limit, instr() beyond it). Headword and pinyin constraints are ANDed so
 * the frequency-ordered LIMIT is not spent on rows the matcher would reject.
 */
export function candidateCondition(tokens: PosToken[]): { sql: string; binds: string[] } {
  const parts: string[] = []
  const binds: string[] = []
  const lits = tokens.filter((t) => t.kind === 'lit') as Array<{ char: string }>

  if (lits.length) {
    const core = tokens.filter((t) => t.kind !== 'star')
    const lead = tokens[0]?.kind === 'star'
    const trail = tokens.at(-1)?.kind === 'star' && tokens.length > 1
    const simpleShape = core.every((t) => t.kind === 'lit') && tokens.length - core.length === Number(lead) + Number(trail)
    const text = lits.map((l) => l.char).join('')
    if (simpleShape && !/[a-z]/i.test(text)) {
      if (!lead && !trail) { parts.push(`(e.simplified_key = ? OR e.traditional_key = ?)`); binds.push(text, text) }
      else if (!lead) {
        parts.push(`((e.simplified_key >= ? AND e.simplified_key < ?) OR (e.traditional_key >= ? AND e.traditional_key < ?))`)
        binds.push(text, text + '\uffff', text, text + '\uffff')
      } else { parts.push(`(instr(e.simplified_key, ?) > 0 OR instr(e.traditional_key, ?) > 0)`); binds.push(text, text) }
    } else {
      const g = headwordGlob(tokens)
      if (fitsGlob(g)) { parts.push(`(e.simplified_key GLOB ? OR e.traditional_key GLOB ?)`); binds.push(g, g) }
      else {
        const run = literalRuns(tokens)[0]!
        parts.push(`(instr(lower(e.simplified_key), ?) > 0 OR instr(lower(e.traditional_key), ?) > 0)`)
        binds.push(run.toLowerCase(), run.toLowerCase())
        if (!tokens.some((t) => t.kind === 'star')) parts.push(`length(e.simplified_key) = ${core.length}`)
      }
    }
  }

  const pinyinTokens = tokens.filter((t) => t.kind === 'syl' || (t.kind === 'any' && t.tone !== null))
  if (pinyinTokens.length) {
    const plain = plainLookup(tokens)
    if (plain) {
      if (plain.prefix) { parts.push(`e.pinyin_plain >= ? AND e.pinyin_plain < ?`); binds.push(plain.plain, plain.plain + '\uffff') }
      else { parts.push(`e.pinyin_plain = ?`); binds.push(plain.plain) }
    }
    const g = pinyinGlob(tokens)
    if (fitsGlob(g)) { parts.push(`(' ' || e.pinyin_norm || ' ') GLOB ?`); binds.push(g) }
    else {
      // Too long for GLOB: require the most specific syllables as substrings.
      const subs = pinyinTokens
        .map((t) => (t.kind === 'syl' ? ` ${t.syl}${t.partial ? '' : t.tone ?? ''}` : null))
        .filter((x): x is string => !!x)
        .sort((x, y) => y.length - x.length)
        .slice(0, 3)
      for (const sub of new Set(subs)) { parts.push(`instr(' ' || e.pinyin_norm, ?) > 0`); binds.push(sub) }
    }
  }

  if (!parts.length) { parts.push(`(' ' || e.pinyin_norm || ' ') GLOB ?`); binds.push(fitsGlob(pinyinGlob(tokens)) ? pinyinGlob(tokens) : '*') }
  return { sql: parts.join(' AND '), binds }
}

/**
 * Simplified forms of traditional characters (學 → 学, 習 → 习), from single-character
 * entries, so a query mixing scripts within a word (学習) can be looked up by its
 * all-simplified key. The commonest mapping wins.
 */
export async function simplifications(env: Env, chars: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const han = [...new Set(chars)].filter((c) => /\p{Script=Han}/u.test(c))
  if (!han.length) return out
  const { results } = await env.DB
    .prepare(`SELECT e.traditional AS t, e.simplified AS s, coalesce(f.freq, 0) AS freq
              FROM dictionary_entry e LEFT JOIN dictionary_word_freq f ON f.word = e.simplified
              WHERE e.traditional IN (SELECT value FROM json_each(?)) AND e.simplified <> e.traditional
              ORDER BY freq DESC`)
    .bind(JSON.stringify(han))
    .all<{ t: string; s: string }>()
  for (const r of results) if (!out.has(r.t)) out.set(r.t, r.s)
  return out
}

// ── English ───────────────────────────────────────────────────────────────────

/** FTS5 expression for words in definitions: a phrase, with an optional prefix on the last word. */
export function ftsDefinitionQuery(text: string, prefixLast = false): string | null {
  const words = text.toLowerCase().replace(/[-‐–]/g, ' ').match(/[\p{L}\p{N}']+/gu)?.map((w) => w.replace(/'/g, ' ').trim()).filter(Boolean)
  if (!words?.length) return null
  const phrase = `"${words.join(' ')}"`
  return `{definitions_text} : ${phrase}${prefixLast ? ' *' : ''}`
}

function normalizeGloss(s: string): string {
  return s
    .toLowerCase()
    .replace(/[-‐–]/g, ' ')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/^\s*(lit\.|fig\.|abbr\. for|abbr\.|esp\.|also|to)\s+/, '')
    .replace(/^\s*(to|a|an|the)\s+/, '')
    .replace(/[\s.;,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * How well a definition list answers an English query: 0 a definition is the query
 * ("water", "to eat" ~ "eat"), 1 a clause of one is, 2 one starts with it, 3 one
 * contains it as whole words, null not at all. Second value: index of that definition.
 */
export function definitionTier(defs: string[], english: string): [number, number] | null {
  const q = normalizeGloss(english)
  if (!q) return null
  const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const starts = new RegExp(`^${esc}\\b`)
  const contains = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u')
  let best: [number, number] | null = null
  defs.forEach((d, i) => {
    const n = normalizeGloss(d)
    let tier: number | null = null
    if (n === q) tier = 0
    // An item of the sense, or a qualifier saying exactly this: 辣 "hot (spicy)".
    else if (d.split(/[;,]/).some((c) => normalizeGloss(c) === q) || [...d.matchAll(/\(([^)]*)\)/g)].some((m) => normalizeGloss(m[1]!) === q)) tier = 1
    else if (starts.test(n)) tier = 2
    else if (contains.test(d.toLowerCase().replace(/[-‐–]/g, ' '))) tier = 3
    if (tier !== null && (!best || tier < best[0])) best = [tier, i]
  })
  return best
}

/** Entries whose only senses are cross-references ("variant of X", "used in Y"). */
export function isCrossReference(defs: string[]): boolean {
  return defs.length > 0 && defs.every((d) => /^(old |archaic |japanese |korean |erhua )?variant of |^used in |^see [^\s]|^surname [A-Z]/i.test(d))
}

/**
 * Relevance of an entry to an English query: how commonly the word is used
 * (log frequency) against how loosely its definitions match — a common word whose
 * first sense is "big; large" beats a rare one defined as just "big".
 */
export function englishScore(freq: number, tier: number, sense: number, crossReference: boolean): number {
  return Math.log10(freq + 1) - 1.5 * tier - 0.4 * Math.min(sense, 8) - (crossReference ? 2 : 0)
}
