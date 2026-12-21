/**
 * Translation drafts as a tree in document-wide streams (migration 0030; design:
 * docs/superpowers/specs/2026-12-20-collaborative-translation-editor-design.md §3).
 *
 * Main is implicit (stream_id NULL). A stream either starts empty or follows the stream it was forked from until a
 * passage is first written in it: a passage's head in a stream is its newest draft in the first stream of the lineage
 * (the stream, then what it was forked from, … main) that has one.
 */

export type StreamKind = 'human' | 'ai'

export interface TranslationStream {
  id: number
  documentId: number
  name: string
  kind: StreamKind
  owner: string | null
  forkedFrom: number | null
  startsEmpty: boolean
  dateCreated: string
}

interface StreamRow {
  id: number
  document_id: number
  name: string
  kind: StreamKind
  owner: string | null
  forked_from: number | null
  starts_empty: number
  date_created: string
}

const STREAM_COLUMNS = 'id, document_id, name, kind, owner, forked_from, starts_empty, date_created'

function toStream(r: StreamRow): TranslationStream {
  return {
    id: r.id, documentId: r.document_id, name: r.name, kind: r.kind, owner: r.owner,
    forkedFrom: r.forked_from, startsEmpty: !!r.starts_empty, dateCreated: r.date_created,
  }
}

export async function listStreams(db: D1Database, documentId: number): Promise<TranslationStream[]> {
  const { results } = await db.prepare(`SELECT ${STREAM_COLUMNS} FROM translation_stream WHERE document_id = ? ORDER BY id`)
    .bind(documentId).all<StreamRow>()
  return results.map(toStream)
}

export async function getStream(db: D1Database, streamId: number): Promise<TranslationStream | null> {
  const r = await db.prepare(`SELECT ${STREAM_COLUMNS} FROM translation_stream WHERE id = ?`).bind(streamId).first<StreamRow>()
  return r ? toStream(r) : null
}

export async function createStream(db: D1Database, s: {
  documentId: number; name: string; kind: StreamKind; owner: string | null; forkedFrom: number | null; startsEmpty: boolean
}): Promise<TranslationStream> {
  const r = await db.prepare(
    `INSERT INTO translation_stream (document_id, name, kind, owner, forked_from, starts_empty, date_created)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${STREAM_COLUMNS}`,
  ).bind(s.documentId, s.name, s.kind, s.owner, s.forkedFrom, s.startsEmpty ? 1 : 0, new Date().toISOString()).first<StreamRow>()
  return toStream(r!)
}

/**
 * The streams a stream reads through, nearest first: itself, then what it was forked from, … ending at main (null),
 * unless a stream on the way starts empty. Main's lineage is [null].
 */
export function lineageOf(streamId: number | null, streams: ReadonlyArray<TranslationStream>): Array<number | null> {
  const byId = new Map(streams.map((s) => [s.id, s]))
  const out: Array<number | null> = []
  let cur: number | null = streamId
  while (cur != null) {
    const s = byId.get(cur)
    if (!s || out.includes(cur)) return out // unknown or cyclic: stop
    out.push(cur)
    if (s.startsEmpty) return out
    cur = s.forkedFrom
  }
  out.push(null)
  return out
}

/** SQL for "stream_id is this stream": main is NULL. */
export function streamClause(streamId: number | null, column = 'stream_id'): { sql: string; binds: number[] } {
  return streamId == null ? { sql: `${column} IS NULL`, binds: [] } : { sql: `${column} = ?`, binds: [streamId] }
}

export interface DraftRow {
  id: number
  text_chunk_id: number
  draft_number: number
  translator: string
  content: string
  date_last_modified: string | null
  stream_id: number | null
  parent_id: number | null
  merge_parent_id: number | null
}

/** Per chunk, its head among `drafts` for a stream with this lineage (drafts of other streams ignored). */
export function headsByChunk<D extends Pick<DraftRow, 'text_chunk_id' | 'draft_number' | 'stream_id'>>(
  drafts: readonly D[], lineage: ReadonlyArray<number | null>,
): Map<number, D> {
  const rank = new Map(lineage.map((s, i) => [s, i]))
  const best = new Map<number, D>()
  for (const d of drafts) {
    const r = rank.get(d.stream_id)
    if (r == null) continue
    const cur = best.get(d.text_chunk_id)
    const cr = cur ? rank.get(cur.stream_id)! : Infinity
    if (!cur || r < cr || (r === cr && d.draft_number > cur.draft_number)) best.set(d.text_chunk_id, d)
  }
  return best
}

