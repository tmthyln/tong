// Exact matching of a dictionary entry against a positional query pattern.
//
// The SQL layer only narrows candidates (GLOB / indexed pinyin); this decides.

import { parseCedictSyllable, type Tone } from './pinyin'
import type { PosToken } from './query'

export interface EntryForm {
  /** Simplified headword, one string per position (separators like · removed). */
  s: string[]
  /** Traditional headword, aligned with `s`. */
  t: string[]
  /** Syllable per position; null when pinyin and headword do not align (e.g. "21三体综合症"). */
  syl: Array<{ syl: string; tone: Tone | null }> | null
}

const HEADWORD_SEPARATORS = /[·・，,]/u

export function entryForm(e: { simplified: string; traditional: string; pinyin: string }): EntryForm {
  const s = [...e.simplified].filter((c) => !HEADWORD_SEPARATORS.test(c))
  let t = [...e.traditional].filter((c) => !HEADWORD_SEPARATORS.test(c))
  if (t.length !== s.length) t = s
  const tokens = e.pinyin.trim().split(/\s+/).filter((x) => x && !/^[,·・]$/.test(x))
  let syl: EntryForm['syl'] = null
  if (tokens.length === s.length) {
    const parsed = tokens.map(parseCedictSyllable)
    if (parsed.every((p) => p !== null)) syl = parsed as NonNullable<EntryForm['syl']>
  }
  return { s, t, syl }
}

function positionMatches(tok: PosToken, form: EntryForm, k: number): boolean {
  switch (tok.kind) {
    case 'lit': {
      const c = tok.char.toLowerCase()
      return form.s[k]!.toLowerCase() === c || form.t[k]!.toLowerCase() === c
    }
    case 'syl': {
      const p = form.syl?.[k]
      if (!p) return false
      if (tok.partial ? !p.syl.startsWith(tok.syl) : p.syl !== tok.syl) return false
      return tok.tone === null || p.tone === tok.tone || (tok.tone === 5 && p.tone === null)
    }
    case 'any':
      return tok.tone === null || form.syl?.[k]?.tone === tok.tone
    default:
      return false
  }
}

/**
 * Whether the whole entry matches `tokens` (lit / syl / any = one position, star =
 * zero or more). Separators and glosses never occur inside an entry pattern.
 */
export function matchTokens(tokens: PosToken[], form: EntryForm): boolean {
  const m = form.s.length
  const n = tokens.length
  // reach[j] after processing token i: positions 0..j-1 consumed.
  let reach = new Uint8Array(m + 1)
  reach[0] = 1
  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!
    const next = new Uint8Array(m + 1)
    if (tok.kind === 'star') {
      let on = 0
      for (let j = 0; j <= m; j++) {
        if (reach[j]) on = 1
        if (on) next[j] = 1
      }
    } else if (tok.kind === 'lit' || tok.kind === 'syl' || tok.kind === 'any') {
      for (let j = 0; j < m; j++) if (reach[j] && positionMatches(tok, form, j)) next[j + 1] = 1
    } else {
      return false
    }
    reach = next
    if (!reach.some((x) => x)) return false
  }
  return reach[m] === 1
}

/** Which headword form (simplified/traditional) the literal tokens matched, for display. */
export function matchedScript(tokens: PosToken[], form: EntryForm): 'simplified' | 'traditional' {
  const lits = tokens.filter((t) => t.kind === 'lit').map((t) => (t as { char: string }).char)
  if (!lits.length) return 'simplified'
  const inS = lits.filter((c) => form.s.includes(c)).length
  const inT = lits.filter((c) => form.t.includes(c)).length
  return inT > inS ? 'traditional' : 'simplified'
}
