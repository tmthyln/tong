/** Knowledge wiki API client (server/routes/wiki.ts). */
import type {
  ContextPassage,
  GenerationMode,
  InfoboxRow,
  PageCandidate,
  PageStaleness,
  RevisionSummary,
  TalkKind,
  TalkPost,
  TalkStatus,
  TalkThread,
  WikiConfig,
  WikiPage,
  WikiReview,
  WikiRevision,
} from '../../shared/wiki/types'

export interface ScopeSummary {
  id: number
  name: string
  documents: number
  pages: number
}

export interface PageListItem extends WikiPage {
  preferredTranslation: string | null
  openTalk: number
  orphaned: boolean
  staleSections?: number
}

export interface CandidateItem extends PageCandidate {
  pageId: number | null
}

export interface ScopeReview extends WikiReview {
  pageTitle: string | null
}

export interface ScopeOverview {
  scope: { id: number; name: string }
  config: WikiConfig
  pages: PageListItem[]
  candidates: CandidateItem[]
  reviews: ScopeReview[]
  sweep: { status: string } | null
  stats: { entities: number; relations: number; documents: number }
}

export interface LinkTarget {
  pageId: number | null
  label: string
  type: string
  preferredTranslation: string | null
}

export interface PageResponse {
  page: WikiPage
  scope: { id: number; name: string } | null
  entity: { id: number; label: string; type: string; preferredTranslation: string | null; aliases: Array<{ text: string; count: number }> } | null
  revision: WikiRevision | null
  infobox: InfoboxRow[]
  links: Record<string, LinkTarget>
  revisions: RevisionSummary[]
  talk: TalkThread[]
  staleness?: PageStaleness | null
  reviews: WikiReview[]
}

export type LivePassage = Omit<ContextPassage, 'id' | 'reason'>

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init?.body ? { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } } : init)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `HTTP ${res.status}`)
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T)
}