const DRAFT_COLUMNS = 'id, text_chunk_id, draft_number, translator, content, date_last_modified, stream_id, parent_id, merge_parent_id'

/** The chunk's head draft in a stream (through its lineage), or null. */
export async function headDraft(db: D1Database, chunkId: number, lineage: ReadonlyArray<number | null>): Promise<DraftRow | null> {
  for (const s of lineage) {
    const w = streamClause(s)
    const row = await db.prepare(
      `SELECT ${DRAFT_COLUMNS} FROM translation_chunk WHERE text_chunk_id = ? AND ${w.sql} ORDER BY draft_number DESC LIMIT 1`,
    ).bind(chunkId, ...w.binds).first<DraftRow>()
    if (row) return row
  }
  return null
}

/**
 * Insert `content` as the chunk's next draft, numbering it in the same statement (one statement is atomic), so writers
 * racing each other — a user's save, a background retranslation, an accepted suggestion — never share a draft number.
 * Draft numbers are per chunk across all streams. `parentId` defaults to the stream's current head (main's for main).
 */
export async function insertNextDraft(env: { DB: D1Database }, chunkId: number, content: string, translator: string,
  opts: { streamId?: number | null; parentId?: number | null; mergeParentId?: number | null; now?: string } = {}): Promise<number> {
  const streamId = opts.streamId ?? null
  const parentId = opts.parentId !== undefined ? opts.parentId : (await headDraft(env.DB, chunkId, [streamId]))?.id ?? null
  const now = opts.now ?? new Date().toISOString()
  const row = await env.DB.prepare(
    `INSERT INTO translation_chunk (text_chunk_id, content, translator, draft_number, date_created, date_last_modified,
       stream_id, parent_id, merge_parent_id)
     SELECT ?, ?, ?, COALESCE(MAX(draft_number), 0) + 1, ?, ?, ?, ?, ? FROM translation_chunk WHERE text_chunk_id = ?
     RETURNING draft_number`,
  )
    .bind(chunkId, content, translator, now, now, streamId, parentId, opts.mergeParentId ?? null, chunkId)
    .first<{ draft_number: number }>()
  return row!.draft_number
}

/** Whether `translator` may write to a stream: a human stream takes only its owner's (or, unowned, any person's) drafts. */
export function mayWrite(stream: TranslationStream | null, translator: string): boolean {
  if (!stream) return true
  const automated = /^(ai|mt):/.test(translator)
  if (stream.kind === 'human') return !automated && (stream.owner == null || stream.owner === translator)
  return true
}

export interface SavedDraft { draftNumber: number; created: boolean; dateLastModified: string }

/**
 * Save `content` as the passage's translation in a stream, by `translator`. `baseDraft` is the draft the edit started
 * from: the stream's own newest draft is overwritten only when it is that draft and `translator`'s own; otherwise (an
 * AI or another person's draft, a draft of the stream this one follows, an older draft being restored) it becomes a new
 * draft whose parent is the head. Callers check `mayWrite` first.
 */
export async function saveDraft(env: { DB: D1Database }, chunkId: number, content: string, translator: string,
  opts: { stream: TranslationStream | null; baseDraft?: number | null; mergeParentId?: number | null; newDraft?: boolean }): Promise<SavedDraft> {
  const streamId = opts.stream?.id ?? null
  const lineage = opts.stream ? lineageOf(opts.stream.id, await listStreams(env.DB, opts.stream.documentId)) : [null]
  const head = await headDraft(env.DB, chunkId, lineage)
  const own = head && head.stream_id === streamId ? head : null
  const now = new Date().toISOString()
  const fromOlderDraft = head != null && typeof opts.baseDraft === 'number' && opts.baseDraft !== head.draft_number
  // a merge is always a new draft (it records the other stream's draft it took text from); so is `newDraft`, for text
  // that was not written from the head (it must not replace what the head says)
  if (!own || fromOlderDraft || own.translator !== translator || opts.mergeParentId != null || opts.newDraft) {
    const draftNumber = await insertNextDraft(env, chunkId, content, translator, {
      streamId, parentId: head?.id ?? null, mergeParentId: opts.mergeParentId ?? null, now, // the date the caller is told
    })
    return { draftNumber, created: true, dateLastModified: now }
  }
  await env.DB.prepare('UPDATE translation_chunk SET content = ?, translator = ?, date_last_modified = ? WHERE id = ?')
    .bind(content, translator, now, own.id).run()
  return { draftNumber: own.draft_number, created: false, dateLastModified: now }
}
