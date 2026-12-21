import { describe, it, expect } from 'vitest'
import libraryRoutes, { type DraftMeta } from './library'
import { createSqliteD1, fixtures } from '../lib/testing/sqlite-d1'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext

function setup() {
  const { db, d1 } = createSqliteD1()
  const lexicon = { markLearnedBulk: async () => {} }
  const env = { DB: d1, LEXICON: { idFromName: () => 'x', get: () => lexicon }, DOCUMENTS: { get: async () => ({ text: async () => '你好' }) } } as unknown as Env
  const docId = fixtures.document(db)
  const chunkId = fixtures.chunk(db, docId, 0, '你好')
  const addDraft = (n: number, content: string, translator: string) =>
    db.prepare(
      `INSERT INTO translation_chunk (text_chunk_id, draft_number, content, translator, date_created, date_last_modified, parent_id)
       VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01',
               (SELECT id FROM translation_chunk WHERE text_chunk_id = ? AND draft_number < ? ORDER BY draft_number DESC LIMIT 1))`,
    ).run(chunkId, n, content, translator, chunkId, n)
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
  return { req, addDraft, drafts, chunkId, docId, db }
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

describe('translation streams', () => {
  type StreamJson = { id: number; name: string; kind: string; owner: string | null; startsEmpty: boolean }
  const docIdOf = async (req: ReturnType<typeof setup>['req'], chunkId: number) => {
    const res = await req(`/chunk/${chunkId}/drafts`)
    expect(res.status).toBe(200)
    return 1 // fixtures.document's first id
  }

  it('creates a practice stream that starts empty and takes only its owner’s drafts', async () => {
    const { req, addDraft, chunkId } = setup()
    addDraft(1, 'AI text', 'ai:gemma4')
    const docId = await docIdOf(req, chunkId)
    const created = await req(`/document/${docId}/streams`, 'POST', { name: 'Mine', kind: 'human' })
    expect(created.status).toBe(201)
    const stream = await created.json<StreamJson>()
    expect(stream).toMatchObject({ name: 'Mine', kind: 'human', owner: 'user:alice', startsEmpty: true })

    // empty: the AI's draft on main is not part of it
    const empty = await req(`/chunk/${chunkId}/drafts?stream=${stream.id}`)
    expect(await empty.json()).toEqual({ drafts: [], latest: null })

    const put = await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'my practice', baseDraft: null, streamId: stream.id })
    expect(await put.json()).toMatchObject({ draftNumber: 2, created: true })
    const again = await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'my practice, edited', baseDraft: 2, streamId: stream.id })
    expect(await again.json()).toMatchObject({ draftNumber: 2, created: false })

    const inStream = await (await req(`/chunk/${chunkId}/drafts?stream=${stream.id}`)).json<{ drafts: DraftMeta[]; latest: { content: string } }>()
    expect(inStream.drafts.map((d) => [d.draftNumber, d.streamId, d.parentId])).toEqual([[2, stream.id, null]])
    expect(inStream.latest.content).toBe('my practice, edited')
    // main is untouched
    const main = await (await req(`/chunk/${chunkId}/drafts`)).json<{ drafts: DraftMeta[]; latest: { content: string } }>()
    expect(main.latest.content).toBe('AI text')
    expect(main.drafts.map((d) => d.draftNumber)).toEqual([1])

    // someone else may not write to it
    const bob = await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'bob', streamId: stream.id }, 'user:bob')
    expect(bob.status).toBe(403)
  })

  it('a stream started from main follows it until a passage is written, then branches off it', async () => {
    const { req, addDraft, chunkId } = setup()
    addDraft(1, 'MT', 'mt:m2m100')
    addDraft(2, 'AI', 'ai:gemma4')
    const docId = await docIdOf(req, chunkId)
    const stream = await (await req(`/document/${docId}/streams`, 'POST', { name: 'Alt', kind: 'human', from: 'main' })).json<StreamJson>()

    const before = await (await req(`/chunk/${chunkId}/drafts?stream=${stream.id}`)).json<{ drafts: DraftMeta[]; latest: { content: string } }>()
    expect(before.latest.content).toBe('AI')

    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'branch', baseDraft: 2, streamId: stream.id })
    // main moves on after the branch
    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'main edit', baseDraft: 2 })

    const branch = await (await req(`/chunk/${chunkId}/drafts?stream=${stream.id}`)).json<{ drafts: DraftMeta[]; latest: { content: string } }>()
    expect(branch.latest.content).toBe('branch')
    // its history: what it branched from, then its own draft — not main's later edit
    expect(branch.drafts.map((d) => d.draftNumber)).toEqual([1, 2, 3])
    const [, ai, own] = branch.drafts
    expect(own!.parentId).toBe(ai!.id)

    const main = await (await req(`/chunk/${chunkId}/drafts`)).json<{ drafts: DraftMeta[]; latest: { content: string } }>()
    expect(main.latest.content).toBe('main edit')
    expect(main.drafts.map((d) => d.draftNumber)).toEqual([1, 2, 4])
    expect(main.drafts[2]!.parentId).toBe(ai!.id)
  })

  it('shows a stream’s heads in the document', async () => {
    const { req, addDraft, chunkId } = setup()
    addDraft(1, 'AI', 'ai:gemma4')
    const docId = await docIdOf(req, chunkId)
    const stream = await (await req(`/document/${docId}/streams`, 'POST', { name: 'Mine', kind: 'human' })).json<StreamJson>()
    await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'mine', streamId: stream.id })
    type DocJson = { chunks: Array<{ translation: string | null; availableTranslationDrafts: number[] }>; translationStream: StreamJson | null }
    const inStream = await (await req(`/document/${docId}?stream=${stream.id}`)).json<DocJson>()
    expect(inStream.translationStream?.id).toBe(stream.id)
    expect(inStream.chunks[0]).toMatchObject({ translation: 'mine', availableTranslationDrafts: [2] })
    const main = await (await req(`/document/${docId}`)).json<DocJson>()
    expect(main.translationStream).toBeNull()
    expect(main.chunks[0]).toMatchObject({ translation: 'AI', availableTranslationDrafts: [1] })
    expect((await req(`/document/${docId}?stream=999`)).status).toBe(404)
    expect((await req(`/document/${docId}/streams`)).status).toBe(200)
  })

  it('refuses a duplicate or reserved stream name', async () => {
    const { req, chunkId } = setup()
    const docId = await docIdOf(req, chunkId)
    expect((await req(`/document/${docId}/streams`, 'POST', { name: 'Mine', kind: 'human' })).status).toBe(201)
    expect((await req(`/document/${docId}/streams`, 'POST', { name: 'mine', kind: 'ai' })).status).toBe(409)
    expect((await req(`/document/${docId}/streams`, 'POST', { name: 'Main', kind: 'human' })).status).toBe(400)
  })
})

