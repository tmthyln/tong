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

/** Text a person left in a passage before someone else changed it, not saved yet. */
interface Layer { author: string; text: string }

/**
 * What the room must remember with its Yjs state (stored together): what D1 has, and who wrote what is not saved yet —
 * without that, edits pending when the Durable Object restarts would have no author and never be saved.
 */
export interface RoomSnapshot {
  saved: Array<[number, SavedPassage]>
  touched?: Array<[number, string]>
  layers?: Array<[number, Layer[]]>
  diverged?: number[]
}

/** The result of putting text into a passage: whether it was applied, and every draft written on the way. */
export interface ApplyResult { ok: boolean; events: DraftEvent[] }

/** Changes of hand kept per passage between checkpoints (beyond that, the last writer's draft takes the rest). */
const MAX_LAYERS = 4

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
  /** Passages changed since their last checkpoint → who changed them last. */
  readonly touched = new Map<number, string>()
  /** Earlier authors' versions of those passages, oldest first: saved before the last writer's, as their own drafts. */
  private readonly layers = new Map<number, Layer[]>()
  /** Passages edited while D1 got a newer draft: their next draft is a new one, never an overwrite of that draft. */
  private readonly diverged = new Set<number>()
  /** Every passage's text after the last change (what it was before the next one). */
  private current = new Map<number, string>()
  /** Everything that reads or writes D1 runs one at a time, in order. */
  private queue: Promise<unknown> = Promise.resolve()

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
      for (const [id, a] of stored.snapshot.touched ?? []) this.touched.set(id, a)
      for (const [id, l] of stored.snapshot.layers ?? []) this.layers.set(id, l)
      for (const id of stored.snapshot.diverged ?? []) this.diverged.add(id)
      if (this.boundariesOk()) {
        await this.syncNow()
        return
      }
      console.warn(`[room] ${roomName(this.documentId, this.streamId)}: stored state does not match the document; rebuilding`)
      this.doc.transact(() => this.text.delete(0, this.text.length), ROOM_ORIGIN)
      this.saved.clear()
      this.touched.clear()
      this.layers.clear()
      this.diverged.clear()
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
    return { saved: [...this.saved], touched: [...this.touched], layers: [...this.layers], diverged: [...this.diverged] }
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
  private onChange(_event: Y.YTextEvent, tr: Y.Transaction) {
    const before = this.current
    this.current = new Map(passagesOf(this.text.toString()).map((p) => [p.chunkId, p.text]))
    const author = tr.origin === ROOM_ORIGIN ? null : typeof tr.origin === 'string' ? tr.origin : this.authorOf(tr.origin)
    if (!author) return
    for (const [id, text] of this.current) {
      const was = before.get(id)
      if (was === undefined || was === text) continue
      const prev = this.touched.get(id)
      if (prev && prev !== author && was !== this.saved.get(id)?.text) {
        const layers = this.layers.get(id) ?? []
        if (layers.length < MAX_LAYERS) this.layers.set(id, [...layers, { author: prev, text: was }])
      }
      this.touched.set(id, author)
    }
  }

  /** Run `fn` after everything queued before it (reads and writes of D1 must not interleave). */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn)
    this.queue = run.then(() => undefined, () => undefined)
    return run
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

  /** Forget a passage's pending edits (they are saved, or undone). */
  private settle(chunkId: number) {
    this.touched.delete(chunkId)
    this.layers.delete(chunkId)
    this.diverged.delete(chunkId)
  }

  private async write(chunkId: number, text: string, author: string,
    opts: { baseDraft?: number | null; mergeParentId?: number; newDraft?: boolean } = {}): Promise<DraftEvent> {
    const res = await saveDraft(this.env, chunkId, text, author, {
      stream: this.stream, baseDraft: this.saved.get(chunkId)?.draftNumber ?? null, ...opts,
    })
    this.saved.set(chunkId, { text, draftNumber: res.draftNumber })
    return { type: 'draft', chunkId, draftNumber: res.draftNumber, translator: author,
      dateLastModified: res.dateLastModified, created: res.created, content: text, source: 'checkpoint' }
  }

  /**
   * Write every passage changed since its last checkpoint as a draft, by whoever changed it (each author's version, when
   * it changed hands). A passage edited again while it is being saved stays touched for the next checkpoint.
   */
  checkpoint(): Promise<DraftEvent[]> {
    return this.enqueue(() => this.checkpointNow())
  }

  private async checkpointNow(only?: number): Promise<DraftEvent[]> {
    if (!this.boundariesOk()) {
      console.error(`[room] ${roomName(this.documentId, this.streamId)}: passage markers damaged; not saving`)
      return []
    }
    const events: DraftEvent[] = []
    for (const id of [...this.touched.keys()]) {
      if (only !== undefined && id !== only) continue
      const text = this.passageText(id)
      const author = this.touched.get(id)
      if (text == null || !author) continue
      const versions = [...(this.layers.get(id) ?? []), { author, text }]
      const newDraft = this.diverged.has(id)
      // taken now: what arrives while these are being written belongs to the next checkpoint
      this.settle(id)
      try {
        let first = true
        for (const v of versions) {
          if (v.text === this.saved.get(id)?.text || !mayWrite(this.stream, v.author)) continue
          events.push(await this.write(id, v.text, v.author, { newDraft: newDraft && first }))
          first = false
        }
      } catch (e) {
        // not saved: keep it pending (under whoever edits it next, else the same author)
        if (!this.touched.has(id)) this.touched.set(id, author)
        if (newDraft) this.diverged.add(id)
        throw e
      }
    }
    return events
  }

  /**
   * Bring in drafts written outside the room (retranslation, an accepted suggestion, a save through the API): a passage
   * whose head moved on is replaced, unless it has edits not saved yet — those stay, and are saved as a new draft on top
   * (never over the draft that arrived).
   */
  syncFromD1(chunkIds?: readonly number[]): Promise<DraftEvent[]> {
    return this.enqueue(() => this.syncNow(chunkIds))
  }

  private async syncNow(chunkIds?: readonly number[]): Promise<DraftEvent[]> {
    const heads = await this.heads()
    const events: DraftEvent[] = []
    for (const id of chunkIds ?? this.chunkIds) {
      const h = heads.get(id)
      if (!h) continue
      const text = sanitize(h.content)
      const prev = this.saved.get(id)
      if (prev && prev.draftNumber === h.draft_number && prev.text === text) continue
      const current = this.passageText(id)
      const unsaved = current != null && prev != null && current !== prev.text && current !== text
      this.saved.set(id, { text, draftNumber: h.draft_number })
      if (!unsaved) {
        this.setPassage(id, text)
        this.settle(id)
      } else {
        this.diverged.add(id)
        if (!this.touched.has(id)) console.warn(`[room] unsaved text without an author in passage ${id}; kept until someone edits it`)
      }
      events.push({ type: 'draft', chunkId: id, draftNumber: h.draft_number, translator: h.translator,
        dateLastModified: h.date_last_modified, created: false, content: h.content, source: 'd1' })
    }
    return events
  }

  /**
   * Put `text` into a passage and save it as `author`'s draft. Pending edits are saved first, as their own authors'.
   * The text changes before anything is awaited, so typing that arrives while it is saved is kept (and saved next).
   */
  private async replace(chunkId: number, text: string, author: string, expect: string | null,
    opts: { baseDraft?: number; mergeParentId?: number } = {}): Promise<ApplyResult> {
    if (!this.chunkIds.includes(chunkId) || (expect != null && this.passageText(chunkId) !== expect)) return { ok: false, events: [] }
    const events = await this.checkpointNow(chunkId)
    if (expect != null && this.passageText(chunkId) !== expect) return { ok: false, events }
    const want = sanitize(text)
    this.setPassage(chunkId, want)
    this.settle(chunkId)
    try {
      events.push(await this.write(chunkId, want, author, opts))
    } catch (e) {
      if (!this.touched.has(chunkId)) this.touched.set(chunkId, author) // saved by the next checkpoint
      throw e
    }
    return { ok: true, events }
  }

  /**
   * Put accepted suggestion text into a passage as `author` (the agent), so the history records where it came from.
   * `expect` is the text the client reviewed against; when the passage has changed since, nothing is applied.
   */
  applyAs(chunkId: number, expect: string, text: string, author: string): Promise<ApplyResult> {
    return this.enqueue(() => this.replace(chunkId, text, author, expect))
  }

  /** Take text from another stream into a passage, as `author`'s new draft recording that stream's draft. */
  merge(chunkId: number, expect: string, text: string, author: string, mergeParentId: number): Promise<ApplyResult> {
    if (!mayWrite(this.stream, author)) return Promise.resolve({ ok: false, events: [] })
    return this.enqueue(() => this.replace(chunkId, text, author, expect, { mergeParentId }))
  }

  /** Make an earlier draft the passage's text again, as a new draft by `author`. */
  restore(chunkId: number, draftNumber: number, author: string): Promise<ApplyResult> {
    return this.enqueue(async () => {
      if (!mayWrite(this.stream, author) || !this.chunkIds.includes(chunkId)) return { ok: false, events: [] }
      const row = await this.env.DB.prepare('SELECT content FROM translation_chunk WHERE text_chunk_id = ? AND draft_number = ?')
        .bind(chunkId, draftNumber).first<{ content: string }>()
      if (!row) return { ok: false, events: [] }
      return this.replace(chunkId, row.content, author, null, { baseDraft: draftNumber })
    })
  }
}
