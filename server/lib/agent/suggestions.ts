// The suggestion model — the single source of truth the UI renders (side panel
// + inline cards both read from it). User-facing tools append suggestions; the
// user resolves them via the agent's resolveSuggestion RPC. Pure types +
// reducers so the logic is unit-testable.

export type SuggestionKind = 'translation' | 'entity-create' | 'entity-delete' | 'question'
export type SuggestionSurface = 'inline' | 'panel'
export type SuggestionStatus = 'pending' | 'accepted' | 'dismissed'

export type SuggestionPayload =
  | { kind: 'translation'; documentId: number; chunkId: number; translation: string; rationale?: string }
  | { kind: 'entity-create'; documentId: number; chunkId: number; text: string; entityType: string; rationale?: string }
  | { kind: 'entity-delete'; documentId: number; entityId: number; label?: string; rationale?: string }
  | { kind: 'question'; question: string; options?: string[] }

export interface Suggestion {
  id: string
  kind: SuggestionKind
  surface: SuggestionSurface
  status: SuggestionStatus
  documentId: number | null
  chunkId: number | null
  entityId: number | null
  payload: SuggestionPayload
  /** Which investigation branch proposed this (null = the root agent). */
  originBranchId: string | null
  createdAt: string
  /** The conversation about it in the editor's margin (user replies, the agent's answers). */
  messages?: Array<{ author: string; text: string; at: string }>
}

/**
 * Default surface for each kind — the main HCI tuning knob. Important,
 * spatially-anchored suggestions go inline; open-ended questions go to the panel.
 */
export const DEFAULT_SURFACE: Record<SuggestionKind, SuggestionSurface> = {
  translation: 'inline',
  'entity-create': 'inline',
  'entity-delete': 'inline',
  question: 'panel',
}

export interface MakeSuggestionArgs {
  id: string
  createdAt: string
  payload: SuggestionPayload
  surface?: SuggestionSurface
  originBranchId?: string | null
}

/** Build a Suggestion, deriving kind/surface/anchors from the payload. */
export function makeSuggestion(args: MakeSuggestionArgs): Suggestion {
  const { id, createdAt, payload } = args
  const kind = payload.kind
  return {
    id,
    kind,
    surface: args.surface ?? DEFAULT_SURFACE[kind],
    status: 'pending',
    documentId: 'documentId' in payload ? payload.documentId : null,
    chunkId: 'chunkId' in payload ? payload.chunkId : null,
    entityId: payload.kind === 'entity-delete' ? payload.entityId : null,
    payload,
    originBranchId: args.originBranchId ?? null,
    createdAt,
  }
}

export function addSuggestion(list: Suggestion[], s: Suggestion): Suggestion[] {
  return [...list, s]
}

/** What makes two suggestions the same proposal (questions: the same wording, ignoring case and punctuation). */
function suggestionKey(p: SuggestionPayload): string {
  switch (p.kind) {
    case 'translation': return `t|${p.chunkId}|${p.translation.trim()}`
    case 'entity-create': return `c|${p.chunkId}|${p.text}|${p.entityType}`
    case 'entity-delete': return `d|${p.entityId}`
    case 'question': return `q|${p.question.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`
  }
}

/** A pending suggestion that already proposes `payload` (the model tends to re-ask the same thing). */
export function findPendingDuplicate(list: Suggestion[], payload: SuggestionPayload): Suggestion | null {
  const key = suggestionKey(payload)
  return list.find((s) => s.status === 'pending' && suggestionKey(s.payload) === key) ?? null
}

/** Pending translation suggestions for `chunkId` dismissed (superseded by a newer one about to be added). */
export function supersedeTranslations(list: Suggestion[], chunkId: number): Suggestion[] {
  return list.map((s) => (s.status === 'pending' && s.payload.kind === 'translation' && s.payload.chunkId === chunkId
    ? { ...s, status: 'dismissed' as const } : s))
}

/** Resolved suggestions kept in synced state (newest); older ones are dropped so state does not grow without bound. */
export const RESOLVED_KEPT = 50

export function pruneResolved(list: Suggestion[], keep = RESOLVED_KEPT): Suggestion[] {
  const resolved = list.filter((s) => s.status !== 'pending')
  if (resolved.length <= keep) return list
  const drop = new Set(resolved.slice(0, resolved.length - keep).map((s) => s.id))
  return list.filter((s) => !drop.has(s.id))
}

/**
 * Whether a proposed translation can stand in for a chunk's whole draft (accepting it replaces the draft). Returns the
 * reason to give the model when it cannot — typically a phrase from a lookup proposed as the chunk's translation.
 * Compared with the current draft when there is one (Chinese→English length ratios vary too much to judge from the
 * source), else with the source; short chunks (headings) are not judged.
 */
export function translationSuggestionProblem(
  proposed: string,
  chunk: { source: string; draft: string | null } | null,
): string | null {
  if (!chunk) return 'No such chunk in that document: check documentId and chunkId.'
  const text = proposed.trim()
  if (!text) return 'The translation is empty.'
  const draft = chunk.draft?.trim() ?? ''
  const han = (chunk.source.match(/\p{Script=Han}/gu) ?? []).length
  const tooShort = draft.length >= 40 ? text.length < draft.length * 0.5 : han >= 20 && text.length < han * 0.8
  if (!tooShort) return null
  return [
    'Rejected: suggestTranslation replaces the WHOLE chunk\'s draft, and this is far shorter than the chunk.',
    'Propose a complete translation of the entire chunk (keep what is right in the current draft), or do not suggest one.',
    `Chunk source:\n${chunk.source}`,
    draft ? `Current draft:\n${draft}` : '',
  ].filter(Boolean).join('\n\n')
}

export function setSuggestionStatus(
  list: Suggestion[],
  id: string,
  status: SuggestionStatus,
): Suggestion[] {
  return list.map((s) => (s.id === id ? { ...s, status } : s))
}

export function findSuggestion(list: Suggestion[], id: string): Suggestion | null {
  return list.find((s) => s.id === id) ?? null
}

export function pendingSuggestions(list: Suggestion[]): Suggestion[] {
  return list.filter((s) => s.status === 'pending')
}