export function useWiki() {
  return {
    listScopes: () => call<{ scopes: ScopeSummary[] }>('/api/wiki/scopes').then((r) => r.scopes),
    scope: (id: number) => call<ScopeOverview>(`/api/wiki/scope/${id}`),
    saveConfig: (id: number, config: Partial<WikiConfig>) =>
      call<{ config: WikiConfig }>(`/api/wiki/scope/${id}/config`, { method: 'PUT', body: JSON.stringify(config) }).then((r) => r.config),
    createPages: (id: number, entityIds: number[], generate = true) =>
      call<{ pageIds: number[] }>(`/api/wiki/scope/${id}/pages`, { method: 'POST', body: JSON.stringify({ entityIds, generate }) }),
    passages: (scopeId: number, chunkIds: number[], entityIds: number[]) =>
      call<{ passages: LivePassage[] }>(`/api/wiki/scope/${scopeId}/passages`, { method: 'POST', body: JSON.stringify({ chunkIds, entityIds }) }).then(
        (r) => r.passages,
      ),
    page: (id: number, revisionId?: number | null) => call<PageResponse>(`/api/wiki/page/${id}${revisionId ? `?revision=${revisionId}` : ''}`),
    updatePage: (id: number, patch: { steering?: string | null }) => call<{ page: WikiPage }>(`/api/wiki/page/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
    deletePage: (id: number) => call<void>(`/api/wiki/page/${id}`, { method: 'DELETE' }),
    generate: (id: number, body: { mode: GenerationMode; instructions?: string; sections?: number[]; threadIds?: number[] }) =>
      call<{ workflowId: string }>(`/api/wiki/page/${id}/generate`, { method: 'POST', body: JSON.stringify(body) }),
    // talk pages
    talk: (id: number) => call<{ talk: TalkThread[] }>(`/api/wiki/page/${id}/talk`).then((r) => r.talk),
    startThread: (id: number, body: { kind: TalkKind; body: string; topic?: string; quote?: string | null; sectionOrdinal?: number | null; revisionId?: number | null }) =>
      call<{ thread: TalkThread }>(`/api/wiki/page/${id}/talk`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.thread),
    reply: (threadId: number, body: string) => call<{ post: TalkPost }>(`/api/wiki/talk/${threadId}/posts`, { method: 'POST', body: JSON.stringify({ body }) }).then((r) => r.post),
    askEditor: (threadId: number) => call<{ workflowId: string }>(`/api/wiki/talk/${threadId}/editor`, { method: 'POST' }),
    askCritic: (pageId: number, draft: boolean) => call<{ workflowId: string }>(`/api/wiki/page/${pageId}/critic`, { method: 'POST', body: JSON.stringify({ draft }) }),
    acceptProposal: (postId: number) => call<{ thread: TalkThread }>(`/api/wiki/talk/post/${postId}/accept`, { method: 'POST' }).then((r) => r.thread),
    setThreadStatus: (threadId: number, status: Extract<TalkStatus, 'open' | 'resolved' | 'declined'>, note?: string) =>
      call<{ thread: TalkThread }>(`/api/wiki/talk/${threadId}`, { method: 'PATCH', body: JSON.stringify({ status, note }) }).then((r) => r.thread),
    incorporate: (pageId: number, threadIds?: number[]) =>
      call<{ revisionId: number | null; incorporated?: number[]; talk: TalkThread[] }>(`/api/wiki/page/${pageId}/incorporate`, { method: 'POST', body: JSON.stringify({ threadIds }) }),
    reviewNow: (scopeId: number) =>
      call<{ status: string; reviewIds: number[]; changes?: { added: number; removed: number; changed: number } }>(`/api/wiki/scope/${scopeId}/review`, { method: 'POST' }),
    applyReview: (id: number) => call<{ workflowId: string }>(`/api/wiki/review/${id}/apply`, { method: 'POST' }),
    dismissReview: (id: number) => call<{ ok: true }>(`/api/wiki/review/${id}/dismiss`, { method: 'POST' }),
  }
}

/** What a red link hands to its stub page through history state (the page itself exists only in the browser). */
// A type alias, not an interface: history state must be assignable to vue-router's HistoryStateValue.
export type StubState = {
  entityId: number
  label: string
  type: string
  preferredTranslation: string | null
  from: { pageId: number; title: string } | null
}
export function stubState(t: LinkTarget & { entityId: number }, from: StubState['from'] = null): StubState {
  return { entityId: t.entityId, label: t.label, type: t.type, preferredTranslation: t.preferredTranslation, from }
}

/** Display name for an entity: preferred translation with the Chinese label, else the label. */
export function displayName(label: string, preferred: string | null | undefined): string {
  return preferred ? `${preferred} (${label})` : label
}

export const TYPE_COLORS: Record<string, string> = {
  PERSON: 'deep-purple',
  ORGANIZATION: 'indigo',
  GPE: 'teal',
  LOCATION: 'green',
  EVENT: 'orange',
  OBJECT: 'brown',
  ABILITY: 'pink',
  STATE: 'blue-grey',
  'TIME.ABSOLUTE': 'grey',
  'TIME.INTERVAL': 'grey',
}

export const REVIEW_STATUS_COLOR: Record<string, string> = {
  pending: 'grey',
  assessed: 'grey',
  queued: 'warning',
  applying: 'primary',
  applied: 'success',
  dismissed: 'grey',
  failed: 'error',
}
export const DECISION_COLOR: Record<string, string> = { none: 'grey', revise: 'info', rewrite: 'deep-purple', suggest: 'teal' }

export const TALK_STATUS_COLOR: Record<string, string> = {
  open: 'primary',
  accepted: 'success',
  incorporated: 'success',
  declined: 'grey',
  resolved: 'grey',
  outdated: 'warning',
}
export const STANCE_COLOR: Record<string, string> = { agree: 'success', disagree: 'error', unsure: 'warning' }

/** "Tang San" for agents, the user id's name part for people. */
export function authorName(author: string | null): string {
  if (!author) return 'someone'
  if (author.startsWith('agent:')) return `${author.slice(6)} agent`
  return author.replace(/^user:/, '')
}
