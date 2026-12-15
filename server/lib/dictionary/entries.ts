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
  /** How the entry matched a basic search. */
  match?: 'exact' | 'prefix' | 'contains' | 'definition'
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

/** SQL condition + binds for entries that may match `tokens` as a whole. */
export function candidateCondition(tokens: PosToken[]): { sql: string; binds: string[] } {
  const plain = plainLookup(tokens)
  if (plain) {
    return plain.prefix
      ? { sql: `e.pinyin_plain >= ? AND e.pinyin_plain < ?`, binds: [plain.plain, plain.plain + '￿'] }
      : { sql: `e.pinyin_plain = ?`, binds: [plain.plain] }
  }
  if (tokens.some((t) => t.kind === 'lit')) {
    const g = headwordGlob(tokens)
    return { sql: `(e.simplified_key GLOB ? OR e.traditional_key GLOB ?)`, binds: [g, g] }
  }
  return { sql: `(' ' || e.pinyin_norm || ' ') GLOB ?`, binds: [pinyinGlob(tokens)] }
}

// ── English ───────────────────────────────────────────────────────────────────

/** FTS5 expression for words in definitions: a phrase, with an optional prefix on the last word. */
export function ftsDefinitionQuery(text: string, prefixLast = false): string | null {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu)?.map((w) => w.replace(/'/g, ' ').trim()).filter(Boolean)
  if (!words?.length) return null
  const phrase = `"${words.join(' ')}"`
  return `{definitions_text} : ${phrase}${prefixLast ? ' *' : ''}`
}

function normalizeGloss(s: string): string {
  return s
    .toLowerCase()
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
    else if (d.split(/[;,]/).some((c) => normalizeGloss(c) === q)) tier = 1
    else if (starts.test(n)) tier = 2
    else if (contains.test(d.toLowerCase())) tier = 3
    if (tier !== null && (!best || tier < best[0])) best = [tier, i]
  })
  return best
}

/** Entries whose only senses are cross-references ("variant of X", "used in Y"). */
export function isCrossReference(defs: string[]): boolean {
  return defs.length > 0 && defs.every((d) => /^(old |archaic |japanese |korean |erhua )?variant of |^used in |^see [^\s]|^surname [A-Z]/i.test(d))
}
