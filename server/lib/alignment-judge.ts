/**
 * The mistranslation judge (shared/alignment/clef.ts) over a stored chunk alignment: which groups to judge, the calls
 * (GLiDE over Fastino's API when FASTINO_API_KEY is set, else clef on Workers AI) with a spend budget, and merging the
 * verdicts into the classification (judged groups override the structural rule's type; judged `shifted` groups become
 * `mistranslation` issues, which the agent then follows up).
 */
import {
  JUDGES, MISTRANSLATION_MIN_P, clefQuestions, clefState, readout, simplifyAnswers, type JudgeName,
} from '../../shared/alignment/clef'
import { groupText } from '../../shared/alignment/checks'
import { isContentGroup, isJudged } from '../../shared/alignment/structural'
import type { AlignmentClassification, AlignmentGroup, AlignmentIssue, Span } from '../../shared/alignment/types'
import { SRC_LANG, TGT_LANG } from './alignment-store'

/** Indices (into classification.groups) of aligned content groups not yet judged. */
export function judgeTargets(c: AlignmentClassification): number[] {
  return c.groups.flatMap((g, k) => (g.by === 'rule' && isContentGroup(g, g.type) ? [k] : []))
}

/** Spend cap per document judgement run (USD). */
export const JUDGE_CAP_USD = 1

/**
 * The Worker's judge settings. FASTINO_API_KEY is an optional secret (`wrangler secret put` / .dev.vars), so it is typed
 * here rather than in the generated Env (cf-typegen adds it as a required string once it is in .dev.vars).
 */
export interface JudgeEnv {
  AI: Ai
  FASTINO_API_KEY?: string
}

/** The judge this Worker runs: GLiDE when its Fastino key is configured, else clef (no key needed: the AI binding). */
export function judgeFor(env: JudgeEnv): JudgeName {
  return env.FASTINO_API_KEY ? 'glide' : 'clef'
}

export const estimateUsd = (groups: number, judge: JudgeName) => (groups * JUDGES[judge].tokensPerGroup * JUDGES[judge].pricePerM) / 1e6

export interface Verdict {
  k: number // group index
  type: AlignmentGroup['type']
  p: number
  pShift: number
}

/** Merge verdicts into a classification: judged types, mistranslation issues, `judged` stamp. */
export function applyVerdicts(
  c: AlignmentClassification, verdicts: readonly Verdict[],
  srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[], at: string, judge: JudgeName,
): AlignmentClassification {
  const groups = c.groups.map((g) => ({ ...g }))
  const issues: AlignmentIssue[] = c.issues.filter((i) => i.kind !== 'mistranslation' || !verdicts.some((v) => sameGroup(groups[v.k]!, i)))
  for (const v of verdicts) {
    const g = groups[v.k]!
    Object.assign(g, { type: v.type, by: judge, p: round(v.p), pShift: round(v.pShift) })
    // a deterministic issue (number / entity / untranslated) on the same words already says it, more precisely
    const covered = c.issues.some((i) => i.kind !== 'mistranslation' && overlaps(i.src, g.src) && overlaps(i.tgt, g.tgt))
    if (v.type === 'shifted' && v.pShift >= MISTRANSLATION_MIN_P && !covered) {
      issues.push({ kind: 'mistranslation', src: g.src, tgt: g.tgt,
        message: `“${groupText(srcText, srcWords, g.src)}” may be mistranslated as “${groupText(tgtText, tgtWords, g.tgt)}” (judge ${Math.round(v.pShift * 100)}%)` })
    }
  }
  const judgedCount = groups.filter(isJudged).length
  return { ...c, groups, issues, judged: { model: JUDGES[judge].model, at, groups: judgedCount } }
}

const overlaps = (a: readonly number[], b: readonly number[]) => a.some((x) => b.includes(x))
const sameGroup = (g: AlignmentGroup, i: AlignmentIssue) => g.src.join(',') === i.src.join(',') && g.tgt.join(',') === i.tgt.join(',')
const round = (x: number) => Math.round(x * 1000) / 1000

type AiRun = { run(model: string, input: unknown): Promise<unknown> }
interface DecisionResponse {
  answers?: Record<string, unknown>
  usage?: { input_tokens?: number; prompt_tokens?: number }
}

export const FASTINO_URL = 'https://api.fastino.ai/v1/systemone'
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

/**
 * One SystemOne request to Fastino (same state / questions API as clef; the response is not wrapped). `store: false`:
 * Fastino keeps neither the inputs nor the answers. Retries rate limits, timeouts and 5xx (honouring Retry-After).
 */
export async function askFastino(
  apiKey: string, state: string, questions: Record<string, unknown>, fetchFn: typeof fetch = fetch, attempts = 4,
): Promise<DecisionResponse> {
  let last = ''
  for (let a = 0; a < attempts; a++) {
    const res = await fetchFn(FASTINO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-fastino-wait-for-model': 'true' },
      body: JSON.stringify({ model: JUDGES.glide.model, state, questions, store: false }),
    })
    if (res.ok) return (await res.json()) as DecisionResponse
    last = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`
    if (!RETRY_STATUS.has(res.status) || a === attempts - 1) break
    const after = Number(res.headers.get('retry-after'))
    await new Promise((r) => setTimeout(r, (after > 0 ? after : 2 ** a) * 1000))
  }
  throw new Error(`fastino ${last}`)
}

/** One judge request for one aligned group; returns the calibrated verdict and the input tokens billed. */
export async function judgeGroup(
  env: JudgeEnv, judge: JudgeName,
  srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[], g: AlignmentGroup,
): Promise<{ type: AlignmentGroup['type']; p: number; pShift: number; tokens: number }> {
  const state = clefState(srcText, tgtText, srcWords, tgtWords, g, SRC_LANG, TGT_LANG)
  const questions = clefQuestions(SRC_LANG)
  let res: DecisionResponse
  if (judge === 'glide') {
    if (!env.FASTINO_API_KEY) throw new Error('FASTINO_API_KEY is not set')
    res = await askFastino(env.FASTINO_API_KEY, state, questions as unknown as Record<string, unknown>)
  } else {
    // clef is not in the generated AiModels map yet; it follows the System One decision API (state + typed questions).
    res = (await (env.AI as unknown as AiRun).run(JUDGES.clef.model, { model: 'clef', state, questions })) as DecisionResponse
  }
  if (!res?.answers) throw new Error(`${judge} returned no answers`)
  const r = readout(simplifyAnswers(res.answers), judge)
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
