/**
 * The second alignment pass: words the aligner left unlinked whose counterpart is in the other text after all
 * (天府之 | "of Abundance": both left loose, but each translates the other). For each gap (unlinked content words, and both
 * sides of a pair the judge kicked back) the decision model picks the counterpart from a short list, or says there is none:
 *
 *   loose   other unlinked words of the corresponding sentences  -> a recovered pair, itself judged like an aligned one
 *   joined  a linked neighbour's words (天府之 beside 国 ↔ "the Land") -> the gap is part of that group's expression
 *
 * One request per gap, whose state holds only the corresponding sentences, so an answer outlives edits to the others.
 * Pure: candidates, the request, and pairs from answers. The Worker asks (server/lib/alignment-judge.ts).
 */
import { groupText } from './checks'
import { GAP_MIN_P, MISPAIRED_MIN_P, counterpartQuestion, oneSidedState, sentenceRange, type ClefQuestion } from './clef'
import { isJudged } from './structural'
import { isPunct, isStop } from './lexicon'
import type { AlignmentGroup, ClassifyInput, Found } from './types'

export type Side = 'src' | 'tgt'
const across = (side: Side): Side => (side === 'src' ? 'tgt' : 'src')

/** The model's pick is taken from this probability (eval/alignment-gate, `recover`). */
export const FOUND_MIN_P = 0.6
/** Options per gap, nearest first: keeps the request short in long sentences. */
export const MAX_CANDIDATES = 12

export interface Candidate {
  words: number[]
  /** The linked neighbour (on the gap's side) these words translate; absent for loose words. */
  via?: number[]
}

/** The aligner paired the wrong words: no evidence about the translation, and no counterpart to show. */
export const isMispaired = (g: { pMispaired?: number }) => (g.pMispaired ?? 0) >= MISPAIRED_MIN_P
export const isGap = (g: AlignmentGroup) => g.type === 'omission' || g.type === 'addition'

/** The sides of a group whose words have no counterpart: a gap's own side, both sides of a kicked-back pair. */
export function gapSides(g: AlignmentGroup): Side[] {
  if (isMispaired(g)) return ['src', 'tgt']
  return isGap(g) ? [g.src.length ? 'src' : 'tgt'] : []
}

/** Gaps not looked up yet: those whose own verdict is in (what is loose is only known then). */
export function pendingLookups(groups: readonly AlignmentGroup[]): Array<{ group: number; side: Side }> {
  return groups.flatMap((g, k) => (isJudged(g) ? gapSides(g).filter((s) => !g.found?.[s]).map((side) => ({ group: k, side })) : []))
}

function sideOf(inp: ClassifyInput, side: Side) {
  return side === 'src' ? { text: inp.srcText, words: inp.srcWords, lang: inp.srcLang } : { text: inp.tgtText, words: inp.tgtWords, lang: inp.tgtLang }
}

/** Without grammar words at either end (“quietly closed the” -> “quietly closed”), unless there is nothing else. */
function trimmed(inp: ClassifyInput, side: Side, idx: readonly number[]): number[] {
  const { text, words, lang } = sideOf(inp, side)
  const stop = (k: number) => isStop(text.slice(...words[k]!), lang)
  let from = 0, to = idx.length
  while (from < to && stop(idx[from]!)) from++
  while (to > from && stop(idx[to - 1]!)) to--
  return from < to ? idx.slice(from, to) : [...idx]
}

interface Lookup {
  gap: number[]
  candidates: Candidate[]
  state: string
  questions: Record<string, ClefQuestion>
}

/** What to ask about one side of a group, or null when nothing on the other side could be its counterpart. */
export function counterpartLookup(inp: ClassifyInput, groups: readonly AlignmentGroup[], g: AlignmentGroup, side: Side): Lookup | null {
  const other = across(side)
  const own = sideOf(inp, side), opp = sideOf(inp, other)
  const gap = trimmed(inp, side, g[side])
  const [s0, s1] = sentenceRange(own.text, own.words, gap)
  const inSentence = (k: number) => own.words[k]![0] >= s0 && own.words[k]![1] <= s1

  // where the sentence's linked words lead: its corresponding sentences
  const linked = groups.filter((x) => x.src.length && x.tgt.length && x.type !== 'function' && !isMispaired(x))
  const led = linked.filter((x) => x[side].some(inSentence)).flatMap((x) => x[other]).sort((a, b) => a - b)
  const [o0, o1] = sentenceRange(opp.text, opp.words, led)
  const corresponds = (k: number) => opp.words[k]![0] >= o0 && opp.words[k]![1] <= o1

  const joined: Candidate[] = []
  for (const step of [-1, 1]) {
    let k = step < 0 ? gap[0]! - 1 : gap.at(-1)! + 1
    let n: AlignmentGroup | undefined
    while (own.words[k] && inSentence(k) && !(n = linked.find((x) => x[side].includes(k)))) k += step
    if (n && !joined.some((c) => c.words === n![other])) joined.push({ words: n[other], via: n[side] })
  }
  const anchors = joined.flatMap((c) => c.words)
  const distance = (idx: readonly number[]) => (anchors.length ? Math.min(...anchors.map((a) => Math.abs(a - idx[0]!))) : idx[0]!)
  const loose = groups
    .filter((x) => x !== g && x[other].length && (!x[side].length || isMispaired(x)) && x[other].every(corresponds)
      && !x[other].every((k) => isPunct(opp.text.slice(...opp.words[k]!))))
    .map((x): Candidate => ({ words: trimmed(inp, other, x[other]) }))
    .sort((a, b) => distance(a.words) - distance(b.words))
    .slice(0, MAX_CANDIDATES - joined.length)
    .sort((a, b) => a.words[0]! - b.words[0]!)
  const candidates = [...loose, ...joined]
  if (!candidates.length) return null

  const line = (s: string) => s.replace(/\s+/g, ' ')
  const options = candidates.map(({ words, via }) => {
    const from = Math.max(0, words[0]! - 2), to = Math.min(opp.words.length - 1, words.at(-1)! + 2)
    return {
      words: line(groupText(opp.text, opp.words, words)), context: line(opp.text.slice(opp.words[from]![0], opp.words[to]![1])),
      ...(via ? { via: line(groupText(own.text, own.words, via)) } : {}),
    }
  })
  const claim = side === 'src' ? { src: gap, tgt: [] } : { src: [], tgt: gap }
  return {
    gap, candidates, questions: counterpartQuestion(options),
    state: oneSidedState(inp.srcText, inp.tgtText, inp.srcWords, inp.tgtWords, claim, inp.srcLang, inp.tgtLang, [o0, o1]),
  }
}

