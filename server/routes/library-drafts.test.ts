import { describe, it, expect } from 'vitest'
import libraryRoutes, { type DraftMeta } from './library'
import { createSqliteD1, fixtures } from '../lib/testing/sqlite-d1'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext

function setup() {
  const { db, d1 } = createSqliteD1()
  const lexicon = { markLearnedBulk: async () => {} }
  const env = { DB: d1, LEXICON: { idFromName: () => 'x', get: () => lexicon } } as unknown as Env
  const docId = fixtures.document(db)
  const chunkId = fixtures.chunk(db, docId, 0, '你好')
  const addDraft = (n: number, content: string, translator: string) =>
    db.prepare(
      `INSERT INTO translation_chunk (text_chunk_id, draft_number, content, translator, date_created, date_last_modified)
       VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01')`,
    ).run(chunkId, n, content, translator)
  const req = (path: string, method = 'GET', body?: unknown, user = 'user:alice') =>
    libraryRoutes.request(
      path,
      { method, headers: { 'content-type': 'application/json', cookie: `session=${user}` }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
      ctx,
    )
  const drafts = () =>
    db.prepare('SELECT draft_number, content, translator FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number').all(chunkId) as
      Array<{ draft_number: number; content: string; translator: string }>
  return { req, addDraft, drafts, chunkId }
}

describe('GET /chunk/:id/drafts', () => {
  it('lists every draft with who wrote it and a preview, plus the latest content', async () => {
    const { req, addDraft, chunkId } = setup()
    addDraft(1, 'Hello there', 'ai:gemma4')
    addDraft(2, 'Hi', 'user:alice')
    const res = await req(`/chunk/${chunkId}/drafts`)
    const body = await res.json<{ drafts: DraftMeta[]; latest: { draftNumber: number; content: string } }>()
    expect(body.drafts.map((d) => [d.draftNumber, d.translator, d.preview])).toEqual([[1, 'ai:gemma4', 'Hello there'], [2, 'user:alice', 'Hi']])
    expect(body.latest).toMatchObject({ draftNumber: 2, content: 'Hi' })
  })
})

describe('PUT /chunk/:id/translation', () => {
  it('overwrites the user’s own latest draft when editing it', async () => {
    const { req, addDraft, drafts, chunkId } = setup()
    addDraft(1, 'MT', 'ai:gemma4')
    addDraft(2, 'mine', 'user:alice')
    const res = await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'mine, edited', baseDraft: 2 })
    expect(await res.json()).toMatchObject({ draftNumber: 2, created: false })
    expect(drafts().map((d) => d.content)).toEqual(['MT', 'mine, edited'])
  })

  it('keeps the user’s latest draft when an older draft is edited: the edit becomes a new draft', async () => {
    const { req, addDraft, drafts, chunkId } = setup()
    addDraft(1, 'MT', 'ai:gemma4')
    addDraft(2, 'mine', 'user:alice')
    const res = await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'MT, edited', baseDraft: 1 })
    expect(await res.json()).toMatchObject({ draftNumber: 3, created: true })
    expect(drafts().map((d) => d.content)).toEqual(['MT', 'mine', 'MT, edited'])
  })

  it('starts a new draft over an AI draft or another person’s draft', async () => {
    const { req, addDraft, drafts, chunkId } = setup()
    addDraft(1, 'MT', 'ai:gemma4')
    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'bob', baseDraft: 1 }, 'user:bob')
    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'alice', baseDraft: 2 })
    expect(drafts().map((d) => [d.content, d.translator])).toEqual([['MT', 'ai:gemma4'], ['bob', 'user:bob'], ['alice', 'user:alice']])
  })

  it('still accepts a save without baseDraft (older clients)', async () => {
    const { req, addDraft, drafts, chunkId } = setup()
    addDraft(1, 'mine', 'user:alice')
    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'mine 2' })
    expect(drafts().map((d) => d.content)).toEqual(['mine 2'])
  })
})
