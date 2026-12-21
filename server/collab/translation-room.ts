/**
 * TranslationRoom: the live, shared translation of one document stream (Yjs over y-partyserver), named by `roomName`.
 * Every open editor of the stream (tabs, people) edits the same Y.Text; the room checkpoints passages to D1 as drafts
 * and brings in drafts written elsewhere. Logic lives in server/lib/collab/room-core.ts.
 *
 * Messages from clients (JSON, y-partyserver custom messages):
 *   { type: 'sync', chunkIds? }          drafts were written elsewhere (a retranslation landed, a suggestion was accepted)
 *   { type: 'restore', chunkId, draftNumber }   make an earlier draft the passage's text again, as a new draft
 *   { type: 'flush' }                    checkpoint now (answers { type: 'flushed' })
 *   { type: 'apply', chunkId, expect, text, author: 'ai:agent', ref }   accepted suggestion text, as the agent's
 *                                        (answers { type: 'applied', ok, ref }; not applied if the passage changed)
 *   { type: 'merge', chunkId, expect, text, mergeParentId, ref }   text taken from another stream, as the user's new
 *                                        draft recording that stream's draft (answers like apply)
 * To clients: DraftEvent ({ type: 'draft', … }) whenever a passage's draft changes, and { type: 'hello', readOnly }.
 */
import { YServer } from 'y-partyserver'
import type { Connection, ConnectionContext } from 'partyserver'
import * as Y from 'yjs'
import { userType } from '../lib/auth'
import { mayWrite } from '../lib/drafts'
import { RoomCore, parseRoomName } from '../lib/collab/room-core'
import type { DraftEvent, RoomSnapshot } from '../lib/collab/room-core'

const STATE_KEY = 'ydoc'
const SNAPSHOT_KEY = 'saved'

function sessionUser(request: Request): string {
  const cookie = request.headers.get('cookie') ?? ''
  const raw = /(?:^|;\s*)session=([^;]*)/.exec(cookie)?.[1]
  const value = raw ? decodeURIComponent(raw) : 'public'
  // test:{uuid}:{isoExpiresAt} → test:{uuid} (as getUserId does)
  return value.startsWith('test:') ? `test:${value.split(':')[1]}` : value
}

export class TranslationRoom extends YServer<Env> {
  static callbackOptions = { debounceWait: 1500, debounceMaxWait: 8000, timeout: 10000 }

  private core: RoomCore | null = null
  /** connection id → user id, and the connections that may not write. */
  private users = new Map<string, string>()
  private readOnly = new Set<string>()

  async onLoad(): Promise<Y.Doc | void> {
    const parsed = parseRoomName(this.name)
    if (!parsed) throw new Error(`bad room name ${this.name}`)
    // the core fills this.document itself (from stored state or D1), so onStart gets nothing to apply
    const core = new RoomCore(this.env, parsed.documentId, parsed.streamId, this.document,
      (origin) => (origin && typeof origin === 'object' && 'id' in origin ? this.users.get(String((origin as Connection).id)) ?? null : null))
    const update = await this.ctx.storage.get<Uint8Array>(STATE_KEY)
    const snapshot = await this.ctx.storage.get<RoomSnapshot>(SNAPSHOT_KEY)
    await core.load(update && snapshot ? { update, snapshot } : null)
    this.core = core
    await this.persist()
  }

  /** Debounced after edits (y-partyserver): checkpoint passages to D1 and keep the Yjs state. */
  async onSave(): Promise<void> {
    if (!this.core) return
    this.announce(await this.core.checkpoint())
    await this.persist()
  }

  private async persist() {
    if (!this.core) return
    await this.ctx.storage.put(STATE_KEY, Y.encodeStateAsUpdate(this.document))
    await this.ctx.storage.put(SNAPSHOT_KEY, this.core.snapshot())
  }

  private announce(events: DraftEvent[]) {
    for (const e of events) this.broadcastCustomMessage(JSON.stringify(e))
  }

  isReadOnly(connection: Connection): boolean {
    return this.readOnly.has(connection.id)
  }

  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const user = sessionUser(ctx.request)
    this.users.set(connection.id, user)
    const readOnly = userType(user) === 'public' || !mayWrite(this.core?.stream ?? null, user)
    if (readOnly) this.readOnly.add(connection.id)
    super.onConnect(connection, ctx)
    this.sendCustomMessage(connection, JSON.stringify({ type: 'hello', readOnly }))
    // another tab may have been open for a while: drafts written meanwhile come in now
    if (this.core) this.announce(await this.core.syncFromD1())
  }

  onClose(connection: Connection, code: number, reason: string, wasClean: boolean): void {
    super.onClose(connection, code, reason, wasClean)
    this.users.delete(connection.id)
    this.readOnly.delete(connection.id)
    // the last editor left: save now rather than when the debounce fires
    if ([...this.getConnections()].length === 0) void this.onSave()
  }

  async onCustomMessage(connection: Connection, message: string): Promise<void> {
    if (!this.core) return
    let msg: { type?: string; chunkIds?: unknown; chunkId?: unknown; draftNumber?: unknown; expect?: unknown; text?: unknown; author?: unknown; ref?: unknown; mergeParentId?: unknown }
    try {
      msg = JSON.parse(message)
    } catch {
      return
    }
    const user = this.users.get(connection.id) ?? 'public'
    if (msg.type === 'sync') {
      const ids = Array.isArray(msg.chunkIds) ? msg.chunkIds.filter((x): x is number => typeof x === 'number') : undefined
      this.announce(await this.core.syncFromD1(ids))
      await this.persist()
    } else if (msg.type === 'restore' && typeof msg.chunkId === 'number' && typeof msg.draftNumber === 'number') {
      if (this.readOnly.has(connection.id)) return
      this.announce(await this.core.restore(msg.chunkId, msg.draftNumber, user))
      await this.persist()
    } else if (msg.type === 'apply' && typeof msg.chunkId === 'number' && typeof msg.expect === 'string' && typeof msg.text === 'string') {
      // accepted suggestion text, recorded as the agent's (the only author a client may name besides itself)
      if (this.readOnly.has(connection.id) || msg.author !== 'ai:agent' || !mayWrite(this.core.stream, 'ai:agent')) return
      const events = await this.core.applyAs(msg.chunkId, msg.expect, msg.text, 'ai:agent')
      if (events) this.announce(events)
      this.sendCustomMessage(connection, JSON.stringify({ type: 'applied', chunkId: msg.chunkId, ok: events != null, ref: msg.ref ?? null }))
      await this.persist()
    } else if (msg.type === 'merge' && typeof msg.chunkId === 'number' && typeof msg.expect === 'string'
        && typeof msg.text === 'string' && typeof msg.mergeParentId === 'number') {
      if (this.readOnly.has(connection.id)) return
      const events = await this.core.merge(msg.chunkId, msg.expect, msg.text, user, msg.mergeParentId)
      if (events) this.announce(events)
      this.sendCustomMessage(connection, JSON.stringify({ type: 'applied', chunkId: msg.chunkId, ok: events != null, ref: msg.ref ?? null }))
      await this.persist()
    } else if (msg.type === 'flush') {
      await this.onSave()
      this.sendCustomMessage(connection, JSON.stringify({ type: 'flushed' }))
    }
  }
}
