/**
 * Translation-agent follow-up of alignment issues (shared/alignment). The decision model has already confirmed each issue
 * (`validatedIssues`), so the agent's job is to retranslate: it returns a minimally corrected draft, queued as a normal
 * translation suggestion (TranslationAgent.followUpAlignmentIssues). It may still decline a flag it finds plainly wrong.
 * (A free-form investigation branch was tried first: on these goals the branch model ran without recording anything.)
 */
import { issueKey, type AlignmentClassification, type AlignmentIssue, type IssueKind } from '../../../shared/alignment/types'
import { validatedIssues } from '../../../shared/alignment/judgement'
import { extractJsonObject, stripJsonFences } from '../llm-utils'

/** Confirmed issues not handed to the agent yet, once each. */
export function newIssues(c: AlignmentClassification | null, followedUp: readonly string[]): AlignmentIssue[] {
  if (!c) return []
  const seen = new Set(followedUp)
  return validatedIssues(c).filter((i) => {
    const k = issueKey(i)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

export interface FollowUpInput {
  documentId: number
  chunkId: number
  sourceText: string
  draft: string
  /** New since the last hand-over. */
  issues: AlignmentIssue[]
  /** Handed over before and still in the draft. */
  earlier?: AlignmentIssue[]
}

/**
 * What one suggestion must fix. A new suggestion replaces the passage's pending one, so while that is unreviewed the
 * issues it was for are fixed again with the new ones; once the user has reviewed it (and kept their text), they are not.
 */
export function issuesToFix(p: FollowUpInput, suggestionPending: boolean): AlignmentIssue[] {
  return suggestionPending ? [...(p.earlier ?? []), ...p.issues] : p.issues
}

/** `suggested`: a fix is queued; `declined`: the agent found nothing to change; `failed`: no usable answer (try again). */
export interface FollowUpResult {
  outcome: 'suggested' | 'declined' | 'failed'
  suggestionId?: string
  reason?: string
}

/**
 * Room for a whole corrected passage in the reply. Workers AI's default output limit is 256 tokens: without this the JSON
 * was cut off, could not be parsed, and the follow-up on any passage of normal length ended in "no fix".
 */
export const ALIGNMENT_FIX_MAX_TOKENS = 3000

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

const KIND_LABEL: Record<IssueKind, string> = {
  number: 'number/date mismatch',
  entity: 'name mistranslated or missing',
  untranslated: 'untranslated text',
  mistranslation: 'mistranslation',
  omission: 'omission',
  addition: 'addition',
}

/** Prompt for the agent model: fix the confirmed errors with minimal changes, as JSON. */
export function alignmentFixPrompt(p: FollowUpInput): { system: string; prompt: string } {
  const lines = p.issues.map((i, k) => `${k + 1}. [${KIND_LABEL[i.kind]}] ${i.message}`)
  return {
    system: `You correct Chinese-to-English translation drafts. A checking model compared the draft with its source and confirmed the errors listed below. Fix every one of them: write a corrected version of the WHOLE draft that changes only the words needed to fix them and keeps its wording, punctuation and paragraph breaks everywhere else. Restore what an omission left out; remove what an addition put in. Only if an error is plainly not one (the draft already says it correctly), leave its words alone and list its number under "falseAlarms".
Reply with JSON only: {"real": [numbers you fixed], "falseAlarms": [numbers you left], "translation": "the corrected full draft, or null if nothing needed fixing", "rationale": "one or two sentences for the user: what you changed and why"}`,
    prompt: `Confirmed errors:
${lines.join('\n')}

Source (Chinese):
${clip(p.sourceText, 4000)}

Current English draft:
${p.draft}`,
  }
}

export interface AlignmentFix {
  real: number[]
  falseAlarms: number[]
  translation: string | null
  rationale: string
}

/** Parse the model's reply (JSON, possibly fenced or wrapped in prose); null when unusable. */
export function parseAlignmentFix(reply: string, draft: string): AlignmentFix | null {
  let o: Record<string, unknown>
  try {
    o = JSON.parse(extractJsonObject(stripJsonFences(reply))) as Record<string, unknown>
  } catch {
    return null
  }
  const nums = (x: unknown) => (Array.isArray(x) ? x.filter((n): n is number => Number.isInteger(n)) : [])
  const t = typeof o.translation === 'string' ? o.translation.trim() : ''
  return {
    real: nums(o.real),
    falseAlarms: nums(o.falseAlarms),
    // no-op "corrections" are not worth a suggestion
    translation: t && t !== draft.trim() ? t : null,
    rationale: typeof o.rationale === 'string' ? o.rationale : '',
  }
}
