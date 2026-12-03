/**
 * The clef mistranslation judge (shared/alignment/clef.ts) over a stored chunk alignment: which groups to judge, the
 * Workers AI calls with a spend budget, and merging the verdicts into the classification (judged groups override the
 * structural rule's type; judged `shifted` groups become `mistranslation` issues, which the agent then follows up).
 */
import {
  CLEF_MODEL, CLEF_PRICE_PER_M, CLEF_TOKENS_PER_GROUP, MISTRANSLATION_MIN_P, clefQuestions, clefState, readout, simplifyAnswers,
} from '../../shared/alignment/clef'
import { groupText } from '../../shared/alignment/checks'
import { isContentGroup } from '../../shared/alignment/structural'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, Span } from '../../shared/alignment/types'
import { SRC_LANG, TGT_LANG } from './alignment-store'

/** Indices (into classification.groups) of aligned content groups not yet judged. */
export function judgeTargets(c: AlignmentClassification): number[] {
  return c.groups.flatMap((g, k) => (g.by === 'rule' && isContentGroup(g, g.type) ? [k] : []))
}

/** Spend cap per document judgement run (USD). */
export const JUDGE_CAP_USD = 1

export const estimateUsd = (groups: number) => (groups * CLEF_TOKENS_PER_GROUP * CLEF_PRICE_PER_M) / 1e6

export interface Verdict {
  k: number // group index
  type: AlignmentGroup['type']
  p: number
  pShift: number
}

/** Merge verdicts into a classification: judged types, mistranslation issues, `judged` stamp. */
export function applyVerdicts(
  c: AlignmentClassification, verdicts: readonly Verdict[],
  srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[], at: string,
): AlignmentClassification {
  const groups = c.groups.map((g) => ({ ...g }))
  const issues: AlignmentIssue[] = c.issues.filter((i) => i.kind !== 'mistranslation' || !verdicts.some((v) => sameGroup(groups[v.k]!, i)))
  for (const v of verdicts) {
    const g = groups[v.k]!
    Object.assign(g, { type: v.type, by: 'clef', p: round(v.p), pShift: round(v.pShift) })
    // a deterministic issue (number / entity / untranslated) on the same words already says it, more precisely
    const covered = c.issues.some((i) => i.kind !== 'mistranslation' && overlaps(i.src, g.src) && overlaps(i.tgt, g.tgt))
    if (v.type === 'shifted' && v.pShift >= MISTRANSLATION_MIN_P && !covered) {
      issues.push({ kind: 'mistranslation', src: g.src, tgt: g.tgt,
        message: `“${groupText(srcText, srcWords, g.src)}” may be mistranslated as “${groupText(tgtText, tgtWords, g.tgt)}” (judge ${Math.round(v.pShift * 100)}%)` })
    }
  }
  const judgedCount = groups.filter((g) => g.by === 'clef').length
  return { ...c, groups, issues, judged: { model: CLEF_MODEL, at, groups: judgedCount } }
}

const overlaps = (a: readonly number[], b: readonly number[]) => a.some((x) => b.includes(x))
const sameGroup = (g: AlignmentGroup, i: AlignmentIssue) => g.src.join(',') === i.src.join(',') && g.tgt.join(',') === i.tgt.join(',')
const round = (x: number) => Math.round(x * 1000) / 1000

type AiRun = { run(model: string, input: unknown): Promise<unknown> }

/** One clef request for one aligned group; returns the calibrated verdict and the input tokens billed. */
export async function judgeGroup(
  ai: Ai, srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[], g: AlignmentGroup,
): Promise<{ type: AlignmentGroup['type']; p: number; pShift: number; tokens: number }> {
  const state = clefState(srcText, tgtText, srcWords, tgtWords, g, SRC_LANG, TGT_LANG)
  // clef is not in the generated AiModels map yet; it follows the System One decision API (state + typed questions).
  const res = (await (ai as unknown as AiRun).run(CLEF_MODEL, { model: 'clef', state, questions: clefQuestions(SRC_LANG) })) as {
    answers?: Record<string, unknown>
    usage?: { input_tokens?: number; prompt_tokens?: number }
  }
  if (!res?.answers) throw new Error('clef returned no answers')
  const r = readout(simplifyAnswers(res.answers))
  const tokens = res.usage?.input_tokens ?? res.usage?.prompt_tokens ?? Math.ceil(state.length / 2) + 400
  return { type: r.type, p: r.p, pShift: r.pShift, tokens }
}

/** Run `fn` over items with at most `n` in flight, stopping new work once `stop()` is true. */
export async function mapLimitUntil<T, R>(items: readonly T[], n: number, stop: () => boolean, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop()) {
      const x = items[next++]!
      out.push(await fn(x))
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}
