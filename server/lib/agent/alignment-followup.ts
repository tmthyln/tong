/**
 * Translation-agent follow-up of alignment issues (shared/alignment): which issues warrant one, and the structured
 * review the agent runs on them (TranslationAgent.followUpAlignmentIssues): the agent model judges each flag and, only
 * where the draft is really wrong, returns a minimally corrected draft, queued as a normal translation suggestion.
 * (A free-form investigation branch was tried first: on these goals the branch model ran without recording anything.)
 */
import { issueKey, type AlignmentClassification, type AlignmentIssue, type IssueKind } from '../../../shared/alignment/types'
import { extractJsonObject, stripJsonFences } from '../llm-utils'
import { confidentIssues } from '../../../shared/alignment/classify'

/** Issue kinds that are precise enough to act on. Omissions / additions are shown but not followed up: on the aligner's
 * own groups the omission rule has precision ~0.3 (the aligner leaves many translated words unlinked). */
export const FOLLOW_UP_KINDS: readonly IssueKind[] = ['number', 'entity', 'untranslated', 'mistranslation']

export function newIssues(c: AlignmentClassification | null, followedUp: readonly string[]): AlignmentIssue[] {
  if (!c) return []
  const done = new Set(followedUp)
  const seen = new Set<string>()
  return confidentIssues(c).filter((i) => {
    const k = issueKey(i)
    if (!FOLLOW_UP_KINDS.includes(i.kind) || done.has(k) || seen.has(k)) return false
    seen.add(k)
    return true
  })
}

export interface FollowUpInput {
  documentId: number
  chunkId: number
  sourceText: string
  draft: string
  issues: AlignmentIssue[]
  /** 'checks' = deterministic checks on alignment, 'clef' = the mistranslation judge. */
  source: 'checks' | 'clef'
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

const KIND_LABEL: Record<IssueKind, string> = {
  number: 'number/date mismatch',
  entity: 'name inconsistent with its preferred translation',
  untranslated: 'untranslated text',
  mistranslation: 'possible mistranslation (judged by a model)',
}

/** Prompt for the agent model: judge each flag and, if any is a real error, return a minimally corrected draft as JSON. */
export function alignmentFixPrompt(p: FollowUpInput): { system: string; prompt: string } {
  const lines = p.issues.map((i, k) => `${k + 1}. [${KIND_LABEL[i.kind]}] ${i.message}`)
  return {
    system: `You review Chinese-to-English translation drafts. An automatic alignment check (${p.source === 'clef' ? 'a meaning judge' : 'deterministic checks'}) has flagged possible problems; flags can be false alarms (e.g. a correct free rendering, or a source error). Decide for each flag whether the draft is really wrong. If at least one is, write a corrected version of the WHOLE draft that keeps its wording everywhere else and changes only what is wrong.
Reply with JSON only: {"real": [flag numbers that are real errors], "falseAlarms": [flag numbers that are not], "translation": "the corrected full draft, or null if nothing needs fixing", "rationale": "one or two sentences for the user: what you changed and why"}`,
    prompt: `Flags:
${lines.join('\n')}

Source (Chinese):
${clip(p.sourceText, 4000)}

Current English draft:
${clip(p.draft, 4000)}`,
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
