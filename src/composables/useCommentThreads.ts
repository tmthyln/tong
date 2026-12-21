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

interface StoredThread {
  id: string
  chunkId: number
  from: unknown
  to: unknown
  quote: string
  status: 'open' | 'resolved'
  messages: ThreadMessage[]
  createdAt: string
}

export interface CommentThread extends StoredThread {
  /** Current positions in the shared text (= the editor's document); null when the anchored text is gone. */
  range: { from: number; to: number } | null
}

const THREADS_KEY = 'threads'

export function useCommentThreads(room: Ref<RoomHandle | null>, document: Ref<Document | null>, me: Ref<string | null>) {
  const { discussComment } = useTranslationAgent()
  const threads = shallowRef<CommentThread[]>([])
  let off: (() => void) | null = null

  function read(h: RoomHandle): CommentThread[] {
    const map = h.doc.getMap<StoredThread>(THREADS_KEY)
    const out: CommentThread[] = []
    map.forEach((t) => {
      let range: CommentThread['range'] = null
      try {
        const a = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(t.from), h.doc)
        const b = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(t.to), h.doc)
        if (a && b && b.index > a.index) range = { from: a.index, to: b.index }
      } catch { /* malformed anchor */ }
      out.push({ ...t, range })
    })
    return out.sort((x, y) => x.createdAt.localeCompare(y.createdAt))
  }

  watch(room, (h) => {
    off?.()
    off = null
    threads.value = []
    if (!h) return
    const map = h.doc.getMap<StoredThread>(THREADS_KEY)
    const refresh = () => { threads.value = read(h) }
    // anchors move with the text: re-read on every change of either
    const onText = () => refresh()
    map.observe(refresh)
    h.text.observe(onText)
    off = () => { map.unobserve(refresh); h.text.unobserve(onText) }
    refresh()
  }, { immediate: true })

  const open = computed(() => threads.value.filter((t) => t.status === 'open'))
  const byChunk = computed(() => {
    const m = new Map<number, CommentThread[]>()
    for (const t of open.value) (m.get(t.chunkId) ?? m.set(t.chunkId, []).get(t.chunkId)!).push(t)
    return m
  })

  function update(id: string, fn: (t: StoredThread) => StoredThread) {
    const h = room.value
    if (!h) return
    const map = h.doc.getMap<StoredThread>(THREADS_KEY)
    const t = map.get(id)
    if (t) map.set(id, fn(t))
  }

  /** Start a thread on [from, to) of the shared text (inside passage `chunkId`) with a first message. */
  function create(chunkId: number, from: number, to: number, text: string): string | null {
    const h = room.value
    if (!h || to <= from || !text.trim()) return null
    const id = crypto.randomUUID()
    const t: StoredThread = {
      id, chunkId,
      from: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(h.text, from)),
      // anchored to the character before the end, so text typed right after the stretch does not join it
      to: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(h.text, to, -1)),
      quote: h.text.toString().slice(from, to),
      status: 'open',
      messages: [{ author: me.value ?? 'public', text: text.trim(), at: new Date().toISOString() }],
      createdAt: new Date().toISOString(),
    }
    h.doc.getMap<StoredThread>(THREADS_KEY).set(id, t)
    return id
  }

  function reply(id: string, text: string, author = me.value ?? 'public') {
    if (!text.trim()) return
    update(id, (t) => ({ ...t, messages: [...t.messages, { author, text: text.trim(), at: new Date().toISOString() }] }))
  }

  function setStatus(id: string, status: 'open' | 'resolved') {
    update(id, (t) => ({ ...t, status }))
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
    createCommentThread: create,
    replyToComment: reply,
    resolveComment: (id: string) => setStatus(id, 'resolved'),
    askAgentAboutComment: askAgent,
  }
}
