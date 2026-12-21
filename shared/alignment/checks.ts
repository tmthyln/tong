/**
 * Deterministic checks on an alignment (no model). Each issue is a claim for the judge to confirm (judgement.ts), not yet
 * something to show:
 *   number        an aligned group whose numbers / months / weekdays differ between the sides (1989 -> 1998, 周三 -> Tuesday)
 *   entity        a known entity (with a preferred translation) rendered otherwise, or missing from the draft
 *   untranslated  Chinese characters left in the translation
 */
import { hasCjk } from './lexicon'
import { ambiguousNumber, describeFact, factMismatch, facts } from './numbers'
import type { RawGroup } from './groups'
import type { AlignmentIssue, ClassifyInput, Span } from './types'

const text = (s: string, words: readonly Span[], idx: readonly number[]) => {
  // the group's words with their original separators inside contiguous runs, runs joined by " … "
  const runs: number[][] = []
  idx.forEach((k, n) => (n && k === idx[n - 1]! + 1 ? runs.at(-1)!.push(k) : runs.push([k])))
  return runs.map((r) => s.slice(words[r[0]!]![0], words[r.at(-1)!]![1])).join(' … ')
}

const ZH_NUMERAL = /[零〇一二两三四五六七八九十百千万亿\d.,]/

/** The group's text with each run widened over adjacent Chinese numeral characters (no-op for other languages). */
function numeralContext(s: string, words: readonly Span[], idx: readonly number[], lang: string): string {
  if (lang !== 'zh') return text(s, words, idx)
  const runs: number[][] = []
  idx.forEach((k, n) => (n && k === idx[n - 1]! + 1 ? runs.at(-1)!.push(k) : runs.push([k])))
  return runs.map((r) => {
    let a = words[r[0]!]![0], b = words[r.at(-1)!]![1]
    if (!ZH_NUMERAL.test(s.slice(a, b))) return s.slice(a, b)
    while (a > 0 && ZH_NUMERAL.test(s[a - 1]!)) a--
    while (b < s.length && ZH_NUMERAL.test(s[b]!)) b++
    return s.slice(a, b)
  }).join(' … ')
}

export function numberIssues(inp: ClassifyInput, groups: readonly RawGroup[]): AlignmentIssue[] {
  const out: AlignmentIssue[] = []
  for (const g of groups) {
    if (!g.src.length || !g.tgt.length) continue
    const st = text(inp.srcText, inp.srcWords, g.src), tt = text(inp.tgtText, inp.tgtWords, g.tgt)
    // Read the whole numeral a group's words sit in: segmentation can split one (二 | 十九岁 for 二十九岁 = 29).
    const sc = numeralContext(inp.srcText, inp.srcWords, g.src, inp.srcLang)
    const tc = numeralContext(inp.tgtText, inp.tgtWords, g.tgt, inp.tgtLang)
    if (ambiguousNumber(sc, inp.srcLang) || ambiguousNumber(tc, inp.tgtLang)) continue
    const sf = facts(sc, inp.srcLang), tf = facts(tc, inp.tgtLang)
    const { onlyA, onlyB } = factMismatch(sf, tf)
    if (!onlyA.length && !onlyB.length) continue
    const what = onlyA.map(describeFact).join(', ')
    const got = onlyB.map(describeFact).join(', ')
    out.push({ kind: 'number', src: g.src, tgt: g.tgt,
      message: `“${st}” is rendered as “${tt}”: ${what || '(none)'} in the source vs ${got || '(none)'} in the translation` })
  }
  return out
}

const norm = (s: string) => s.toLowerCase().replace(/['’]s\b/g, '').replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim()

/** Occurrences of `needle` in `hay` as [start, end) char ranges. */
function occurrences(hay: string, needle: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  if (!needle) return out
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push([i, i + needle.length])
  return out
}

export function entityIssues(inp: ClassifyInput): AlignmentIssue[] {
  const out: AlignmentIssue[] = []
  const seen = new Set<string>()
  const tgtNorm = ` ${norm(inp.tgtText)} `
  for (const e of inp.entities ?? []) {
    const preferred = e.preferred.trim()
    if (!e.text || !preferred || seen.has(e.text)) continue
    seen.add(e.text)
    const p = norm(preferred)
    if (!p) continue
    const mentions = occurrences(inp.srcText, e.text)
    if (!mentions.length) continue
    // As many renderings in the draft as mentions in the source: consistent, whatever the alignment says.
    const inDraft = occurrences(tgtNorm, ` ${p} `).length
    if (inDraft >= mentions.length) continue
    for (const [ms, me] of mentions) {
      const srcIdx = inp.srcWords.flatMap(([s, e2], i) => (s < me && e2 > ms ? [i] : []))
      const tgtIdx = [...new Set(inp.links.filter(([i]) => srcIdx.includes(i)).map(([, j]) => j))].sort((a, b) => a - b)
      if (tgtIdx.length) {
        const rendered = text(inp.tgtText, inp.tgtWords, tgtIdx)
        if (` ${norm(rendered)} `.includes(` ${p} `)) continue
        out.push({ kind: 'entity', src: srcIdx, tgt: tgtIdx,
          message: `${e.text} is rendered as “${rendered}”, but its preferred translation is “${preferred}”` })
      } else {
        out.push({ kind: 'entity', src: srcIdx, tgt: [],
          message: `${e.text} (preferred translation “${preferred}”) does not appear in the translation` })
      }
    }
  }
  return out
}

export function untranslatedIssues(inp: ClassifyInput): AlignmentIssue[] {
  if (inp.tgtLang === 'zh') return []
  const idx = inp.tgtWords.flatMap(([s, e], j) => (hasCjk(inp.tgtText.slice(s, e)) ? [j] : []))
  // one claim per run of words: each is judged on its own (a quoted term may be deliberate, a stray one is not)
  const runs: number[][] = []
  idx.forEach((k, n) => (n && k === idx[n - 1]! + 1 ? runs.at(-1)!.push(k) : runs.push([k])))
  return runs.map((tgt) => ({ kind: 'untranslated' as const, src: [], tgt,
    message: `Chinese left untranslated in the translation: “${text(inp.tgtText, inp.tgtWords, tgt)}”` }))
}

export { text as groupText }
