/**
 * The live room's logic on the real schema (node:sqlite): loading a stream's passages, checkpointing edits as drafts by
 * their author, bringing in drafts written elsewhere, restoring, and practice-stream rules.
 */
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { createSqliteD1, fixtures } from '../testing/sqlite-d1'
import { createStream } from '../drafts'
import { RoomCore, ROOM_ORIGIN, parseRoomName, roomName } from './room-core'

function setup() {
  const { db, d1 } = createSqliteD1()
  const env = { DB: d1 }
  const docId = fixtures.document(db)
  const c1 = fixtures.chunk(db, docId, 0, '你好')
  const c2 = fixtures.chunk(db, docId, 1, '再见')
  const addDraft = (chunkId: number, n: number, content: string, translator: string, streamId: number | null = null) =>
    db.prepare(
      `INSERT INTO translation_chunk (text_chunk_id, draft_number, content, translator, date_created, date_last_modified, stream_id)
       VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01', ?)`,
    ).run(chunkId, n, content, translator, streamId)
  const drafts = (chunkId: number) =>
    db.prepare('SELECT draft_number, content, translator, stream_id FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number')
      .all(chunkId) as Array<{ draft_number: number; content: string; translator: string; stream_id: number | null }>
  /** A room whose connection origins are user ids (strings pass straight through as authors). */
  const room = (streamId: number | null = null, doc?: Y.Doc) => new RoomCore(env, docId, streamId, doc)
  return { db, env, docId, c1, c2, addDraft, drafts, room }
}

/** Type into a passage as a user (a string origin is taken as the author). */
function typeInto(r: RoomCore, chunkId: number, text: string, author = 'user:alice') {
  const cur = r.passageText(chunkId)!
  r.setPassage(chunkId, cur + text, author)
}

describe('room names', () => {
  it('round-trip', () => {
    expect(parseRoomName(roomName(5, null))).toEqual({ documentId: 5, streamId: null })
    expect(parseRoomName(roomName(5, 9))).toEqual({ documentId: 5, streamId: 9 })
    expect(parseRoomName('nope')).toBeNull()
  })
})

