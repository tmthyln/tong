/**
 * The document stream's live room (server/collab/translation-room.ts): a Yjs document shared by every open editor of the
 * stream, synced over a WebSocket (y-partyserver). The editor binds to `handle.text`; the room saves passages as drafts
 * and tells every client (`onDraft`). Falls back to `failed` when the room cannot be reached, and the page then saves
 * through the API as before.
 */
import { onUnmounted, ref, shallowRef } from 'vue'
import * as Y from 'yjs'
import YProvider from 'y-partyserver/provider'
import type { Awareness } from 'y-protocols/awareness'

export interface RoomDraftEvent {
  type: 'draft'
  chunkId: number
  draftNumber: number
  translator: string
  dateLastModified: string | null
  created: boolean
  content: string
  source: 'checkpoint' | 'd1'
}

export interface RoomHandle {
  name: string
  doc: Y.Doc
  text: Y.Text
  awareness: Awareness
  undoManager: Y.UndoManager
}

export type RoomStatus = 'off' | 'connecting' | 'live' | 'reconnecting' | 'failed'

/**
 * How long to wait for the first sync before editing goes through the API instead (`failed`). The provider keeps
 * trying; if the room answers later the status becomes `live` (the page settles its API saves first).
 */
const FIRST_SYNC_MS = 10_000

/** How long a room left while offline keeps trying to send the edits made there. */
const KEEP_UNSENT_MS = 30 * 60_000

const COLORS = ['#e57373', '#64b5f6', '#81c784', '#ffb74d', '#ba68c8', '#4db6ac']

export function roomNameFor(documentId: number, streamId: number | null) {
  return `doc-${documentId}-s-${streamId ?? 'main'}`
}

