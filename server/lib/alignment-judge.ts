/**
 * The decision model (GLiDE over Fastino's API when FASTINO_API_KEY is set, else clef on Workers AI) over a stored chunk
 * alignment: asks it about every claim the alignment makes that has no verdict yet, within a spend budget. Which claims,
 * the exact requests and what the answers mean are shared/alignment/judgement.ts.
 */
import { JUDGES, MISTRANSLATION_MIN_P, readout, simplifyAnswers, type ClefAnswers, type JudgeName } from '../../shared/alignment/clef'
import {
  askQuestions, checkVerdict, claimState, isCheck, isMispaired, issueAsk, pendingJudgements, withRaisedIssues, type Ask, type Claim,
} from '../../shared/alignment/judgement'
import { counterpartLookup, foundFrom, isLoosePair, pendingLookups, recoveredPairs } from '../../shared/alignment/counterparts'
import { FIRST_LOOK_MIN_PAIRS, firstLookRequests, firstLookVerdict } from '../../shared/alignment/first-look'
import { isJudged } from '../../shared/alignment/structural'
import type { AlignmentClassification, AlignmentGroup, ClassifyInput } from '../../shared/alignment/types'

/** Spend cap per document and day (USD): judging starts by itself, so repeated edits must not add up unnoticed. */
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

/** One request to the judge; answers as numbers and the input tokens billed. */
export async function askJudge(env: JudgeEnv, judge: JudgeName, state: string, questions: Record<string, unknown>): Promise<{ answers: ClefAnswers; tokens: number }> {
  let res: DecisionResponse
  if (judge === 'glide') {
    if (!env.FASTINO_API_KEY) throw new Error('FASTINO_API_KEY is not set')
    res = await askFastino(env.FASTINO_API_KEY, state, questions)
  } else {
    // clef is not in the generated AiModels map yet; it follows the System One decision API (state + typed questions).
    res = (await (env.AI as unknown as AiRun).run(JUDGES.clef.model, { model: 'clef', state, questions })) as DecisionResponse
  }
  if (!res?.answers) throw new Error(`${judge} returned no answers`)
  return { answers: simplifyAnswers(res.answers), tokens: res.usage?.input_tokens ?? res.usage?.prompt_tokens ?? Math.ceil(state.length / 2) + 400 }
}

/** Asks the judge about one claim (injected in tests). */
export type AskFn = (state: string, questions: Record<string, unknown>) => Promise<{ answers: ClefAnswers; tokens: number }>

export interface JudgeOutcome {
  classification: AlignmentClassification
  /** Claims judged now, and those left (over budget, or their request failed). */
  judged: number
  remaining: number
  /** Links called a mistranslation whose pair was wrong. */
  kickedBack: number
  /** Pairs linked by the second pass (all of the chunk's, not only this run's). */
  recovered: number
  usd: number
  truncated: boolean
  /** The first failed request, if any: what succeeded is in `classification`, so a retry asks only for the rest. */
  error?: string
}

/**
 * Judge every claim of a classification that has no verdict yet (shared/alignment/judgement.ts), then look for the
 * counterparts of the words left unlinked (shared/alignment/counterparts.ts), within a budget. With `firstLook`, linked
 * pairs are looked at together first and only the doubtful ones judged one by one (shared/alignment/first-look.ts).
 */
