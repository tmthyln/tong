// The user's action stream: the events the agent observes (temporal
// non-linearity). Pure types + reducers so the logic is unit-testable; the
// agent owns the action_log SQLite table and applies these.

export type ActionEvent =
  | { type: 'document_opened'; documentId: number; at: string }
  | { type: 'chunk_seen'; documentId: number; chunkId: number; at: string }
  | { type: 'translation_saved'; documentId: number; chunkId: number; draftNumber: number; at: string }
  | { type: 'entity_created'; documentId: number; chunkId: number; text: string; entityType: string; at: string }
  | { type: 'entity_deleted'; documentId: number; entityId: number; at: string }
  | { type: 'lookup'; term: string; documentId: number | null; chunkId: number | null; at: string }
  | { type: 'term_failed'; term: string; at: string }
  | { type: 'explain_requested'; term: string; documentId: number; chunkId: number; at: string }
  | { type: 'disambiguate_requested'; term: string; documentId: number; chunkId: number; at: string }
  /** Logged by the server when the judge confirmed alignment issues, which the agent then fixes ('checks' / 'clef': older logs). */
  | { type: 'alignment_issues_found'; documentId: number; chunkId: number; issues: string[]; source: 'judge' | 'checks' | 'clef'; at: string }
  /** Logged by the agent when the user answers (or dismisses) one of its questions. */
  | { type: 'question_answered'; question: string; answer: string | null; at: string }
  /** Logged by the agent when the user reviews its proposed revision in the editor (hunk by hunk). */
  | { type: 'suggestion_reviewed'; documentId: number; chunkId: number; accepted: number; rejected: number; at: string }

export type ActionType = ActionEvent['type']

export interface AgentFocus {
  documentId: number | null
  chunkId: number | null
  updatedAt: string | null
}

export const INITIAL_FOCUS: AgentFocus = { documentId: null, chunkId: null, updatedAt: null }

/** Fold a single action into the current focus (which document/chunk the user is on). */
export function reduceFocus(current: AgentFocus, event: ActionEvent): AgentFocus {
  switch (event.type) {
    case 'document_opened':
      return { documentId: event.documentId, chunkId: null, updatedAt: event.at }
    case 'chunk_seen':
    case 'translation_saved':
    case 'entity_created':
      return { documentId: event.documentId, chunkId: event.chunkId, updatedAt: event.at }
    case 'entity_deleted':
      return { documentId: event.documentId, chunkId: current.chunkId, updatedAt: event.at }
    case 'lookup':
    case 'explain_requested':
    case 'disambiguate_requested':
      return {
        documentId: event.documentId ?? current.documentId,
        chunkId: event.chunkId ?? current.chunkId,
        updatedAt: event.at,
      }
    case 'term_failed':
    case 'question_answered':
    case 'suggestion_reviewed':
    case 'alignment_issues_found': // server-side: says nothing about where the user is
      return { ...current, updatedAt: event.at }
  }
}

/** Fold a batch of actions in order. */
export function reduceFocusBatch(current: AgentFocus, events: ActionEvent[]): AgentFocus {
  return events.reduce(reduceFocus, current)
}

/** One-line, LLM-friendly description of an action (used in turn summaries + logging). */
export function describeAction(event: ActionEvent): string {
  switch (event.type) {
    case 'document_opened':
      return `opened document ${event.documentId}`
    case 'chunk_seen':
      return `viewed chunk ${event.chunkId}`
    case 'translation_saved':
      return `saved a translation for chunk ${event.chunkId} (draft ${event.draftNumber})`
    case 'entity_created':
      return `created a ${event.entityType} entity "${event.text}" in chunk ${event.chunkId}`
    case 'entity_deleted':
      return `deleted entity ${event.entityId}`
    case 'lookup':
      return `looked up "${event.term}"`
    case 'term_failed':
      return `marked "${event.term}" as not known`
    case 'explain_requested':
      return `asked to explain "${event.term}"`
    case 'disambiguate_requested':
      return `asked to disambiguate "${event.term}"`
    case 'alignment_issues_found':
      return `alignment ${event.source === 'checks' ? 'checks' : 'judge'} flagged ${event.issues.length} issue(s) in chunk ${event.chunkId}: ${event.issues.join('; ')}`
    case 'suggestion_reviewed':
      return event.accepted === 0
        ? `rejected your proposed revision of chunk ${event.chunkId}`
        : event.rejected === 0
          ? `accepted your proposed revision of chunk ${event.chunkId}`
          : `accepted ${event.accepted} and rejected ${event.rejected} of your proposed changes to chunk ${event.chunkId}`
    case 'question_answered':
      return event.answer == null ? `dismissed your question "${event.question}"` : `answered your question "${event.question}": ${event.answer}`
  }
}
