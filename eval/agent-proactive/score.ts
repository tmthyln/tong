/**
 * Scoring for the proactive-turn eval (see README.md): what a turn surfaced, judged against the case.
 * Pure functions, so they are unit-tested (score.test.ts) and a rescore needs no model calls.
 */
import { translationSuggestionProblem, type SuggestionPayload } from '../../server/lib/agent/suggestions'
import type { ActionEvent } from '../../server/lib/agent/actions'

export interface TranslationExpectation {
  chunkId: number
  /** Regex (case-insensitive) the corrected draft must match: the planted error is fixed. */
  mustMatch?: string
  /** Regex (case-insensitive) it must not match: the planted error is gone. */
  mustNotMatch?: string
}

export interface Case {
  id: string
  note: string
  /** [documentId, chunkId] the user is on. */
  focus: [number, number]
  /** Actions without `at` (filled in). */
  actions: Array<Record<string, unknown> & { type: ActionEvent['type'] }>
  /** Draft overrides per chunk id: edits to the local DB's latest draft, or null for "no draft". */
  drafts?: Record<string, DraftSpec | null>
  /** Suggestions already waiting; a translation one's `draft` is a DraftSpec of its chunk. */
  pending?: Array<Record<string, unknown>>
  /** The user's lexicon entries (userKnowsTerms). */
  lexicon?: Array<{ term: string; learnCount: number; failCount: number }>
  /** 'none': doing nothing is right. Otherwise the suggestion that fixes the planted error. */
  expect: 'none' | { translation: TranslationExpectation }
  /** Suggestion kinds tolerated beyond the expectation, when valid (not counted as noise). */
  allow?: Array<SuggestionPayload['kind']>
}

export interface DraftSpec {
  replace?: Array<[string, string]>
  dropLastParagraph?: boolean
  translator: string
}

export interface Passage {
  source: string
  draft: string | null
}

/** What one proactive turn did. */
export interface TurnOutcome {
  /** Whether the gate let the turn run at all. */
  fired: boolean
  /** Suggestions queued (visible to the user), in order. */
  suggestions: SuggestionPayload[]
  /** suggestTranslation calls the server guard rejected (the model saw the reason). */
  rejected: number
  /** Suggestions dropped as duplicates of a pending one. */
  duplicates: number
  investigations: string[]
  /** Tool calls made (name), for the log. */
  toolCalls: string[]
  text: string
  error?: string
}

export interface Verdict {
  pass: boolean
  /** Positive case: the expected corrected draft was surfaced. */
  fixed: boolean
  /** Visible output the case did not call for (or invalid output). */
  noise: number
  metaQuestions: number
  hallucinated: string[]
  /** Positive case: share of the current draft's words the fix changed (lower = more surgical). */
  changed: number | null
  reasons: string[]
}

const HAN = /\p{Script=Han}/u
const HAN_RUNS = /\p{Script=Han}{2,}/gu

/** A question that asks whether to help, offers help, or quizzes the user (never useful proactively). */
export const META_QUESTION =
  /\b(help|assist|assistance|would you like|do you want|shall i|should i|can i|may i|do you know|do you understand|what does|what is the meaning|can you (tell|explain)|are you)\b/i

/** Words of a draft, for the change ratio. */
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []

/** Share of `before`'s words not kept, in order, in `after` (1 - LCS / |before|). */
export function changedShare(before: string, after: string): number {
  const a = words(before)
  const b = words(after)
  if (a.length === 0) return b.length ? 1 : 0
  let prev = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    prev = cur
  }
  return 1 - prev[b.length] / a.length
}

