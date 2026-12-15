// Dictionary query language (shared by the Dictionary view and the Worker).
//
// One tokenizer serves both text modes:
//   basic     single entries; pure-Latin input is read as pinyin AND English
//   advanced  sequences of entries covering the whole query
//
// Syntax (spaces between Chinese characters and pinyin are optional):
//   水 喝水           Chinese characters (simplified or traditional)
//   shui shui3 shuǐ   pinyin syllable, any / given tone (0 or 5 = neutral)
//   nihao ni3hao3     unseparated pinyin; ambiguous runs ("xian") yield several readings
//   ? _               exactly one character / syllable; ?3 = one syllable in tone 3
//   *                 any number of characters (also zero)
//   [water] "to eat"  English: basic → definition search; advanced → one word meaning this
//   def:river         basic: results must have this word in a definition
//   py: / en:         prefix: read the query only as pinyin / only as English

import { isPinyinRunChar, syllabify, type Syllable, type Tone } from './pinyin'

export type { Tone } from './pinyin'
export type QueryMode = 'basic' | 'advanced'

interface Span { from: number; to: number }

export type PosToken =
  | ({ kind: 'lit'; char: string } & Span)
  | ({ kind: 'syl'; syl: string; tone: Tone | null; partial: boolean } & Span)
  | ({ kind: 'any'; tone: Tone | null } & Span)
  | ({ kind: 'star' } & Span)
  | ({ kind: 'gloss'; text: string } & Span)
  | ({ kind: 'sep'; text: string } & Span)

/** How a stretch of the input was understood — shown to the user as chips. */
export interface QueryPart extends Span {
  kind: 'hanzi' | 'pinyin' | 'wildcard' | 'english' | 'literal' | 'def' | 'sep'
  text: string
  /** Readable interpretation, e.g. "ni3 hao" or "xian | xi·an". */
  detail?: string
}

export interface ParsedQuery {
  raw: string
  mode: QueryMode
  /** Positional readings (one per pinyin syllabification); [] when there is none. */
  patterns: PosToken[][]
  /** Basic mode: text to search in English definitions, or null. */
  english: string | null
  /** Basic mode: `def:` filters — every one must occur in a result's definitions. */
  defFilters: string[]
  hasHanzi: boolean
  hasPinyin: boolean
  hasWildcard: boolean
  parts: QueryPart[]
  /** Problems that prevent a search (shown instead of results). */
  errors: string[]
}

const MAX_POSITIONS = 80
const MAX_PATTERNS = 8

const HAN_RE = /[\p{Script=Han}〇]/u
const SEP_RE = /[，。、；：！,.;!…·・「」『』（）()《》〈〉“”‘—\-~～\/\\|]/u
const ENGLISH_GLUE = new Set(['to', 'the', 'of', 'an', 'be', 'a'])

type Piece =
  | ({ type: 'han'; char: string } & Span)
  | ({ type: 'any'; tone: Tone | null } & Span)
  | ({ type: 'star' } & Span)
  | ({ type: 'quote'; text: string } & Span)
  | ({ type: 'run'; text: string } & Span)
  | ({ type: 'sep'; text: string } & Span)

