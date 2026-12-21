/**
 * Comment threads on the translation: a stretch of a passage's text plus a conversation (the user, other people, the
 * agent when asked). Stored in the live room's Yjs document (`Y.Map "threads"`), anchored with Yjs relative positions so
 * they follow the text through everyone's edits; saved with the room's state. Needs the room: without it there are none.
 */
import { computed, shallowRef, watch } from 'vue'
import type { Ref } from 'vue'
import * as Y from 'yjs'
import type { RoomHandle } from './useTranslationRoom'
import type { Document } from '../types/document'
import { useTranslationAgent } from './useTranslationAgent'

export interface ThreadMessage { author: string; text: string; at: string }

/** A thread's anchor: Yjs relative positions (JSON), which follow the text through everyone's edits. */
interface Anchor { from: unknown; to: unknown }

export interface CommentThread {
  id: string
  chunkId: number
  quote: string
  status: 'open' | 'resolved'
  messages: ThreadMessage[]
  createdAt: string
  /** Current positions in the shared text (= the editor's document); null when the anchored text is gone. */
  range: { from: number; to: number } | null
}

/** A comment being written: anchored from the start, so it stays on its text while others edit. */
export interface CommentDraft { chunkId: number; quote: string; range: { from: number; to: number } | null }

const THREADS_KEY = 'threads'
/** A stored thread: a Y.Map whose messages are a Y.Array, so replies made at the same time are all kept. */
type StoredThread = Y.Map<unknown>

export function useCommentThreads(room: Ref<RoomHandle | null>, document: Ref<Document | null>, me: Ref<string | null>) {
  const { discussComment } = useTranslationAgent()
  const threads = shallowRef<CommentThread[]>([])
  const draft = shallowRef<CommentDraft | null>(null)
  let draftAnchor: Anchor | null = null
  let off: (() => void) | null = null

  const threadsOf = (h: RoomHandle) => h.doc.getMap<StoredThread>(THREADS_KEY)

  function anchorAt(h: RoomHandle, from: number, to: number): Anchor {
    return {
      from: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(h.text, from)),
      // anchored to the character before the end, so text typed right after the stretch does not join it
      to: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(h.text, to, -1)),
    }
  }

  function rangeOf(h: RoomHandle, anchor: Anchor): CommentThread['range'] {
    try {
      const a = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor.from), h.doc)
      const b = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor.to), h.doc)
      if (a && b && b.index > a.index) return { from: a.index, to: b.index }
    } catch { /* malformed anchor */ }
    return null
  }

  function read(h: RoomHandle): CommentThread[] {
    const out: CommentThread[] = []
    threadsOf(h).forEach((t, id) => {
      const messages = t instanceof Y.Map ? t.get('messages') : null
      if (!(messages instanceof Y.Array)) return
      out.push({
        id,
        chunkId: t.get('chunkId') as number,
        quote: t.get('quote') as string,
        status: t.get('status') as CommentThread['status'],
        createdAt: t.get('createdAt') as string,
        messages: messages.toArray() as ThreadMessage[],
        range: rangeOf(h, { from: t.get('from'), to: t.get('to') }),
      })
    })
    return out.sort((x, y) => x.createdAt.localeCompare(y.createdAt))
  }

  watch(room, (h) => {
    off?.()
    off = null
    threads.value = []
    cancelDraft()
    if (!h) return
    const map = threadsOf(h)
    // anchors move with the text: re-read on every change of either
    const refresh = () => {
      threads.value = read(h)
      if (draft.value && draftAnchor) draft.value = { ...draft.value, range: rangeOf(h, draftAnchor) }
    }
    map.observeDeep(refresh)
    h.text.observe(refresh)
    off = () => { map.unobserveDeep(refresh); h.text.unobserve(refresh) }
    refresh()
  }, { immediate: true })

  const open = computed(() => threads.value.filter((t) => t.status === 'open'))
  const byChunk = computed(() => {
    const m = new Map<number, CommentThread[]>()
    for (const t of open.value) (m.get(t.chunkId) ?? m.set(t.chunkId, []).get(t.chunkId)!).push(t)
    return m
  })

  const stored = (id: string): StoredThread | undefined => (room.value ? threadsOf(room.value).get(id) : undefined)

  /** Begin a comment on [from, to) of the shared text (inside passage `chunkId`). */
  function startDraft(chunkId: number, from: number, to: number) {
    const h = room.value
    if (!h || to <= from) return
    draftAnchor = anchorAt(h, from, to)
    draft.value = { chunkId, quote: h.text.toString().slice(from, to), range: { from, to } }
  }

  function cancelDraft() {
    draftAnchor = null
    draft.value = null
  }

  /** Post the comment being written as a new thread; its id, or null when there is nothing to post. */
  function submitDraft(text: string): string | null {
    const h = room.value, d = draft.value, anchor = draftAnchor
    if (!h || !d || !anchor || !text.trim()) return null
    const id = crypto.randomUUID()
    const at = new Date().toISOString()
    const t: StoredThread = new Y.Map()
    const messages = new Y.Array<ThreadMessage>()
    messages.push([{ author: me.value ?? 'public', text: text.trim(), at }])
    h.doc.transact(() => {
      for (const [k, v] of Object.entries({ chunkId: d.chunkId, ...anchor, quote: d.quote, status: 'open', createdAt: at, messages })) t.set(k, v)
      threadsOf(h).set(id, t)
    })
    cancelDraft()
    return id
  }

  function reply(id: string, text: string, author = me.value ?? 'public') {
    const messages = stored(id)?.get('messages')
    if (text.trim() && messages instanceof Y.Array) messages.push([{ author, text: text.trim(), at: new Date().toISOString() }])
  }

  function setStatus(id: string, status: 'open' | 'resolved') {
    stored(id)?.set('status', status)
  }

  /** Ask the translation agent about the thread; its answer is posted on it. */
  async function askAgent(id: string): Promise<string | null> {
    const t = threads.value.find((x) => x.id === id)
    const doc = document.value
    if (!t || !doc) return 'Thread not found'
    const r = await discussComment({ documentId: doc.id, chunkId: t.chunkId, quote: t.quote, messages: t.messages })
    if (!r.ok || !r.reply) return r.error ?? 'The agent could not answer.'
    reply(id, r.suggestionId ? `${r.reply} (I put a suggested revision on the passage.)` : r.reply, 'ai:agent')
    return null
  }

  return {
    commentThreads: open,
    commentThreadsByChunk: byChunk,
    commentDraft: draft,
    startCommentDraft: startDraft,
    cancelCommentDraft: cancelDraft,
    submitCommentDraft: submitDraft,
    replyToComment: reply,
    resolveComment: (id: string) => setStatus(id, 'resolved'),
    askAgentAboutComment: askAgent,
  }
}
