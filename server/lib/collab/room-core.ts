/**
 * The live translation room's logic, apart from its Durable Object (TranslationRoom) so it can be tested on node:sqlite.
 *
 * One room per document and stream. Its Yjs document holds the stream's translation in `Y.Text "translation"` — every
 * passage behind its `<!--seg:<chunkId>-->` marker, as the editor shows it (shared/translation/segments.ts). D1 stays the system
 * of record: `checkpoint` writes each passage changed since the last checkpoint as a draft (by whoever changed it, with
 * the usual save rule), and `syncFromD1` brings in drafts written elsewhere (a retranslation, an accepted suggestion).
 */
import * as Y from 'yjs'
import { Text } from '@codemirror/state'
import { buildDocText, parseSegments, sanitize } from '../../../shared/translation/segments'
import { getStream, headsByChunk, lineageOf, listStreams, mayWrite, saveDraft } from '../drafts'
import type { DraftRow, TranslationStream } from '../drafts'

export const TEXT_KEY = 'translation'

/** `doc-<documentId>-s-<streamId | main>` */
export function roomName(documentId: number, streamId: number | null): string {
  return `doc-${documentId}-s-${streamId ?? 'main'}`
}

export function parseRoomName(name: string): { documentId: number; streamId: number | null } | null {
  const m = /^doc-(\d+)-s-(main|\d+)$/.exec(name)
  return m ? { documentId: Number(m[1]), streamId: m[2] === 'main' ? null : Number(m[2]) } : null
}

/** What the room last wrote to (or read from) D1 for a passage. */
export interface SavedPassage { text: string; draftNumber: number | null }

/** Sent to every client when a passage's draft changes (checkpointed here, or arrived from D1). */
export interface DraftEvent {
  type: 'draft'
  chunkId: number
  draftNumber: number
  translator: string
  dateLastModified: string | null
  created: boolean
  content: string
  /** Why: saved from the room, or written elsewhere and brought in. */
  source: 'checkpoint' | 'd1'
}

export interface RoomSnapshot { saved: Array<[number, SavedPassage]> }

/** An origin that is not a person's connection: the room itself or an automated writer. */
export const ROOM_ORIGIN = 'room'

interface Env { DB: D1Database }

function passagesOf(text: string) {
  return parseSegments(Text.of(text.split('\n'))).map((s) => ({ chunkId: s.chunkId, from: s.from, to: s.to, text: text.slice(s.from, s.to) }))
}

export class RoomCore {
  readonly doc: Y.Doc
  readonly text: Y.Text
  documentId: number
  stream: TranslationStream | null = null
  private chunkIds: number[] = []
  readonly saved = new Map<number, SavedPassage>()
  /** Passages changed since their last checkpoint → who changed them (the last writer wins). */
  readonly touched = new Map<number, string>()
  private checkpointing: Promise<void> = Promise.resolve()

  constructor(private env: Env, documentId: number, private streamId: number | null, doc = new Y.Doc(),
    private authorOf: (origin: unknown) => string | null = () => null) {
    this.documentId = documentId
    this.doc = doc
    this.text = doc.getText(TEXT_KEY)
    this.text.observe((event, tr) => this.onChange(event, tr))
  }

  /**
   * Fill the document: from a stored Yjs state when there is one (so reconnecting clients merge with the same history),
   * else from the stream's heads in D1. Either way D1 is checked afterwards for drafts written meanwhile.
   */
  async load(stored?: { update: Uint8Array; snapshot: RoomSnapshot } | null): Promise<void> {
    this.stream = this.streamId == null ? null : await getStream(this.env.DB, this.streamId)
    if (this.streamId != null && (!this.stream || this.stream.documentId !== this.documentId)) throw new Error('unknown stream')
    const { results } = await this.env.DB.prepare('SELECT id FROM text_chunk WHERE source_document_id = ? ORDER BY chunk_order')
      .bind(this.documentId).all<{ id: number }>()
    this.chunkIds = results.map((r) => r.id)
    if (!this.chunkIds.length) throw new Error('unknown document')
    if (stored) {
      Y.applyUpdate(this.doc, stored.update, ROOM_ORIGIN)
      for (const [id, p] of stored.snapshot.saved) this.saved.set(id, p)
      if (this.boundariesOk()) {
        await this.syncFromD1()
        return
      }
      console.warn(`[room] ${roomName(this.documentId, this.streamId)}: stored state does not match the document; rebuilding`)
      this.doc.transact(() => this.text.delete(0, this.text.length), ROOM_ORIGIN)
      this.saved.clear()
    }
    const heads = await this.heads()
    this.doc.transact(() => {
      this.text.insert(0, buildDocText(this.chunkIds.map((id) => ({ chunkId: id, text: heads.get(id)?.content ?? '' }))))
    }, ROOM_ORIGIN)
    for (const id of this.chunkIds) {
      const h = heads.get(id)
      this.saved.set(id, { text: sanitize(h?.content ?? ''), draftNumber: h?.draft_number ?? null })
    }
  }