function scan(src: string, base: number, mode: QueryMode): Piece[] {
  const pieces: Piece[] = []
  const chars = [...src]
  // Offsets are UTF-16 code units into the raw query (what the UI highlights).
  const offs: number[] = []
  let o = base
  for (const c of chars) { offs.push(o); o += c.length }
  offs.push(o)

  let k = 0
  let runStart = -1
  const flushRun = (end: number) => {
    if (runStart < 0) return
    pieces.push({ type: 'run', text: src.slice(offs[runStart]! - base, offs[end]! - base), from: offs[runStart]!, to: offs[end]! })
    runStart = -1
  }
  while (k < chars.length) {
    const c = chars[k]!
    if (isPinyinRunChar(c) || /[0-9]/.test(c)) {
      if (runStart < 0) runStart = k
      k++
      continue
    }
    flushRun(k)
    if (/\s/.test(c)) { k++; continue }
    if (c === '[' || c === '"' || c === '“' || c === '［') {
      const close = c === '[' ? ']' : c === '［' ? '］' : c === '“' ? '”' : '"'
      let e = k + 1
      while (e < chars.length && chars[e] !== close) e++
      const text = chars.slice(k + 1, e).join('').trim()
      if (HAN_RE.test(text)) {
        // Quoted Chinese (他说“你好”) is dialogue, not an English phrase: the quote
        // marks are punctuation and the inside is read as usual.
        pieces.push({ type: 'sep', text: c, from: offs[k]!, to: offs[k + 1]! })
        k++
        continue
      }
      if (text) pieces.push({ type: 'quote', text, from: offs[k]!, to: offs[Math.min(e + 1, chars.length)]! })
      k = e + 1
      continue
    }
    if (c === '?' || c === '_' || c === '？' || c === '＿') {
      // A full-width ？ ending a pasted sentence is punctuation, not a wildcard.
      const trailing = c === '？' && mode === 'advanced' && chars.slice(k + 1).every((x) => /\s/.test(x))
      if (trailing && pieces.length) { pieces.push({ type: 'sep', text: c, from: offs[k]!, to: offs[k + 1]! }); k++; continue }
      let tone: Tone | null = null
      let e = k + 1
      if (e < chars.length && /[0-5]/.test(chars[e]!)) { tone = (chars[e] === '0' ? 5 : Number(chars[e])) as Tone; e++ }
      pieces.push({ type: 'any', tone, from: offs[k]!, to: offs[e]! })
      k = e
      continue
    }
    if (c === '*' || c === '＊' || c === '%') {
      // Collapse runs of stars: "**" means the same as "*".
      if (pieces.at(-1)?.type !== 'star') pieces.push({ type: 'star', from: offs[k]!, to: offs[k + 1]! })
      k++
      continue
    }
    if (HAN_RE.test(c)) {
      pieces.push({ type: 'han', char: c, from: offs[k]!, to: offs[k + 1]! })
      k++
      continue
    }
    if (c === '·' || c === '・' || c === '•') {
      // Name dots (亚当·斯密) are not in the headword keys we match against.
      k++
      continue
    }
    if (SEP_RE.test(c) || /\p{P}|\p{S}/u.test(c)) {
      pieces.push({ type: 'sep', text: c, from: offs[k]!, to: offs[k + 1]! })
      k++
      continue
    }
    // Anything else (other scripts, emoji): a literal character.
    pieces.push({ type: 'han', char: c, from: offs[k]!, to: offs[k + 1]! })
    k++
  }
  flushRun(chars.length)
  return pieces
}

function formatSyllables(s: Syllable[]): string {
  return s.map((x) => x.syl + (x.tone ?? '') + (x.partial ? '…' : '')).join('·')
}

/** Cartesian product of per-run readings, fewest positions first, capped. */
function product<T>(lists: T[][][], cap: number): T[][] {
  let acc: T[][] = [[]]
  for (const options of lists) {
    const next: T[][] = []
    for (const prefix of acc) for (const opt of options) next.push([...prefix, ...opt])
    next.sort((a, b) => a.length - b.length)
    acc = next.slice(0, cap)
  }
  return acc
}