export function useTranslationRoom() {
  const handle = shallowRef<RoomHandle | null>(null)
  const status = ref<RoomStatus>('off')
  const readOnly = ref(false)
  let provider: YProvider | null = null
  /** The current connection's document, also while it has not synced (no `handle` yet). */
  let owned: { doc: Y.Doc; undoManager: Y.UndoManager } | null = null
  let failTimer: ReturnType<typeof setTimeout> | null = null
  const draftListeners = new Set<(e: RoomDraftEvent) => void>()
  let flushWaiters: Array<() => void> = []
  const applyWaiters = new Map<string, (ok: boolean) => void>()

  function connect(documentId: number, streamId: number | null, me: { id: string; name: string }) {
    disconnect()
    const name = roomNameFor(documentId, streamId)
    const doc = new Y.Doc()
    const text = doc.getText('translation')
    const p = new YProvider(window.location.host, name, doc, {
      party: 'translation-room',
      prefix: `/rooms/translation-room/${name}`,
      protocol: window.location.protocol === 'https:' ? 'wss' : 'ws',
      disableBc: true, // other tabs go through the room too: one source of truth
    })
    provider = p
    status.value = 'connecting'
    let hash = 0
    for (const ch of me.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    const color = COLORS[hash % COLORS.length]!
    p.awareness.setLocalStateField('user', { name: me.name, color, colorLight: `${color}33` })
    const undoManager = new Y.UndoManager(text)
    owned = { doc, undoManager }
    p.on('sync', (synced: boolean) => {
      if (provider !== p) return
      if (synced) {
        if (failTimer) clearTimeout(failTimer)
        failTimer = null
        status.value = 'live'
        if (!handle.value) handle.value = { name, doc, text, awareness: p.awareness, undoManager }
      }
    })
    // refused or dropped before the first sync (server down, room failed to load): save through the API meanwhile
    const early = () => { if (provider === p && status.value === 'connecting') status.value = 'failed' }
    p.on('connection-close', early)
    p.on('connection-error', early)
    p.on('status', ({ status: s }: { status: string }) => {
      if (provider !== p) return
      if (s === 'disconnected' && status.value === 'live') status.value = 'reconnecting'
      if (s === 'connected' && status.value === 'reconnecting') status.value = 'live'
    })
    p.on('custom-message', (raw: string) => {
      if (provider !== p) return
      let msg: { type?: string; readOnly?: boolean; ok?: boolean; ref?: string }
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.type === 'hello') readOnly.value = !!msg.readOnly
      else if (msg.type === 'draft') for (const fn of draftListeners) fn(msg as RoomDraftEvent)
      else if (msg.type === 'applied' && msg.ref) {
        applyWaiters.get(msg.ref)?.(!!msg.ok)
        applyWaiters.delete(msg.ref)
      } else if (msg.type === 'flushed') {
        const ws = flushWaiters
        flushWaiters = []
        for (const w of ws) w()
      }
    })
    failTimer = setTimeout(() => {
      if (provider === p && status.value === 'connecting') status.value = 'failed'
    }, FIRST_SYNC_MS)
  }

  function disconnect() {
    if (failTimer) clearTimeout(failTimer)
    failTimer = null
    const p = provider, own = owned
    // connection lost after joining: edits made since are only here
    const unsent = status.value === 'reconnecting'
    handle.value = null
    provider = null
    owned = null
    if (p && own) {
      const destroy = () => { p.destroy(); own.undoManager.destroy(); own.doc.destroy() }
      if (unsent) sendThenDestroy(p, destroy)
      else destroy()
    }
    status.value = 'off'
    readOnly.value = false
    for (const w of flushWaiters) w()
    flushWaiters = []
    for (const w of applyWaiters.values()) w(false)
    applyWaiters.clear()
  }

  /** Keep a left room's connection trying in the background until its edits have been sent, then close it. */
  function sendThenDestroy(p: YProvider, destroy: () => void) {
    p.awareness.setLocalState(null)
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(giveUp)
      destroy()
    }
    const giveUp = setTimeout(finish, KEEP_UNSENT_MS)
    // the answer with our edits goes out as the sync completes; give the socket a moment to send it
    p.on('sync', (synced: boolean) => { if (synced) setTimeout(finish, 2000) })
  }

  function send(msg: Record<string, unknown>) {
    provider?.sendMessage(JSON.stringify(msg))
  }

  /** Ask the room to save now; resolves when it has (or after a few seconds). */
  function flush(): Promise<void> {
    if (!provider || status.value !== 'live') return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve() }
      const t = setTimeout(() => { flushWaiters = flushWaiters.filter((w) => w !== done); resolve() }, 4000)
      flushWaiters.push(done)
      send({ type: 'flush' })
    })
  }

  /**
   * Put accepted suggestion text into a passage as the agent's. Resolves false when the passage changed since `expect`
   * (or the room did not answer).
   */
  function applyAsAgent(chunkId: number, expect: string, text: string): Promise<boolean> {
    return request({ type: 'apply', chunkId, expect, text, author: 'ai:agent' })
  }

  /** Take another stream's text into a passage, as the user's new draft recording that stream's draft. */
  function merge(chunkId: number, expect: string, text: string, mergeParentId: number): Promise<boolean> {
    return request({ type: 'merge', chunkId, expect, text, mergeParentId })
  }

  function request(msg: Record<string, unknown>): Promise<boolean> {
    if (!provider || status.value !== 'live') return Promise.resolve(false)
    const ref = crypto.randomUUID()
    return new Promise((resolve) => {
      const t = setTimeout(() => { applyWaiters.delete(ref); resolve(false) }, 8000)
      applyWaiters.set(ref, (ok) => { clearTimeout(t); resolve(ok) })
      send({ ...msg, ref })
    })
  }

  function onDraft(fn: (e: RoomDraftEvent) => void) {
    draftListeners.add(fn)
    return () => draftListeners.delete(fn)
  }

  onUnmounted(disconnect)

  return {
    room: handle,
    roomStatus: status,
    roomReadOnly: readOnly,
    connectRoom: connect,
    disconnectRoom: disconnect,
    /** Drafts were written elsewhere (retranslation, accepted suggestion): resolves true once the room has them in. */
    syncRoom: (chunkIds?: number[]) => request({ type: 'sync', chunkIds }),
    /** Resolves false when the draft was not restored (offline, refused). */
    restoreInRoom: (chunkId: number, draftNumber: number) => request({ type: 'restore', chunkId, draftNumber }),
    flushRoom: flush,
    applyInRoom: applyAsAgent,
    mergeInRoom: merge,
    onRoomDraft: onDraft,
  }
}
