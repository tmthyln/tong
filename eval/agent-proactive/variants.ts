/**
 * What the eval compares besides the model: the prompt a proactive turn gets, and the gate that decides whether a
 * turn runs at all. `context` is production's buildProactivePrompt; `baseline` is the prompt as it was before this
 * eval (commit 731fd7b), kept here verbatim so the comparison can be re-run.
 */
import type { ActionEvent, AgentFocus } from '../../server/lib/agent/actions'
import { buildProactivePrompt, shouldConsider, type PassageContext } from '../../server/lib/agent/proactivity'

export type PromptVariant = 'baseline' | 'context'
export type GateVariant = 'any' | 'strong'

export function promptFor(variant: PromptVariant, focus: AgentFocus, summary: string, pending: string[], passages: PassageContext[]): string {
  return variant === 'baseline' ? baselinePrompt(focus, summary, pending) : buildProactivePrompt(focus, summary, pending, passages)
}

/** Whether the turn runs: 'any' = production's shouldConsider; 'strong' = the candidate stricter gate. */
export function gateFires(variant: GateVariant, actions: ActionEvent[]): boolean {
  return variant === 'any' ? shouldConsider(actions) : strongSignal(actions)
}

const READING = new Set<ActionEvent['type']>(['lookup', 'term_failed', 'explain_requested', 'disambiguate_requested'])

/**
 * Candidate gate: edits always count (a saved draft, an entity created or deleted, an answered question); reading
 * actions only when one term got two different ones (looked up and marked not known, or looked up and explained).
 */
export function strongSignal(actions: ActionEvent[]): boolean {
  if (actions.some((a) => a.type === 'translation_saved' || a.type === 'entity_created' || a.type === 'entity_deleted'
    || a.type === 'alignment_issues_found' || (a.type === 'question_answered' && a.answer != null))) return true
  const perTerm = new Map<string, Set<string>>()
  for (const a of actions) {
    if (!READING.has(a.type) || !('term' in a)) continue
    const kinds = perTerm.get(a.term) ?? new Set<string>()
    kinds.add(a.type)
    perTerm.set(a.term, kinds)
  }
  return [...perTerm.values()].some((k) => k.size >= 2)
}

function baselinePrompt(focus: AgentFocus, summary: string, pending: string[] = []): string {
  const focusLine =
    focus.documentId != null
      ? `The user is on document ${focus.documentId}${focus.chunkId != null ? `, chunk ${focus.chunkId}` : ''}.`
      : 'The user has no document focused.'

  return `You are proactively assisting a single user reading Chinese (Mandarin).

${focusLine}

Recent actions:
${summary}

Decide whether to help. You may:
- call a user-facing tool (suggestTranslation, askUser, suggestCreateEntity, suggestDeleteEntity) to surface a suggestion the user can accept or dismiss;
- call investigate(goal) to spin off a deeper investigation branch for a complex, multi-part task;
- or do nothing if there is nothing genuinely useful to add.

Be sparing — only surface high-value help, and use the lookup tools to verify before suggesting.
Never ask whether the user wants or needs help, and never quiz them: a lookup is not a request for help. Doing nothing is usually right.
${pending.length ? `\nAlready waiting for the user (do not repeat or rephrase these):\n${pending.map((p) => `- ${p}`).join('\n')}` : ''}`
}