export async function judgeClassification(
  ask: AskFn, judge: JudgeName, inp: ClassifyInput, c: AlignmentClassification, budgetUsd: number, at = new Date(),
  firstLook = JUDGES[judge].firstLook,
): Promise<JudgeOutcome> {
  const { pricePerM, tokensPerGroup } = JUDGES[judge]
  let tokens = 0
  let error: string | undefined
  const usd = () => (tokens * pricePerM) / 1e6
  // stop before a request could take the run over the cap (each claim ~tokensPerGroup tokens, CONCURRENCY in flight)
  const margin = (CONCURRENCY * tokensPerGroup * pricePerM) / 1e6
  const overBudget = () => usd() + margin > budgetUsd

  /** One request per distinct question about the same words (a number check and its word group share theirs). */
  const asked = new Map<string, Promise<ClefAnswers>>()
  const request = async (state: string, questions: Record<string, unknown>) => {
    const r = await ask(state, questions)
    tokens += r.tokens
    return r.answers
  }
  const answer = (claim: Claim, q: Ask): Promise<ClefAnswers> => {
    const state = claimState(inp, claim, q)
    const key = `${q}\n${state}`
    let p = asked.get(key)
    if (!p) asked.set(key, p = request(state, askQuestions(q, inp.srcLang)))
    return p
  }
  const noul = (a: ClefAnswers, q: string) => {
    if (typeof a[q] !== 'number') throw new Error(`${judge} did not answer "${q}"`)
    return a[q] as number
  }
  const option = (a: ClefAnswers, q: string, o: string) => {
    const x = a[q]
    if (!x || typeof x === 'number' || typeof x[o] !== 'number') throw new Error(`${judge} did not answer "${q}"`)
    return x[o]!
  }
  const gap = async (claim: Claim) => round(noul(await answer(claim, 'gap'), 'info'))
  /** `loose`: both sides were unlinked, so their own gap verdicts are in already. */
  const link = async (claim: Claim, loose = false) => {
    const r = readout(await answer(claim, 'link'), judge)
    const v: Pick<AlignmentGroup, 'type' | 'pMispaired' | 'gapSrc' | 'gapTgt'> & { p: number; pShift: number } =
      { type: r.type, p: round(r.p), pShift: round(r.pShift) }
    if (r.type !== 'shifted' || v.pShift < MISTRANSLATION_MIN_P) return v
    v.pMispaired = round(option(await answer(claim, 'pair'), 'pair', 'mispaired'))
    // Kicked back: the words are unlinked after all, so ask whether either side's meaning is missing from the other.
    if (isMispaired(v) && !loose) [v.gapSrc, v.gapTgt] = await Promise.all([gap({ src: claim.src, tgt: [] }), gap({ src: [], tgt: claim.tgt })])
    return v
  }

  const groups = c.groups.map((g) => ({ ...g }))
  const checks = c.issues.filter(isCheck)
  const pending = pendingJudgements({ ...c, issues: checks })
  /** Runs what fits the budget; returns how many were done. A failure is noted and leaves its claim pending. */
  const attempt = async (jobs: ReadonlyArray<() => Promise<void>>) => {
    let done = 0
    await mapLimitUntil(jobs, CONCURRENCY, overBudget, async (run) => {
      try {
        await run()
        done++
      } catch (e) {
        error ??= e instanceof Error ? e.message : String(e)
      }
    })
    return done
  }

  // First look at the linked pairs, all in one request. A check's pair (a number, a name) is asked the full question anyway.
  const checked = new Set(pending.issues.map((k) => checks[k]!).filter((i) => issueAsk(i) === 'link').map((i) => `${i.src}|${i.tgt}`))
  const linked = firstLook
    ? pending.groups.filter((k) => { const g = groups[k]!; return !isJudged(g) && g.src.length && g.tgt.length && !checked.has(`${g.src}|${g.tgt}`) }) : []
  const cleared = new Set<number>()
  /** Not looked at yet (a failed request, or no budget): left pending, rather than asked one by one at several times the cost. */
  const held = new Set<number>()
  if (linked.length >= FIRST_LOOK_MIN_PAIRS) {
    let planned = 0
    await attempt(firstLookRequests(inp, groups, linked).flatMap((r) => {
      const about = Object.values(r.groups).flat()
      about.forEach((k) => held.add(k))
      planned += r.tokens
      if ((planned * pricePerM) / 1e6 + margin > budgetUsd) return []
      return [async () => {
        const answers = await request(r.state, r.questions)
        for (const [q, ks] of Object.entries(r.groups)) {
          const v = firstLookVerdict(answers[q])
          for (const k of ks) {
            held.delete(k)
            if (!v) continue
            cleared.add(k)
            groups[k] = { src: groups[k]!.src, tgt: groups[k]!.tgt, by: judge, type: v.type, p: round(v.p), pShift: round(v.pShift) }
          }
        }
      }]
    }))
  }

  let kickedBack = 0
  const work = [
    ...pending.issues.map((k) => async () => {
      const i = checks[k]!
      const q = issueAsk(i)
      checks[k] = checkVerdict(i, judge, q === 'link' ? { link: await link(i) }
        : q === 'gap' ? { gap: await gap(i) } : { untranslated: round(option(await answer(i, q), 'left', 'untranslated')) })
    }),
    ...pending.groups.filter((k) => !cleared.has(k) && !held.has(k)).map((k) => async () => {
      const g = groups[k]!
      if (g.src.length && g.tgt.length) {
        const v = await link(g)
        groups[k] = { src: g.src, tgt: g.tgt, by: judge, ...v }
        if (isMispaired(v)) kickedBack++
      } else groups[k] = { ...g, by: judge, p: await gap(g) }
    }),
  ]
  const claims = pending.issues.length + pending.groups.length
  const judged = cleared.size + await attempt(work)
  // Second pass, once every pair has its verdict: which words are loose depends on the pairs kicked back.
  const lookups = judged === claims ? pendingLookups(groups) : []
  const lookedUp = await attempt(lookups.map(({ group, side }) => async () => {
    const g = groups[group]!
    const lookup = counterpartLookup(inp, groups, g, side)
    const which = lookup ? (await request(lookup.state, lookup.questions)).which : {}
    if (!which || typeof which === 'number') throw new Error(`${judge} did not answer "which"`)
    let found = foundFrom(lookup, which)
    found.p = round(found.p)
    if (isLoosePair(found)) {
      const { type, pShift, pMispaired } = await link(side === 'src' ? { src: found.gap, tgt: found.words } : { src: found.words, tgt: found.gap }, true)
      found = { ...found, type, pShift, ...(pMispaired != null ? { pMispaired } : {}) }
    }
    g.found = { ...g.found, [side]: found }
  }))
  const remaining = claims - judged + lookups.length - lookedUp
  const day = at.toISOString().slice(0, 10)
  const before = c.judged?.spent?.day === day ? c.judged.spent.usd : 0
  return {
    judged, remaining, kickedBack, recovered: recoveredPairs(groups).length, usd: usd(), truncated: remaining > 0 && !error, ...(error ? { error } : {}),
    classification: judged || c.judged ? {
      ...c, groups, issues: withRaisedIssues(inp, groups, checks),
      judged: { model: JUDGES[judge].model, at: at.toISOString(), groups: groups.filter(isJudged).length, spent: { day, usd: before + usd() } },
    } : c,
  }
}

const CONCURRENCY = 8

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
