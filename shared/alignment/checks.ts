/**
 * Deterministic, high-precision checks on an alignment (no model):
 *   number        an aligned group whose numbers / months / weekdays differ between the sides (1989 -> 1998, 周三 -> Tuesday)
 *   entity        a known entity (with a preferred translation) rendered otherwise, or missing from the draft
 *   untranslated  Chinese characters left in the translation
 */
import { hasCjk } from './lexicon'
import { describeFact, factMismatch, facts } from './numbers'
import type { RawGroup } from './groups'
import type { AlignmentIssue, ClassifyInput, Span } from './types'

const text = (s: string, words: readonly Span[], idx: readonly number[]) => {
  // the group's words with their original separators inside contiguous runs, runs joined by " … "
  const runs: number[][] = []
  idx.forEach((k, n) => (n && k === idx[n - 1]! + 1 ? runs.at(-1)!.push(k) : runs.push([k])))
  return runs.map((r) => s.slice(words[r[0]!]![0], words[r.at(-1)!]![1])).join(' … ')
}

export function numberIssues(inp: ClassifyInput, groups: readonly RawGroup[]): AlignmentIssue[] {
  const out: AlignmentIssue[] = []
  for (const g of groups) {
    if (!g.src.length || !g.tgt.length) continue
    const st = text(inp.srcText, inp.srcWords, g.src), tt = text(inp.tgtText, inp.tgtWords, g.tgt)
    const { onlyA, onlyB } = factMismatch(facts(st, inp.srcLang), facts(tt, inp.tgtLang))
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
  if (!idx.length) return []
  return [{ kind: 'untranslated', src: [], tgt: idx,
    message: `Chinese left untranslated in the translation: “${text(inp.tgtText, inp.tgtWords, idx)}”` }]
}

export { text as groupText }