  snapshot(): RoomSnapshot {
    return { saved: [...this.saved] }
  }

  /** The passages carry exactly the document's chunk ids, in order. */
  boundariesOk(): boolean {
    const ids = passagesOf(this.text.toString()).map((p) => p.chunkId)
    return ids.length === this.chunkIds.length && ids.every((id, i) => id === this.chunkIds[i])
  }

  passageText(chunkId: number): string | null {
    return passagesOf(this.text.toString()).find((p) => p.chunkId === chunkId)?.text ?? null
  }

  private async heads(): Promise<Map<number, DraftRow>> {
    const lineage = this.stream ? lineageOf(this.stream.id, await listStreams(this.env.DB, this.documentId)) : [null]
    const { results } = await this.env.DB.prepare(
      `SELECT t.id, t.text_chunk_id, t.draft_number, t.translator, t.content, t.date_last_modified, t.stream_id, t.parent_id, t.merge_parent_id
       FROM translation_chunk t JOIN text_chunk c ON c.id = t.text_chunk_id WHERE c.source_document_id = ?`,
    ).bind(this.documentId).all<DraftRow>()
    const inLineage = new Set(lineage)
    return headsByChunk(results.filter((r) => inLineage.has(r.stream_id)), lineage)
  }

  /** Note which passages a change touched, and who made it (changes by the room itself are not authored). */
  private onChange(event: Y.YTextEvent, tr: Y.Transaction) {
    const author = tr.origin === ROOM_ORIGIN ? null : typeof tr.origin === 'string' ? tr.origin : this.authorOf(tr.origin)
    if (!author) return
    const passages = passagesOf(this.text.toString())
    const hit = (pos: number) => {
      for (const p of passages) if (pos >= p.from && pos <= p.to) this.touched.set(p.chunkId, author)
    }
    let pos = 0
    for (const op of event.delta) {
      if (op.retain) pos += op.retain
      else if (op.insert != null) {
        const len = typeof op.insert === 'string' ? op.insert.length : 1
        hit(pos)
        hit(pos + len)
        pos += len
      } else if (op.delete) hit(pos)
    }
  }

  /** Replace one passage's text (smallest edit, so carets elsewhere stay put), as `origin`. */
  setPassage(chunkId: number, content: string, origin: unknown = ROOM_ORIGIN): boolean {
    const p = passagesOf(this.text.toString()).find((x) => x.chunkId === chunkId)
    if (!p) return false
    const want = sanitize(content)
    const have = p.text
    if (want === have) return true
    let a = 0
    while (a < have.length && a < want.length && have[a] === want[a]) a++
    let b = 0
    while (b < have.length - a && b < want.length - a && have[have.length - 1 - b] === want[want.length - 1 - b]) b++
    this.doc.transact(() => {
      if (have.length - a - b > 0) this.text.delete(p.from + a, have.length - a - b)
      const ins = want.slice(a, want.length - b)
      if (ins) this.text.insert(p.from + a, ins)
    }, origin)
    return true
  }

  /**
   * Write every passage changed since its last checkpoint as a draft, by whoever changed it. Runs one at a time; a
   * passage edited again while it is being saved stays touched for the next checkpoint.
   */
  checkpoint(): Promise<DraftEvent[]> {
    const run = this.checkpointing.then(() => this.checkpointNow())
    this.checkpointing = run.then(() => undefined, () => undefined)
    return run
  }

  private async checkpointNow(): Promise<DraftEvent[]> {
    if (!this.boundariesOk()) {
      console.error(`[room] ${roomName(this.documentId, this.streamId)}: passage markers damaged; not saving`)
      return []
    }
    const events: DraftEvent[] = []
    for (const p of passagesOf(this.text.toString())) {
      const author = this.touched.get(p.chunkId)
      const prev = this.saved.get(p.chunkId)
      if (!author) continue
      if (prev && prev.text === p.text) {
        this.touched.delete(p.chunkId) // typed and undone
        continue
      }
      if (!mayWrite(this.stream, author)) {
        this.touched.delete(p.chunkId)
        continue
      }
      const res = await saveDraft(this.env, p.chunkId, p.text, author, { stream: this.stream, baseDraft: prev?.draftNumber ?? null })
      this.saved.set(p.chunkId, { text: p.text, draftNumber: res.draftNumber })
      if (this.passageText(p.chunkId) === p.text) this.touched.delete(p.chunkId)
      events.push({ type: 'draft', chunkId: p.chunkId, draftNumber: res.draftNumber, translator: author,
        dateLastModified: res.dateLastModified, created: res.created, content: p.text, source: 'checkpoint' })
    }
    return events
  }

