/**
 * Structural group types without a model: the research repo's rule baseline (`xla.linkclf.rule_predict`) with its LaBSE
 * branch removed (no sentence encoder here). It decides function / omission / addition / equivalent reliably
 * (benchmark F1 0.69–0.83 for the rule; shape + stop-list carry most of the signal); paraphrase / partial / shifted
 * need the clef judge.
 *
 *   unaligned: all stop-words -> function, else omission (source side) / addition (target side)
 *   aligned:   all stop-words on both sides -> function; otherwise equivalent
 */
import { isStop } from './lexicon'
import type { RawGroup } from './groups'
import type { AlignmentGroup, GroupType } from './types'

export function structuralType(g: RawGroup, src: readonly string[], tgt: readonly string[], srcLang: string, tgtLang: string): GroupType {
  const sAll = g.src.length > 0 && g.src.every((i) => isStop(src[i]!, srcLang))
  const tAll = g.tgt.length > 0 && g.tgt.every((j) => isStop(tgt[j]!, tgtLang))
  if (g.src.length === 0) return tAll ? 'function' : 'addition'
  if (g.tgt.length === 0) return sAll ? 'function' : 'omission'
  if (sAll && tAll) return 'function'
  return 'equivalent'
}

/** Aligned groups worth a semantic judgement (the mistranslation judge): both sides present and not grammar-only. */
export function isContentGroup(g: RawGroup, type: GroupType): boolean {
  return g.src.length > 0 && g.tgt.length > 0 && type !== 'function'
}

/** Typed by a mistranslation judge (any of them) rather than the structural rules. */
export function isJudged(g: { by: AlignmentGroup['by'] }): boolean {
  return g.by !== 'rule'
}