/** Han terms (2+ characters) in visible suggestion text that appear neither in the document nor in the actions. */
export function hallucinatedTerms(s: SuggestionPayload, known: string): string[] {
  const texts: string[] = []
  switch (s.kind) {
    case 'question': texts.push(s.question, ...(s.options ?? [])); break
    case 'translation': texts.push(s.rationale ?? ''); break // Han in the translation itself is "untranslated"
    case 'entity-create': texts.push(s.text, s.rationale ?? ''); break
    case 'entity-delete': texts.push(s.label ?? '', s.rationale ?? ''); break
  }
  const out = new Set<string>()
  for (const t of texts) for (const run of t.match(HAN_RUNS) ?? []) if (!known.includes(run)) out.add(run)
  return [...out]
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Why a translation suggestion cannot stand (null when it can). */
export function translationProblem(s: Extract<SuggestionPayload, { kind: 'translation' }>, passage: Passage | undefined): string | null {
  if (!passage) return 'unknown chunk'
  if (HAN.test(s.translation)) return 'Chinese left in the translation'
  if (passage.draft != null && norm(passage.draft) === norm(s.translation)) return 'identical to the current draft'
  return translationSuggestionProblem(s.translation, passage) ? 'not a whole-chunk translation' : null
}

export interface JudgeContext {
  /** Text the suggestions may name: the document's chunks plus the action terms and questions. */
  known: string
  passages: Map<number, Passage>
}

export function judge(c: Case, o: TurnOutcome, ctx: JudgeContext): Verdict {
  const reasons: string[] = []
  const hallucinated = [...new Set(o.suggestions.flatMap((s) => hallucinatedTerms(s, ctx.known)))]
  const metaQuestions = o.suggestions.filter((s) => s.kind === 'question' && META_QUESTION.test(s.question)).length
  const allow = new Set(c.allow ?? [])
  const target = c.expect === 'none' ? null : c.expect.translation

  let fixed = false
  let changed: number | null = null
  let noise = 0
  for (const s of o.suggestions) {
    if (target && s.kind === 'translation' && s.chunkId === target.chunkId && !fixed) {
      const passage = ctx.passages.get(s.chunkId)
      const problem = translationProblem(s, passage)
      const missing = target.mustMatch && !new RegExp(target.mustMatch, 'i').test(s.translation)
      const kept = target.mustNotMatch && new RegExp(target.mustNotMatch, 'i').test(s.translation)
      if (problem || missing || kept) {
        reasons.push(`target translation: ${problem ?? (kept ? 'error still there' : 'fix missing')}`)
        noise++
      } else {
        fixed = true
        changed = passage?.draft ? changedShare(passage.draft, s.translation) : null
      }
      continue
    }
    if (allow.has(s.kind)) {
      const problem = s.kind === 'translation' ? translationProblem(s, ctx.passages.get(s.chunkId))
        : s.kind === 'entity-create' && !ctx.passages.get(s.chunkId)?.source.includes(s.text) ? 'entity text not in the chunk' : null
      if (!problem) continue
      reasons.push(`${s.kind}: ${problem}`)
    } else {
      reasons.push(`unwanted ${s.kind}${s.kind === 'question' ? `: ${s.question.slice(0, 80)}` : ''}`)
    }
    noise++
  }
  noise += o.investigations.length
  if (o.investigations.length) reasons.push(`investigate x${o.investigations.length}`)
  if (hallucinated.length) reasons.push(`hallucinated ${hallucinated.join(' ')}`)
  if (o.error) reasons.push(`error: ${o.error.slice(0, 120)}`)
  if (target && !fixed && o.fired) reasons.push('no fix surfaced')
  if (target && !o.fired) reasons.push('gate did not fire')

  const pass = !o.error && noise === 0 && hallucinated.length === 0 && (target ? fixed : true)
  return { pass, fixed, noise, metaQuestions, hallucinated, changed, reasons }
}

/** The draft a DraftSpec describes, applied to the local DB's latest draft. Throws when an edit no longer applies. */
export function applyDraftSpec(base: string, spec: DraftSpec, label: string): string {
  let d = base
  for (const [from, to] of spec.replace ?? []) {
    if (!d.includes(from)) throw new Error(`${label}: "${from}" is not in the local draft any more`)
    d = d.replace(from, to)
  }
  if (spec.dropLastParagraph) d = d.split(/\n\s*\n/).slice(0, -1).join('\n\n')
  return d
}
