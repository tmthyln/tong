import { describe, it, expect } from 'vitest'
import libraryRoutes, { wouldCreateFolderCycle } from './library'
import { createSqliteD1, fixtures } from '../lib/testing/sqlite-d1'

describe('wouldCreateFolderCycle', () => {
  // 1 ─ 2 ─ 3, and 4 on its own
  const folders = [
    { id: 1, parent_id: null },
    { id: 2, parent_id: 1 },
    { id: 3, parent_id: 2 },
    { id: 4, parent_id: null },
  ]

  it('rejects a folder into itself', () => {
    expect(wouldCreateFolderCycle(folders, 2, 2)).toBe(true)
  })

  it('rejects a folder into a child or deeper descendant', () => {
    expect(wouldCreateFolderCycle(folders, 1, 2)).toBe(true)
    expect(wouldCreateFolderCycle(folders, 1, 3)).toBe(true)
  })

  it('allows the root, an ancestor and an unrelated folder', () => {
    expect(wouldCreateFolderCycle(folders, 3, null)).toBe(false)
    expect(wouldCreateFolderCycle(folders, 3, 1)).toBe(false)
    expect(wouldCreateFolderCycle(folders, 1, 4)).toBe(false)
  })

  it('terminates on a pre-existing cycle that does not involve the folder', () => {
    const looped = [
      { id: 1, parent_id: 2 },
      { id: 2, parent_id: 1 },
      { id: 3, parent_id: null },
    ]
    expect(wouldCreateFolderCycle(looped, 3, 1)).toBe(false)
  })
})

function setup() {
  const { db, d1 } = createSqliteD1()
  const env = { DB: d1 } as unknown as Env
  const req = (path: string, method: string, body?: unknown) =>
    libraryRoutes.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) },
      env
    )
  const create = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await req('/folder', 'POST', { name, groupType: 'collection', ...extra })
    expect(res.status).toBe(201)
    return (await res.json<{ id: number }>()).id
  }
  const parentOf = (id: number) =>
    (db.prepare('SELECT parent_id FROM document_group WHERE id = ?').get(id) as { parent_id: number | null }).parent_id
  return { db, req, create, parentOf }
}

describe('POST /folder', () => {
  it('creates at the root by default and inside parentId when given', async () => {
    const { req, create, parentOf } = setup()
    const series = await create('Series')
    expect(parentOf(series)).toBeNull()

    const res = await req('/folder', 'POST', { name: 'Book', groupType: 'book', parentId: series })
    expect(res.status).toBe(201)
    const book = await res.json<{ id: number; parentId: number | null }>()
    expect(book.parentId).toBe(series)
    expect(parentOf(book.id)).toBe(series)

    const list = await (await req('/folder', 'GET')).json<{ folders: Array<{ id: number; parentId: number | null }> }>()
    expect(list.folders.find((f) => f.id === book.id)?.parentId).toBe(series)
  })

  it('rejects a missing or malformed parent', async () => {
    const { req, db } = setup()
    expect((await req('/folder', 'POST', { name: 'X', groupType: 'book', parentId: 999 })).status).toBe(404)
    expect((await req('/folder', 'POST', { name: 'X', groupType: 'book', parentId: 'one' })).status).toBe(400)
    expect((await req('/folder', 'POST', { name: 'X', groupType: 'book', parentId: 1.5 })).status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS n FROM document_group').get()).toEqual({ n: 0 })
  })
})

describe('PATCH /folder/:id', () => {
  it('moves a folder under another and back to the root', async () => {
    const { req, create, parentOf } = setup()
    const series = await create('Series')
    const book = await create('Book')

    expect((await req(`/folder/${book}`, 'PATCH', { parentId: series })).status).toBe(200)
    expect(parentOf(book)).toBe(series)

    expect((await req(`/folder/${book}`, 'PATCH', { parentId: null })).status).toBe(200)
    expect(parentOf(book)).toBeNull()
  })

  it('leaves the parent alone when parentId is absent', async () => {
    const { req, create, parentOf } = setup()
    const series = await create('Series')
    const book = await create('Book', { parentId: series })
    expect((await req(`/folder/${book}`, 'PATCH', { name: 'Renamed' })).status).toBe(200)
    expect(parentOf(book)).toBe(series)
  })

  it('rejects moving a folder into itself or a descendant, writing nothing', async () => {
    const { req, create, parentOf, db } = setup()
    const a = await create('A')
    const b = await create('B', { parentId: a })
    const c = await create('C', { parentId: b })

    const self = await req(`/folder/${a}`, 'PATCH', { parentId: a })
    expect(self.status).toBe(400)
    expect((await self.json<{ error: string }>()).error).toMatch(/itself or one of its subfolders/)

    // A rename riding along with a rejected move is not applied either.
    expect((await req(`/folder/${a}`, 'PATCH', { name: 'Renamed', parentId: c })).status).toBe(400)
    expect(parentOf(a)).toBeNull()
    expect((db.prepare('SELECT name FROM document_group WHERE id = ?').get(a) as { name: string }).name).toBe('A')

    // Moving a descendant up is fine.
    expect((await req(`/folder/${c}`, 'PATCH', { parentId: a })).status).toBe(200)
    expect(parentOf(c)).toBe(a)
  })

  it('rejects a missing or malformed parent', async () => {
    const { req, create } = setup()
    const a = await create('A')
    expect((await req(`/folder/${a}`, 'PATCH', { parentId: 999 })).status).toBe(404)
    expect((await req(`/folder/${a}`, 'PATCH', { parentId: '2' })).status).toBe(400)
    expect((await req('/folder/999', 'PATCH', { parentId: null })).status).toBe(404)
  })

  it('does not change documents’ knowledge scopes when a folder moves', async () => {
    const { req, create, db } = setup()
    const scopeA = fixtures.scope(db, 'A')
    const scopeB = fixtures.scope(db, 'B')
    const shelfA = await create('Shelf A', { knowledgeScopeId: scopeA })
    const shelfB = await create('Shelf B', { knowledgeScopeId: scopeB })
    const book = await create('Book', { parentId: shelfA })
    const scoped = fixtures.document(db, scopeA)
    const unscoped = fixtures.document(db, null)
    db.prepare('UPDATE document SET parent_id = ? WHERE id IN (?, ?)').run(book, scoped, unscoped)

    expect((await req(`/folder/${book}`, 'PATCH', { parentId: shelfB })).status).toBe(200)
    const scopes = db.prepare('SELECT id, knowledge_scope_id FROM document ORDER BY id').all()
    expect(scopes).toEqual([
      { id: scoped, knowledge_scope_id: scopeA },
      { id: unscoped, knowledge_scope_id: null },
    ])
  })
})