describe('RoomCore', () => {
  it('loads each passage’s head behind its marker', async () => {
    const { addDraft, c1, c2, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const r = room()
    await r.load()
    expect(r.text.toString()).toBe(`<!--seg:${c1}-->\nHello\n<!--seg:${c2}-->\n`)
    expect(r.boundariesOk()).toBe(true)
  })

  it('checkpoints an edited passage as a draft by its author, then amends that draft', async () => {
    const { addDraft, drafts, c1, c2, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const r = room()
    await r.load()
    typeInto(r, c1, ' there')
    const [ev] = await r.checkpoint()
    expect(ev).toMatchObject({ chunkId: c1, draftNumber: 2, translator: 'user:alice', created: true, content: 'Hello there' })
    typeInto(r, c1, '!')
    const [ev2] = await r.checkpoint()
    expect(ev2).toMatchObject({ draftNumber: 2, created: false })
    expect(drafts(c1).map((d) => [d.draft_number, d.content, d.translator])).toEqual([[1, 'Hello', 'ai:gemma4'], [2, 'Hello there!', 'user:alice']])
    expect(drafts(c2)).toEqual([]) // untouched passages are not saved
    expect(await r.checkpoint()).toEqual([]) // nothing new
  })

  it('does not save text typed and undone, nor changes made by the room itself', async () => {
    const { addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const r = room()
    await r.load()
    typeInto(r, c1, 'x')
    r.setPassage(c1, 'Hello', 'user:alice')
    r.setPassage(c1, 'Hello', ROOM_ORIGIN)
    expect(await r.checkpoint()).toEqual([])
    expect(drafts(c1)).toHaveLength(1)
  })

  it('brings in a draft written elsewhere, unless the passage has unsaved edits (then saves them on top)', async () => {
    const { addDraft, drafts, c1, c2, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    addDraft(c2, 1, 'Bye', 'ai:gemma4')
    const r = room()
    await r.load()
    typeInto(r, c2, ' now') // unsaved
    addDraft(c1, 2, 'Hello (retranslated)', 'ai:gemma4')
    addDraft(c2, 2, 'Goodbye', 'ai:gemma4')
    const events = await r.syncFromD1()
    expect(events.map((e) => [e.chunkId, e.draftNumber, e.source])).toEqual([[c1, 2, 'd1'], [c2, 2, 'd1']])
    expect(r.passageText(c1)).toBe('Hello (retranslated)')
    expect(r.passageText(c2)).toBe('Bye now') // the user's edit stays
    await r.checkpoint()
    expect(drafts(c2).at(-1)).toMatchObject({ draft_number: 3, content: 'Bye now', translator: 'user:alice' })
    expect(drafts(c1)).toHaveLength(2) // the brought-in text is not saved again
  })

  it('restores an earlier draft as a new draft', async () => {
    const { addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'First', 'ai:gemma4')
    addDraft(c1, 2, 'Second', 'user:alice')
    const r = room()
    await r.load()
    const { events } = await r.restore(c1, 1, 'user:alice')
    expect(events.at(-1)).toMatchObject({ draftNumber: 3, created: true, content: 'First' })
    expect(r.passageText(c1)).toBe('First')
    expect(drafts(c1).map((d) => d.content)).toEqual(['First', 'Second', 'First'])
  })

  it('reloads from a stored state without duplicating text, and catches up with D1', async () => {
    const { addDraft, c1, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const a = room()
    await a.load()
    const stored = { update: Y.encodeStateAsUpdate(a.doc), snapshot: a.snapshot() }
    // a client still holding the old document merges with the reloaded room
    const client = new Y.Doc()
    Y.applyUpdate(client, stored.update)
    addDraft(c1, 2, 'Hello again', 'ai:gemma4')
    const b = room()
    await b.load(stored)
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(client))
    expect(b.passageText(c1)).toBe('Hello again')
    expect(b.boundariesOk()).toBe(true)
  })

  it('in a practice stream, saves the owner’s edits to the stream and never anyone else’s', async () => {
    const { env, docId, addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'AI text', 'ai:gemma4')
    const s = await createStream(env.DB, { documentId: docId, name: 'Mine', kind: 'human', owner: 'user:alice', forkedFrom: null, startsEmpty: true })
    const r = room(s.id)
    await r.load()
    expect(r.passageText(c1)).toBe('') // starts empty
    typeInto(r, c1, 'my try')
    typeInto(r, c1, ' (bob)', 'user:bob')
    expect((await r.checkpoint()).map((e) => [e.content, e.translator])).toEqual([['my try', 'user:alice']]) // bob's part is not
    typeInto(r, c1, '.', 'user:alice')
    await r.checkpoint()
    expect(drafts(c1).at(-1)).toMatchObject({ content: 'my try (bob).', translator: 'user:alice', stream_id: s.id })
    expect(drafts(c1)[0]).toMatchObject({ content: 'AI text', stream_id: null })
  })
})

describe('accepted suggestion text', () => {
  it('is saved as the agent’s draft, after the user’s pending edit is saved as theirs', async () => {
    const { addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'He scaled the cliff.', 'ai:gemma4')
    const r = room()
    await r.load()
    r.setPassage(c1, 'He scaled the cliff!', 'user:alice')
    const { ok, events } = await r.applyAs(c1, 'He scaled the cliff!', 'He climbed the cliff!', 'ai:agent')
    expect(ok).toBe(true)
    expect(events.map((e) => [e.draftNumber, e.translator])).toEqual([[2, 'user:alice'], [3, 'ai:agent']])
    expect(drafts(c1).map((d) => [d.content, d.translator])).toEqual([
      ['He scaled the cliff.', 'ai:gemma4'], ['He scaled the cliff!', 'user:alice'], ['He climbed the cliff!', 'ai:agent'],
    ])
  })

  it('is not applied when the passage changed since it was reviewed', async () => {
    const { addDraft, c1, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const r = room()
    await r.load()
    expect(await r.applyAs(c1, 'Hello there', 'Hi there', 'ai:agent')).toEqual({ ok: false, events: [] })
    expect(r.passageText(c1)).toBe('Hello')
  })
})

describe('merging from another stream', () => {
  it('takes text from main into a practice stream as the user’s draft, recording main’s draft', async () => {
    const { env, db, docId, addDraft, c1, room } = setup()
    addDraft(c1, 1, 'AI text', 'ai:gemma4')
    const mainId = (db.prepare('SELECT id FROM translation_chunk WHERE text_chunk_id = ? AND draft_number = 1').get(c1) as { id: number }).id
    const s = await createStream(env.DB, { documentId: docId, name: 'Mine', kind: 'human', owner: 'user:alice', forkedFrom: null, startsEmpty: true })
    const r = room(s.id)
    await r.load()
    r.setPassage(c1, 'my try', 'user:alice')
    const { events } = await r.merge(c1, 'my try', 'my try, with AI text', 'user:alice', mainId)
    expect(events.map((e) => [e.translator, e.content])).toEqual([['user:alice', 'my try'], ['user:alice', 'my try, with AI text']])
    const last = db.prepare('SELECT content, stream_id, merge_parent_id FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number DESC LIMIT 1').get(c1)
    expect(last).toMatchObject({ content: 'my try, with AI text', stream_id: s.id, merge_parent_id: mainId })
    expect(r.passageText(c1)).toBe('my try, with AI text')
    expect(await r.merge(c1, 'stale', 'x', 'user:bob', mainId)).toEqual({ ok: false, events: [] })
  })
})

describe('nothing typed is lost or credited to someone else', () => {
  /** A room whose next D1 write waits for `release`. */
  function slowWrites(env: { DB: D1Database }) {
    let gate: Promise<void> | null = null
    let release = () => {}
    const prepare = env.DB.prepare.bind(env.DB)
    env.DB.prepare = ((sql: string) => {
      const st = prepare(sql)
      if (!gate || !/^\s*(INSERT|UPDATE)/.test(sql)) return st
      const wait = gate
      const bind = st.bind.bind(st)
      st.bind = (...a: unknown[]) => {
        const b = bind(...a)
        const first = b.first.bind(b), run = b.run.bind(b)
        b.first = (async (...x: []) => { await wait; return first(...x) }) as typeof b.first
        b.run = (async () => { await wait; return run() }) as typeof b.run
        return b
      }
      return st
    }) as typeof env.DB.prepare
    return { hold: () => { gate = new Promise((r) => { release = () => { gate = null; r() } }) }, release: () => release() }
  }
  const tick = () => new Promise((r) => setTimeout(r, 5))

  it('keeps pending edits and their author through a restart', async () => {
    const { addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const a = room()
    await a.load()
    typeInto(a, c1, ' from Alice')
    const b = room()
    await b.load({ update: Y.encodeStateAsUpdate(a.doc), snapshot: a.snapshot() })
    await b.checkpoint()
    expect(drafts(c1).map((d) => [d.content, d.translator])).toEqual([['Hello', 'ai:gemma4'], ['Hello from Alice', 'user:alice']])
  })

  it('saves each author’s version when a passage changes hands between checkpoints', async () => {
    const { drafts, c1, room } = setup()
    const r = room()
    await r.load()
    typeInto(r, c1, 'Alice wrote this')
    typeInto(r, c1, '.', 'user:bob')
    await r.checkpoint()
    expect(drafts(c1).map((d) => [d.content, d.translator])).toEqual([['Alice wrote this', 'user:alice'], ['Alice wrote this.', 'user:bob']])
  })

  it('never overwrites a draft that arrived under unsaved edits, even the same person’s', async () => {
    const { db, addDraft, drafts, c1, room } = setup()
    addDraft(c1, 1, 'Old', 'user:alice')
    const r = room()
    await r.load()
    typeInto(r, c1, ' text')
    db.prepare('UPDATE translation_chunk SET content = ? WHERE text_chunk_id = ?').run('A paragraph saved through the API', c1)
    await r.syncFromD1()
    await r.checkpoint()
    expect(drafts(c1).map((d) => d.content)).toEqual(['A paragraph saved through the API', 'Old text'])
  })

  it('keeps typing that arrives while a merge, a restore or an accepted suggestion is being saved', async () => {
    for (const how of ['merge', 'restore', 'apply'] as const) {
      const { env, db, addDraft, drafts, c1, room } = setup()
      addDraft(c1, 1, 'First', 'ai:gemma4')
      addDraft(c1, 2, 'Second', 'user:alice')
      const id = (db.prepare('SELECT id FROM translation_chunk WHERE draft_number = 1').get() as { id: number }).id
      const slow = slowWrites(env)
      const r = room()
      await r.load()
      slow.hold()
      const done = how === 'merge' ? r.merge(c1, 'Second', 'First', 'user:alice', id)
        : how === 'restore' ? r.restore(c1, 1, 'user:alice') : r.applyAs(c1, 'Second', 'First', 'ai:agent')
      await tick()
      typeInto(r, c1, ' and Bob', 'user:bob')
      slow.release()
      expect((await done).ok).toBe(true)
      await r.checkpoint()
      expect(r.passageText(c1)).toBe('First and Bob')
      expect(drafts(c1).at(-1)).toMatchObject({ content: 'First and Bob', translator: 'user:bob' })
    }
  })

  it('says so when a suggestion could not be applied because the passage changed meanwhile', async () => {
    const { env, c1, drafts, room } = setup()
    const slow = slowWrites(env)
    const r = room()
    await r.load()
    typeInto(r, c1, 'Hello')
    slow.hold()
    const done = r.applyAs(c1, 'Hello', 'Hi', 'ai:agent')
    await tick()
    typeInto(r, c1, '!')
    slow.release()
    const res = await done
    expect(res.ok).toBe(false)
    expect(res.events.map((e) => e.content)).toEqual(['Hello']) // the pending edit was saved all the same
    expect(r.passageText(c1)).toBe('Hello!')
    expect(drafts(c1).some((d) => d.translator === 'ai:agent')).toBe(false)
  })

  it('a sync during a save does not bring the older draft back', async () => {
    const { env, addDraft, c1, room } = setup()
    addDraft(c1, 1, 'Hello', 'ai:gemma4')
    const slow = slowWrites(env)
    const r = room()
    await r.load()
    typeInto(r, c1, ' edited')
    slow.hold()
    const saving = r.checkpoint()
    const syncing = r.syncFromD1()
    await tick()
    slow.release()
    await Promise.all([saving, syncing])
    expect(r.passageText(c1)).toBe('Hello edited')
  })

  it('refuses passages of another document', async () => {
    const { db, addDraft, room } = setup()
    const other = fixtures.chunk(db, fixtures.document(db), 0, '别的')
    addDraft(other, 1, 'Other', 'ai:gemma4')
    const r = room()
    await r.load()
    expect(await r.restore(other, 1, 'user:alice')).toEqual({ ok: false, events: [] })
    expect(db.prepare('SELECT COUNT(*) AS n FROM translation_chunk WHERE text_chunk_id = ?').get(other)).toEqual({ n: 1 })
  })
})
