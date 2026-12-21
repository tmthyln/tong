/**
 * The gate between alignment and people: every claim an alignment makes about a draft goes to the decision model, and
 * only what it confirms is shown or handed to the translation agent (`validatedIssues`).
 *
 *   aligned content group      is it a mistranslation?  yes -> is the pair itself right?  no -> kicked back to alignment:
 *                              no issue, the link is not drawn, and both sides are asked about as unlinked words
 *   unlinked words             is their meaning really missing from the other text?       -> omission / addition
 *   number / entity check      the same questions, on the check's words
 *   Chinese left in the draft  left untranslated, or quoted on purpose?
 *
 * Pure: what is still to ask (`pendingJudgements`), the exact request for each claim (`claimState`), and issues from
 * answers. The Worker asks (server/lib/alignment-judge.ts).
 */
import { groupText } from './checks'
import {
  GAP_MIN_P, GAP_QUESTION, MISPAIRED_MIN_P, MISTRANSLATION_MIN_P, PAIR_QUESTION, UNTRANSLATED_MIN_P, UNTRANSLATED_QUESTION,
  clefQuestions, clefState, oneSidedState, type ClefQuestion,
} from './clef'
import { isContentGroup, isJudged } from './structural'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, ClassifyInput, IssueKind, Link } from './types'

/** Words a claim is about; one side may be empty. */
export interface Claim {
  src: readonly number[]
  tgt: readonly number[]
}

export type Ask = 'link' | 'pair' | 'gap' | 'untranslated'

export function askQuestions(ask: Ask, srcLang: string): Record<string, ClefQuestion> {
  if (ask === 'link') return clefQuestions(srcLang)
  return ask === 'pair' ? PAIR_QUESTION : ask === 'gap' ? GAP_QUESTION : UNTRANSLATED_QUESTION
}

export function claimState(inp: ClassifyInput, g: Claim, ask: Ask): string {
  const state = ask === 'link' || ask === 'pair' ? clefState : oneSidedState
  return state(inp.srcText, inp.tgtText, inp.srcWords, inp.tgtWords, g, inp.srcLang, inp.tgtLang)
}

/** Claims of the deterministic checks (the other kinds are raised from the judge's verdicts on groups). */
const CHECK_KINDS: readonly IssueKind[] = ['number', 'entity', 'untranslated']
export const isCheck = (i: AlignmentIssue) => CHECK_KINDS.includes(i.kind)

/** What to ask first about a check's claim. */
export const issueAsk = (i: AlignmentIssue): Ask =>
  i.kind === 'untranslated' ? 'untranslated' : i.src.length && i.tgt.length ? 'link' : 'gap'

const isGap = (g: AlignmentGroup) => g.type === 'omission' || g.type === 'addition'

const calledShifted = (g: { type: string; pShift?: number }) => g.type === 'shifted' && (g.pShift ?? 1) >= MISTRANSLATION_MIN_P

/** The aligner paired the wrong words: no evidence about the translation, and no counterpart to show. */
export const isMispaired = (g: { pMispaired?: number }) => (g.pMispaired ?? 0) >= MISPAIRED_MIN_P

/** A judged pair that is a translation error: called a mistranslation, and the pair itself confirmed. */
export const isMistranslation = (g: { type: string; pShift?: number; pMispaired?: number }) =>
  calledShifted(g) && g.pMispaired != null && !isMispaired(g)

/**
 * Claims with no verdict yet: indices into `groups` and `issues`. Includes groups called a mistranslation before the
 * pairing question existed.
 */
export function pendingJudgements(c: AlignmentClassification): { groups: number[]; issues: number[] } {
  return {
    groups: c.groups.flatMap((g, k) => {
      const claim = isJudged(g) ? calledShifted(g) && g.pMispaired == null : isGap(g) || isContentGroup(g, g.type)
      return claim ? [k] : []
    }),
    issues: c.issues.flatMap((i, k) => (isCheck(i) && !i.verdict ? [k] : [])),
  }
}

export function pendingCount(c: AlignmentClassification): number {
  const p = pendingJudgements(c)
  return p.groups.length + p.issues.length
}

/** The issues to show and act on: those the judge confirmed. */
export function validatedIssues(c: AlignmentClassification): AlignmentIssue[] {
  return c.issues.filter((i) => i.verdict?.real)
}

/** The alignment's links without the ones the judge kicked back. */
export function trustedLinks(c: AlignmentClassification, links: readonly Link[]): Link[] {
  const bad = new Set(c.groups.filter(isMispaired).flatMap((g) => g.src))
  return bad.size ? links.filter(([i]) => !bad.has(i)) : [...links]
}

const overlaps = (a: readonly number[], b: readonly number[]) => a.some((x) => b.includes(x))