/** The model's answer (option -> probability) as the gap's stored result; `lookup` null = nothing to choose from. */
export function foundFrom(lookup: Lookup | null, which: Record<string, number> = {}): Found {
  if (!lookup) return { gap: [], words: [], p: 0 }
  const p = lookup.candidates.map((_, k) => which[`w${k + 1}`] ?? 0)
  const best = p.indexOf(Math.max(...p))
  const c = lookup.candidates[best]!
  return { gap: lookup.gap, words: c.words, p: p[best]!, ...(c.via ? { joined: true } : {}) }
}

/** Two loose spans the model paired: judged themselves, since they may be a mistranslation or not a pair at all. */
export const isLoosePair = (f: Found) => f.words.length > 0 && !f.joined && f.p >= FOUND_MIN_P

export interface RecoveredPair {
  src: number[]
  tgt: number[]
  p: number
  found: Found
  by: AlignmentGroup['by']
}

/**
 * The links the second pass adds. Not when the judge of the pair called it wrong, nor to a linked neighbour when the
 * gap's meaning was judged missing from the other text: an omission stays one, whatever it stands beside.
 */
export function recoveredPairs(groups: readonly AlignmentGroup[]): RecoveredPair[] {
  const out = new Map<string, RecoveredPair>()
  for (const g of groups) {
    for (const side of gapSides(g)) {
      const f = g.found?.[side]
      if (!f?.words.length || f.p < FOUND_MIN_P || isMispaired(f)) continue
      const missing = isGap(g) ? g.p : side === 'src' ? g.gapSrc : g.gapTgt
      if (f.joined && (missing ?? 1) >= GAP_MIN_P) continue
      const pair = side === 'src' ? { src: f.gap, tgt: f.words } : { src: f.words, tgt: f.gap }
      const key = `${pair.src}|${pair.tgt}`
      if (!out.has(key) || out.get(key)!.p < f.p) out.set(key, { ...pair, p: f.p, found: f, by: g.by })
    }
  }
  return [...out.values()]
}

/**
 * Give `next`'s gaps the results of `prev`'s whose request would be word for word the same (`next` groups may carry stale
 * ones from the old word order: only what is matched here is kept).
 */
export function carryFound(inp: ClassifyInput, next: readonly AlignmentGroup[], prevInp: ClassifyInput, prev: readonly AlignmentGroup[]): AlignmentGroup[] {
  const key = (l: Lookup | null) => l && `${l.state}\n${JSON.stringify(l.questions)}`
  const old = new Map<string, { found: Found; candidates: Candidate[] }>()
  for (const g of prev) {
    for (const side of gapSides(g)) {
      const found = g.found?.[side], l = found ? counterpartLookup(prevInp, prev, g, side) : null
      if (found && l) old.set(`${side}\n${key(l)}`, { found, candidates: l.candidates })
    }
  }
  return next.map((g) => {
    const { found: _, ...rest } = g
    const kept: AlignmentGroup['found'] = {}
    for (const side of gapSides(g)) {
      const l = counterpartLookup(inp, next, g, side)
      if (!l) kept[side] = foundFrom(null) // nothing to ask
      const was = l && old.get(`${side}\n${key(l)}`)
      // the same request lists the same candidates in the same order: only their word positions moved
      const at = was ? was.candidates.findIndex((c) => String(c.words) === String(was.found.words)) : -1
      if (l && was && at >= 0) kept[side] = { ...was.found, gap: l.gap, words: l.candidates[at]!.words }
    }
    return Object.keys(kept).length ? { ...rest, found: kept } : rest
  })
}