describe('GET /document/:id/changes', () => {
  interface Changes { drafts: Record<string, string>; alignments: Record<string, string>; content: string; runs: Array<{ kind: string; status: string }> }

  it('reports the current draft as the document does, and changes with every kind of background work', async () => {
    const { req, addDraft, chunkId, db, docId } = setup()
    const changes = async () => (await (await req(`/document/${docId}/changes`)).json()) as Changes
    const empty = await changes()
    expect(empty).toMatchObject({ drafts: {}, alignments: {}, runs: [] })

    addDraft(-1, 'mt', 'mt:m2m100')
    addDraft(1, 'one', 'ai:gemma4')
    const doc = (await (await req(`/document/${docId}`)).json()) as { chunks: Array<{ translationDraftNumber: number; translationDateLastModified: string }> }
    const c = doc.chunks[0]!
    expect((await changes()).drafts).toEqual({ [chunkId]: `${c.translationDraftNumber}@${c.translationDateLastModified}` })

    const put = (await (await req(`/chunk/${chunkId}/translation`, 'PUT', { content: 'mine', baseDraft: 1 })).json()) as { draftNumber: number; dateLastModified: string }
    expect((await changes()).drafts).toEqual({ [chunkId]: `${put.draftNumber}@${put.dateLastModified}` }) // what the page was told

    db.prepare("INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created, classification) VALUES (?, 'm', 's', 't', '{}', 'x', '{}')").run(chunkId)
    const aligned = (await changes()).alignments[chunkId]
    db.prepare(`UPDATE chunk_alignment SET classification = '{"judged":{"at":"now"}}'`).run()
    expect((await changes()).alignments[chunkId]).not.toBe(aligned)

    db.prepare("INSERT INTO extracted_entity (source_chunk_id, entity_type, extracted_text, scope) VALUES (?, 'PERSON', '唐三', 'chunk')").run(chunkId)
    expect((await changes()).content).not.toBe(empty.content)
  })

  it('gives the latest run of each kind, and does not call a dead one running', async () => {
    const { req, db, docId } = setup()
    const run = (kind: string, status: string, started: string) =>
      db.prepare("INSERT INTO document_enrichment_run (document_id, kind, status, params_json, ontology_json, started_at) VALUES (?, ?, ?, '{}', '[]', ?)").run(docId, kind, status, started)
    run('alignment', 'failed', '2026-01-01T00:00:00Z')
    run('alignment', 'in_progress', new Date().toISOString())
    run('chunk_embedding', 'in_progress', '2026-01-01T00:00:00Z')
    const { runs } = (await (await req(`/document/${docId}/changes`)).json()) as Changes
    expect(runs).toEqual([{ kind: 'alignment', status: 'in_progress' }, { kind: 'chunk_embedding', status: 'stale' }])
  })
})