/** `checks` plus the issues the groups' verdicts raise, except where a confirmed check already says it more precisely. */
export function withRaisedIssues(inp: ClassifyInput, groups: readonly AlignmentGroup[], checks: readonly AlignmentIssue[]): AlignmentIssue[] {
  const confirmed = checks.filter((i) => i.verdict?.real)
  const out = [...checks]
  const src = (idx: readonly number[]) => groupText(inp.srcText, inp.srcWords, idx)
  const tgt = (idx: readonly number[]) => groupText(inp.tgtText, inp.tgtWords, idx)
  const gap = (g: AlignmentGroup, kind: 'omission' | 'addition', p: number) => {
    if (g.by === 'rule' || p < GAP_MIN_P) return
    const words = kind === 'omission' ? g.src : g.tgt
    if (confirmed.some((i) => overlaps(kind === 'omission' ? i.src : i.tgt, words))) return
    out.push({ kind, src: kind === 'omission' ? words : [], tgt: kind === 'addition' ? words : [], verdict: { real: true, p, by: g.by },
      message: kind === 'omission' ? `“${src(words)}” is missing from the translation` : `“${tgt(words)}” is not in the source` })
  }
  for (const g of groups) {
    if (g.by === 'rule') continue
    if (isGap(g)) gap(g, g.type as 'omission' | 'addition', g.p ?? 0)
    else if (isMispaired(g)) {
      gap(g, 'omission', g.gapSrc ?? 0)
      gap(g, 'addition', g.gapTgt ?? 0)
    } else if (isMistranslation(g) && !confirmed.some((i) => overlaps(i.src, g.src) && overlaps(i.tgt, g.tgt))) {
      out.push({ kind: 'mistranslation', src: g.src, tgt: g.tgt, verdict: { real: true, p: g.pShift ?? 1, by: g.by },
        message: `“${src(g.src)}” is mistranslated as “${tgt(g.tgt)}”` })
    }
  }
  return out
}

/** Verdict on a check's claim from the answers (`link` = the pair questions' outcome). */
export function checkVerdict(i: AlignmentIssue, by: 'clef' | 'glide', a: {
  link?: { type: string; pShift: number; pMispaired?: number }; gap?: number; untranslated?: number
}): AlignmentIssue {
  if (a.untranslated != null) return { ...i, verdict: { real: a.untranslated >= UNTRANSLATED_MIN_P, p: a.untranslated, by } }
  if (a.gap != null) return { ...i, verdict: { real: a.gap >= GAP_MIN_P, p: a.gap, by } }
  const l = a.link!
  return { ...i, verdict: { real: isMistranslation(l), p: l.pShift, by, ...(isMispaired(l) ? { mispaired: true } : {}) } }
}

/** What a group's verdict depends on: the exact request (its sentences), plus both whole texts once kicked back. */
function groupKey(inp: ClassifyInput, g: AlignmentGroup): string {
  const key = claimState(inp, g, isGap(g) || !g.src.length || !g.tgt.length ? 'gap' : 'link')
  return isMispaired(g) ? `${key}\n${inp.srcText}\n${inp.tgtText}` : key
}
const issueStateKey = (inp: ClassifyInput, i: AlignmentIssue) => `${i.kind}\n${claimState(inp, i, issueAsk(i))}`

/**
 * Keep an earlier judgement's verdicts for every claim whose request would be word for word the same: an edit re-judges
 * only the sentences it touched, and the same alignment classified again keeps everything.
 */
export function carryVerdicts(
  next: AlignmentClassification, inp: ClassifyInput, prev: AlignmentClassification | null, prevInp: ClassifyInput,
): AlignmentClassification {
  if (!prev?.judged) return next
  const groups = new Map(prev.groups.filter(isJudged).map((g) => [groupKey(prevInp, g), g]))
  const verdicts = new Map(prev.issues.flatMap((i) => (isCheck(i) && i.verdict ? [[issueStateKey(prevInp, i), i.verdict] as const] : [])))
  const whole = `\n${inp.srcText}\n${inp.tgtText}`
  const kept = next.groups.map((g) => {
    if (g.type === 'function' && g.by === 'rule') return g // never judged
    const key = groupKey(inp, g)
    const old = groups.get(key) ?? groups.get(key + whole)
    return old ? { ...old, src: g.src, tgt: g.tgt } : g
  })
  const checks = next.issues.map((i) => {
    const verdict = verdicts.get(issueStateKey(inp, i))
    return verdict ? { ...i, verdict } : i
  })
  return { ...next, groups: kept, issues: withRaisedIssues(inp, kept, checks), judged: { ...prev.judged, groups: kept.filter(isJudged).length } }
}