  /**
   * Bring in drafts written outside the room (retranslation, an accepted suggestion, a save through the API): a passage
   * whose head moved on is replaced, unless it has edits not saved yet (those are saved on top of the new head).
   */
  async syncFromD1(chunkIds?: readonly number[]): Promise<DraftEvent[]> {
    const heads = await this.heads()
    const events: DraftEvent[] = []
    for (const id of chunkIds ?? this.chunkIds) {
      const h = heads.get(id)
      if (!h) continue
      const prev = this.saved.get(id)
      if (prev && prev.draftNumber === h.draft_number && prev.text === sanitize(h.content)) continue
      const current = this.passageText(id)
      const unsaved = current != null && prev != null && current !== prev.text
      this.saved.set(id, { text: sanitize(h.content), draftNumber: h.draft_number })
      if (!unsaved) {
        this.setPassage(id, h.content)
        this.touched.delete(id)
      } else if (!this.touched.has(id)) {
        this.touched.set(id, h.translator)
      }
      events.push({ type: 'draft', chunkId: id, draftNumber: h.draft_number, translator: h.translator,
        dateLastModified: h.date_last_modified, created: false, content: h.content, source: 'd1' })
    }
    return events
  }

  /**
   * Put accepted suggestion text into a passage as `author` (the agent), so the history records where it came from:
   * pending edits are saved first (as their own author's), then the passage is changed and saved at once. `expect` is
   * the text the client reviewed against; when the passage has changed since, nothing is applied (null).
   */
  async applyAs(chunkId: number, expect: string, text: string, author: string): Promise<DraftEvent[] | null> {
    if (this.passageText(chunkId) !== expect) return null
    const before = await this.checkpoint()
    if (this.passageText(chunkId) !== expect) return before.length ? before : null
    this.setPassage(chunkId, text, author)
    return [...before, ...(await this.checkpoint())]
  }

  /**
   * Take text from another stream into a passage (merging), as a new draft by `author` that records the other stream's
   * draft as its merge parent. Pending edits are saved first; not applied when the passage changed since `expect`.
   */
  async merge(chunkId: number, expect: string, text: string, author: string, mergeParentId: number): Promise<DraftEvent[] | null> {
    if (!mayWrite(this.stream, author) || this.passageText(chunkId) !== expect) return null
    const before = await this.checkpoint()
    if (this.passageText(chunkId) !== expect) return before.length ? before : null
    const prev = this.saved.get(chunkId)
    const res = await saveDraft(this.env, chunkId, text, author, { stream: this.stream, baseDraft: prev?.draftNumber ?? null, mergeParentId })
    this.setPassage(chunkId, text)
    this.saved.set(chunkId, { text: sanitize(text), draftNumber: res.draftNumber })
    this.touched.delete(chunkId)
    return [...before, { type: 'draft', chunkId, draftNumber: res.draftNumber, translator: author,
      dateLastModified: res.dateLastModified, created: res.created, content: text, source: 'checkpoint' }]
  }

  /** Make an earlier draft the passage's text again, as a new draft by `author`. */
  async restore(chunkId: number, draftNumber: number, author: string): Promise<DraftEvent[]> {
    if (!mayWrite(this.stream, author)) return []
    const events = await this.checkpoint()
    const row = await this.env.DB.prepare('SELECT content FROM translation_chunk WHERE text_chunk_id = ? AND draft_number = ?')
      .bind(chunkId, draftNumber).first<{ content: string }>()
    if (!row) return events
    const res = await saveDraft(this.env, chunkId, row.content, author, { stream: this.stream, baseDraft: draftNumber })
    this.setPassage(chunkId, row.content)
    this.saved.set(chunkId, { text: sanitize(row.content), draftNumber: res.draftNumber })
    this.touched.delete(chunkId)
    return [...events, { type: 'draft', chunkId, draftNumber: res.draftNumber, translator: author,
      dateLastModified: res.dateLastModified, created: res.created, content: row.content, source: 'checkpoint' }]
  }
}
