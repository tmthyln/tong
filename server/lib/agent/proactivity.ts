// Proactivity policy (temporal non-linearity): when, on its own cadence, the
// agent should consider helping, and what it is shown when it does. Pure
// functions (plus one D1 read) so the policy is unit-testable and the offline
// eval (eval/agent-proactive) runs the same prompt; the agent debounces via
// this.schedule and runs the turn.

import { describeAction, type ActionEvent, type AgentFocus } from './actions'
import type { Suggestion } from './suggestions'

/** How long after the last action to wait before considering a proactive turn. */
export const PROACTIVE_DEBOUNCE_SECONDS = 20

/** Tool-loop steps a proactive turn may take. */
export const PROACTIVE_MAX_STEPS = 6

/**
 * Whether a proactive turn is worth running. Passive viewing (chunk_seen,
 * document_opened) alone does not trigger the model — only intent-bearing
 * actions do, so we don't burn LLM calls on scrolling.
 */
export function shouldConsider(newActions: ActionEvent[]): boolean {
  return newActions.some(
    (a) =>
      a.type === 'translation_saved' ||
      a.type === 'entity_created' ||
      a.type === 'entity_deleted' ||
      a.type === 'lookup' ||
      a.type === 'term_failed' ||
      a.type === 'explain_requested' ||
      a.type === 'disambiguate_requested' ||
      (a.type === 'question_answered' && a.answer != null),
  )
}

export function summarizeRecentActions(actions: ActionEvent[]): string {
  if (actions.length === 0) return '(no recent actions)'
  return actions.map((a) => `- ${describeAction(a)}`).join('\n')
}

/** A pending suggestion in a line, for the proactive prompt's "already waiting" list. */
export function describePending(s: Pick<Suggestion, 'payload'>): string {
  const p = s.payload
  switch (p.kind) {
    case 'question': return `question: ${p.question}`
    case 'translation': return `new translation for chunk ${p.chunkId}`
    case 'entity-create': return `create ${p.entityType} entity "${p.text}" in chunk ${p.chunkId}`
    case 'entity-delete': return `delete entity ${p.label ?? p.entityId}`
  }
}

/** The proactive turn's user message (the situation is in the system prompt). */
export const PROACTIVE_USER_PROMPT = 'Consider whether to help right now.'

/** Pending suggestions at which proactive turns pause: the user has not caught up with what is waiting. */
export const MAX_PENDING_FOR_PROACTIVE = 5

/** A passage a proactive turn is about: its source text and the draft a translation suggestion would replace. */
export interface PassageContext {
  documentId: number
  chunkId: number
  source: string
  /** The latest draft, or null when the chunk has none. */
  draft: string | null
  /** Who wrote that draft: a user id, or an 'ai:*' / 'mt:*' prefix. */
  translator: string | null
}

/** A chunk's source and latest main-stream draft (other streams, e.g. practice ones, are not the agent's), or null when the chunk is not in that document. */
export async function loadPassage(db: D1Database, documentId: number, chunkId: number): Promise<PassageContext | null> {
  const row = await db.prepare(
    `SELECT c.content AS source, t.content AS draft, t.translator AS translator
     FROM text_chunk c
     LEFT JOIN translation_chunk t ON t.id = (
       SELECT id FROM translation_chunk WHERE text_chunk_id = c.id AND stream_id IS NULL ORDER BY draft_number DESC LIMIT 1)
     WHERE c.id = ? AND c.source_document_id = ?`,
  ).bind(chunkId, documentId).first<{ source: string; draft: string | null; translator: string | null }>()
  return row ? { documentId, chunkId, source: row.source, draft: row.draft, translator: row.translator } : null
}

/** Passages a proactive turn shows: the chunks the actions name, most recent first, then the focused chunk. */
export function passagesFor(actions: ActionEvent[], focus: AgentFocus, max = 2): Array<{ documentId: number; chunkId: number }> {
  const out: Array<{ documentId: number; chunkId: number }> = []
  const add = (documentId: number | null, chunkId: number | null) => {
    if (documentId == null || chunkId == null || out.length >= max) return
    if (!out.some((p) => p.chunkId === chunkId)) out.push({ documentId, chunkId })
  }
  for (const a of [...actions].reverse()) {
    if (a.type === 'chunk_seen' || a.type === 'document_opened') continue
    if ('chunkId' in a) add('documentId' in a ? a.documentId : focus.documentId, a.chunkId)
  }
  add(focus.documentId, focus.chunkId)
  return out
}

function draftLabel(p: PassageContext): string {
  if (p.draft == null) return 'Current draft: (none yet)'
  const by = p.translator?.startsWith('ai:') ? 'an AI draft' : p.translator?.startsWith('mt:') ? 'a machine translation' : 'written by the user'
  return `Current draft (${by}):\n${p.draft}`
}

export function renderPassages(passages: PassageContext[]): string {
  return passages.map((p) => `[document ${p.documentId}, chunk ${p.chunkId}]\nSource:\n${p.source}\n\n${draftLabel(p)}`).join('\n\n---\n\n')
}

export function buildProactivePrompt(
  focus: AgentFocus,
  summary: string,
  pending: string[] = [],
  passages: PassageContext[] = [],
): string {
  const focusLine =
    focus.documentId != null
      ? `The user is on document ${focus.documentId}${focus.chunkId != null ? `, chunk ${focus.chunkId}` : ''}.`
      : 'The user has no document focused.'

  return `You are proactively assisting a single user reading and translating Chinese (Mandarin).

${focusLine}

Recent actions:
${summary}
${passages.length ? `\nThe passages these actions are about:\n\n${renderPassages(passages)}\n` : ''}
Decide whether to help. You may:
- call a user-facing tool (suggestTranslation, askUser, suggestCreateEntity, suggestDeleteEntity) to surface a suggestion the user can accept or dismiss;
- call investigate(goal) to spin off a deeper investigation branch for a complex, multi-part task;
- or do nothing if there is nothing genuinely useful to add.

Useful help is concrete and rare. The main case: a current draft above has a real error — a mistranslated word, a wrong number or name, a negation flipped, a sentence left out, Chinese left untranslated — especially in a draft the user just saved, or at a term they looked up or marked as not known. Then call suggestTranslation with the complete corrected draft of that chunk: copy the current draft and change only what is wrong.
A lookup or "not known" alone means the user is reading: if the draft already renders the term acceptably, do nothing. Do not rewrite a draft for style.
Only mention words that appear in the passages or the actions; never invent terms.
Never ask whether the user wants or needs help, and never quiz them. Doing nothing is usually right.
${pending.length ? `\nAlready waiting for the user (do not repeat or rephrase these):\n${pending.map((p) => `- ${p}`).join('\n')}` : ''}`
}