export function parseQuery(rawInput: string, mode: QueryMode): ParsedQuery {
  // NFC: decomposed tone marks (n + U+030C) read like precomposed ones.
  const raw = (rawInput ?? '').normalize('NFC')
  const result: ParsedQuery = {
    raw, mode, patterns: [], english: null, defFilters: [],
    hasHanzi: false, hasPinyin: false, hasWildcard: false, parts: [], errors: [],
  }
  if (!raw.trim()) return result

  // ── Prefixes and def: filters ──────────────────────────────────────────────
  let body = raw
  let base = 0
  let force: 'pinyin' | 'english' | null = null
  const prefix = /^\s*(py|pinyin|en|eng|english):\s*/i.exec(body)
  if (prefix) {
    force = prefix[1]!.toLowerCase().startsWith('p') ? 'pinyin' : 'english'
    base = prefix[0].length
    body = body.slice(base)
  }

  const defs: Array<{ text: string } & Span> = []
  body = body.replace(/(^|\s)def:("([^"]*)"?|\S*)/gi, (m, lead: string, val: string, quoted: string | undefined, at: number) => {
    const text = (quoted ?? val).trim().replace(/[[\]]/g, '')
    const from = base + at + lead.length
    const width = m.length - lead.length
    // Advanced: a word slot right where it was typed ("def:big 狗" = big dog) — the
    // same width, so offsets stay put. Basic: a filter, blanked out of the query.
    if (mode === 'advanced' && text) return lead + `[${text}]`.padEnd(width, ' ')
    if (text) defs.push({ text, from, to: base + at + m.length })
    return lead + ' '.repeat(width)
  })

  if (force === 'english' && mode === 'basic') {
    const text = [body.trim(), ...defs.map((d) => d.text)].filter(Boolean).join(' ').replace(/^\[|\]$/g, '').replace(/^"|"$/g, '')
    result.english = text || null
    result.parts.push({ kind: 'english', text: raw.slice(base).trim(), from: base, to: raw.length })
    if (!result.english) result.errors.push('Type an English word or phrase after en:')
    return result
  }

  const pieces = scan(body, base, mode)
  result.hasHanzi = pieces.some((p) => p.type === 'han')
  result.hasWildcard = pieces.some((p) => p.type === 'any' || p.type === 'star')
  const positional = result.hasHanzi || result.hasWildcard || force === 'pinyin'
  const runs = pieces.filter((p): p is Extract<Piece, { type: 'run' }> => p.type === 'run')
  const lastRun = runs.at(-1)
  const endsInRun = !!lastRun && lastRun.to === raw.trimEnd().length

  // ── Read each Latin run as pinyin (all readings) or literal / English ──────
  const readings = new Map<Piece, Syllable[][]>()
  for (const r of runs) {
    const alts = syllabify(r.text, { base: r.from, allowPartial: mode === 'basic' && r === lastRun && endsInRun, cap: MAX_PATTERNS })
    if (alts.length) readings.set(r, alts)
  }
  const allRunsPinyin = runs.length > 0 && runs.every((r) => readings.has(r))
  // Advanced, no Chinese, some word that is not pinyin: an English sentence, so
  // words that happen to be pinyin ("tea" → te·a) are English too.
  const englishOnly = force === 'english' || (mode === 'advanced' && !result.hasHanzi && runs.some((r) => !readings.has(r) && /^[a-z]+$/i.test(r.text)))
  const hasToneInfo = runs.some((r) => /[0-5āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/i.test(r.text))
  const quotes = pieces.filter((p) => p.type === 'quote')

  // Basic mode, pure Latin: pinyin reading (if every run parses) + English reading.
  if (mode === 'basic' && !positional) {
    const words = [...runs.map((r) => r.text), ...quotes.map((q) => (q as { text: string }).text)].join(' ')
    if (quotes.length || !allRunsPinyin || (!hasToneInfo && !defs.length)) {
      result.english = [runs.map((r) => r.text).join(' '), ...quotes.map((q) => (q as { text: string }).text)].filter(Boolean).join(' ') || null
    }
    if (!quotes.length && allRunsPinyin) {
      result.patterns = product(runs.map((r) => readings.get(r)!.map((alt) => alt.map(sylToken))), MAX_PATTERNS)
      result.hasPinyin = true
      if (result.patterns.some((t) => countPositions(t) > MAX_POSITIONS)) {
        result.errors.push(`Query too long (max ${MAX_POSITIONS} syllables)`)
        result.patterns = []
      }
      for (const r of runs) result.parts.push({ kind: 'pinyin', text: r.text, from: r.from, to: r.to, detail: readings.get(r)!.map(formatSyllables).join(' | ') })
    }
    // Headwords written in Latin letters / digits (PK, 110, 3C, ACG): also as literal characters.
    if (!quotes.length && runs.length === 1 && /^[A-Za-z0-9]{1,12}$/.test(runs[0]!.text) && !allRunsPinyin && (/[A-Z0-9]/.test(runs[0]!.text) || runs[0]!.text.length <= 4)) {
      result.patterns.push(literalTokens(runs[0]!))
    }
    if (result.english !== null && !result.hasPinyin) {
      result.parts.push({ kind: 'english', text: words, from: pieces[0]?.from ?? base, to: pieces.at(-1)?.to ?? raw.length })
    } else if (result.english !== null) {
      result.parts.push({ kind: 'english', text: result.english, from: base, to: raw.length, detail: 'also searched as English' })
    }
    finishDefs(result, defs)
    if (!result.patterns.length && !result.english && !result.defFilters.length) result.errors.push('Nothing to search for')
    if (result.defFilters.length && !result.patterns.length && !result.english) {
      // def: alone is an English search (the first one; the rest stay filters).
      result.english = result.defFilters.shift()!
    }
    return result
  }

  // ── Positional reading (basic with Chinese/wildcards, or advanced) ─────────
  const perPiece: PosToken[][][] = []
  const glossBuffer: string[] = []
  let glueFrom: number | null = null
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!
    switch (p.type) {
      case 'han':
        perPiece.push([[{ kind: 'lit', char: p.char, from: p.from, to: p.to }]])
        result.parts.push({ kind: 'hanzi', text: p.char, from: p.from, to: p.to })
        break
      case 'any':
        perPiece.push([[{ kind: 'any', tone: p.tone, from: p.from, to: p.to }]])
        result.parts.push({ kind: 'wildcard', text: raw.slice(p.from, p.to), from: p.from, to: p.to, detail: p.tone ? `one syllable, tone ${p.tone}` : 'one character' })
        break
      case 'star':
        perPiece.push([[{ kind: 'star', from: p.from, to: p.to }]])
        result.parts.push({ kind: 'wildcard', text: '*', from: p.from, to: p.to, detail: 'any characters' })
        break
      case 'sep':
        if (mode === 'advanced') perPiece.push([[{ kind: 'sep', text: p.text, from: p.from, to: p.to }]])
        result.parts.push({ kind: 'sep', text: p.text, from: p.from, to: p.to })
        break
      case 'quote':
        if (mode === 'advanced') {
          perPiece.push([[{ kind: 'gloss', text: p.text, from: p.from, to: p.to }]])
          result.parts.push({ kind: 'english', text: p.text, from: p.from, to: p.to, detail: 'one word meaning this' })
        } else {
          glossBuffer.push(p.text)
          result.parts.push({ kind: 'english', text: p.text, from: p.from, to: p.to })
        }
        break
      case 'run': {
        const alts = readings.get(p)
        if (alts && !englishOnly) {
          const readingsHere = alts.map((alt) => alt.map(sylToken))
          // Capitals next to Chinese are more likely headword letters ("AA制", "B超") than pinyin.
          if (result.hasHanzi && /[A-Z]/.test(p.text)) readingsHere.unshift(literalTokens(p))
          perPiece.push(readingsHere)
          result.hasPinyin = true
          result.parts.push({ kind: 'pinyin', text: p.text, from: p.from, to: p.to, detail: alts.map(formatSyllables).join(' | ') })
        } else if (mode === 'advanced' && !result.hasHanzi && /^[a-z]+$/i.test(p.text)) {
          // Bare English word in an advanced query: one entry meaning it ("to" etc. glue onto the next word).
          const word = p.text.toLowerCase()
          if (ENGLISH_GLUE.has(word) && pieces[i + 1]?.type === 'run' && (englishOnly || !readings.has(pieces[i + 1]!))) {
            glossBuffer.push(p.text)
            glueFrom ??= p.from
            break
          }
          const text = [...glossBuffer.splice(0), p.text].join(' ')
          const from = glueFrom ?? p.from
          glueFrom = null
          perPiece.push([[{ kind: 'gloss', text, from, to: p.to }]])
          result.parts.push({ kind: 'english', text, from, to: p.to, detail: 'one word meaning this' })
        } else {
          // Not pinyin: literal characters (headwords like "AA制", "4S店", "T恤").
          perPiece.push([literalTokens(p)])
          result.parts.push({ kind: 'literal', text: p.text, from: p.from, to: p.to })
        }
        break
      }
    }
  }
  if (mode === 'basic' && glossBuffer.length) result.english = glossBuffer.join(' ')
  finishDefs(result, defs)

  let patterns = product(perPiece, MAX_PATTERNS).filter((t) => t.length > 0)
  if (patterns.some((t) => countPositions(t) > MAX_POSITIONS)) {
    result.errors.push(`Query too long (max ${MAX_POSITIONS} characters or syllables)`)
    patterns = []
  }
  if (patterns.length && !patterns[0]!.some(isAnchor)) {
    // Only wildcards: would match the whole dictionary.
    if (!patterns[0]!.some((t) => t.kind === 'any' && t.tone !== null) || mode === 'advanced') {
      result.errors.push('Add at least one character, syllable or English word to the wildcards')
      patterns = []
    }
  }
  result.patterns = patterns
  if (!patterns.length && !result.english && !result.errors.length) result.errors.push('Nothing to search for')
  return result
}

function finishDefs(result: ParsedQuery, defs: Array<{ text: string } & Span>) {
  result.defFilters = defs.map((d) => d.text)
  for (const d of defs) result.parts.push({ kind: 'def', text: d.text, from: d.from, to: d.to, detail: 'definition contains' })
}

function literalTokens(p: { text: string; from: number }): PosToken[] {
  const lits: PosToken[] = []
  let off = p.from
  for (const ch of p.text) {
    lits.push({ kind: 'lit', char: ch, from: off, to: off + ch.length })
    off += ch.length
  }
  return lits
}

function sylToken(s: Syllable): PosToken {
  return { kind: 'syl', syl: s.syl, tone: s.tone, partial: s.partial, from: s.from, to: s.to }
}

/** A token that constrains what an entry contains (wildcards and separators do not). */
export function isAnchor(t: PosToken): boolean {
  return t.kind === 'lit' || t.kind === 'syl' || t.kind === 'gloss'
}

export function countPositions(tokens: PosToken[]): number {
  return tokens.filter((t) => t.kind !== 'star').length
}
