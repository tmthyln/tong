/** Deterministic classification of one alignment: groups + structural types + checks. Runs in the browser and the Worker. */
import { entityIssues, numberIssues, untranslatedIssues } from './checks'
import { buildGroups } from './groups'
import { carryVerdicts } from './judgement'
import { structuralType } from './structural'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, ClassifyInput } from './types'

export function words(text: string, spans: ClassifyInput['srcWords']): string[] {
  return spans.map(([s, e]) => text.slice(s, e))
}

/** Its issues are claims without a verdict: nothing to show until the judge confirms them (judgement.ts). */
export function classifyAlignment(inp: ClassifyInput): AlignmentClassification {
  const src = words(inp.srcText, inp.srcWords), tgt = words(inp.tgtText, inp.tgtWords)
  const raw = buildGroups(src.length, tgt.length, inp.links, src, tgt)
  const groups: AlignmentGroup[] = raw.map((g) => ({ ...g, type: structuralType(g, src, tgt, inp.srcLang, inp.tgtLang), by: 'rule' }))
  const issues: AlignmentIssue[] = [...numberIssues(inp, raw), ...entityIssues(inp), ...untranslatedIssues(inp)]
  return { version: 1, groups, issues }
}

/**
 * Re-run the deterministic part, keeping the judge's verdicts from an earlier classification — of the same alignment, or
 * of an earlier draft (`prevInp`), where they still apply to the sentences that did not change.
 */
export function reclassify(inp: ClassifyInput, prev: AlignmentClassification | null, prevInp: ClassifyInput = inp): AlignmentClassification {
  return carryVerdicts(classifyAlignment(inp), inp, prev, prevInp)
}
