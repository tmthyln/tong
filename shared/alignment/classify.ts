/** Deterministic classification of one alignment: groups + structural types + checks. Runs in the browser and the Worker. */
import { entityIssues, numberIssues, untranslatedIssues } from './checks'
import { buildGroups } from './groups'
import { structuralType } from './structural'
import { MISTRANSLATION_MIN_P } from './clef'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, ClassifyInput } from './types'

export function words(text: string, spans: ClassifyInput['srcWords']): string[] {
  return spans.map(([s, e]) => text.slice(s, e))
}

export function classifyAlignment(inp: ClassifyInput): AlignmentClassification {
  const src = words(inp.srcText, inp.srcWords), tgt = words(inp.tgtText, inp.tgtWords)
  const raw = buildGroups(src.length, tgt.length, inp.links, src, tgt)
  const groups: AlignmentGroup[] = raw.map((g) => ({ ...g, type: structuralType(g, src, tgt, inp.srcLang, inp.tgtLang), by: 'rule' }))
  const issues: AlignmentIssue[] = [...numberIssues(inp, raw), ...entityIssues(inp), ...untranslatedIssues(inp)]
  return { version: 1, groups, issues }
}

/** Issues to show and act on: judged mistranslations below MISTRANSLATION_MIN_P are dropped (also in classifications
 * stored before the threshold existed). */
export function confidentIssues(c: AlignmentClassification): AlignmentIssue[] {
  return c.issues.filter((i) => i.kind !== 'mistranslation' || confident(c, i))
}

function confident(c: AlignmentClassification, i: AlignmentIssue): boolean {
  const g = c.groups.find((x) => x.src.join(',') === i.src.join(',') && x.tgt.join(',') === i.tgt.join(','))
  return (g?.pShift ?? 1) >= MISTRANSLATION_MIN_P
}

/**
 * Re-run the deterministic part on top of an earlier classification of the same alignment, keeping the clef judge's
 * types and mistranslation issues (they only change when the judge runs again).
 */
export function reclassify(inp: ClassifyInput, prev: AlignmentClassification | null): AlignmentClassification {
  const next = classifyAlignment(inp)
  if (!prev?.judged) return next
  const judged = new Map(prev.groups.filter((g) => g.by === 'clef').map((g) => [`${g.src.join(',')}>${g.tgt.join(',')}`, g]))
  return {
    ...next,
    groups: next.groups.map((g) => judged.get(`${g.src.join(',')}>${g.tgt.join(',')}`) ?? g),
    // judged mistranslations, re-filtered by the current confidence threshold (older runs raised them at any p)
    issues: [...next.issues, ...prev.issues.filter((i) => i.kind === 'mistranslation' && confident(prev, i))],
    judged: prev.judged,
  }
}
