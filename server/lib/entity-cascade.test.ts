/**
 * Foreign-key cascades on extracted_entity must stay inside one document.
 *
 * Entities nest chunk mention → document entity → scope entity through
 * parent_id (ON DELETE CASCADE), and scope entities belong to a knowledge scope
 * (knowledge_scope_id, ON DELETE CASCADE). Deleting a scope, a document or one
 * entity must not reach through a scope entity into other documents' extraction.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSqliteD1, fixtures } from './testing/sqlite-d1'
import { promoteDocumentToScope, promoteDocumentRelationshipsToScope } from './scope-promotion'
import { deleteEntityCascade } from './agent/entities'
import knowledgeScopeRoutes from '../routes/knowledge-scope'
import type { KbEntity, LinkQuery } from './extraction/resolve'

const linkSameLabel = async (queries: LinkQuery[], kb: KbEntity[]) =>
  new Map(queries.map((q) => [q.id, kb.find((e) => e.label === q.label)?.id ?? null] as const))

/**
 * Documents in a scope, each with 唐三 and 小舞 mentioned in one chunk, grouped
 * into document entities, a chunk relationship between the two mentions and a
 * document relationship between the two document entities; then promoted, so
 * both names have a scope entity (minted by the first document promoted) and a
 * scope-scope relationship.
 */
async function seed(nDocs = 3, scopeParent: number | null = null) {
  const { db, d1 } = createSqliteD1()
  const env = { DB: d1, AI: { run: vi.fn() } } as unknown as Env
  const scope = Number(db.prepare('INSERT INTO knowledge_scope (name, parent_id) VALUES (?, ?)').run('斗罗大陆', scopeParent).lastInsertRowid)
  const docs: number[] = []
  const addDocs = async (scopeId: number, n: number) => {
    const ids: number[] = []
    for (let i = 0; i < n; i++) {
      const docId = fixtures.document(db, scopeId)
      const chunk = fixtures.chunk(db, docId, 0, '唐三看着小舞。唐三笑了。')
      const docEntity = (label: string, type: string) => {
        const id = Number(db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, ?, ?, 'document')`).run(docId, type, label).lastInsertRowid)
        const mentions = fixtures.mentions(db, docId, chunk, label, type)
        for (const m of mentions) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, m)
        return { id, mentions }
      }
      const t = docEntity('唐三', 'PERSON')
      const x = docEntity('小舞', 'PERSON')
      db.prepare(`INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, scope) VALUES (?, ?, ?, 'KNOWS', 'chunk')`).run(docId, t.mentions[0], x.mentions[0])
      db.prepare(`INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, scope) VALUES (?, ?, ?, 'KNOWS', 'document')`).run(docId, t.id, x.id)
      ids.push(docId)
    }
    for (const docId of ids) {
      await promoteDocumentToScope(docId, scopeId, env, { link: linkSameLabel })
      await promoteDocumentRelationshipsToScope(docId, scopeId, env)
    }
    return ids
  }
  docs.push(...(await addDocs(scope, nDocs)))

  const count = (sql: string, ...p: Array<number | string>) => (db.prepare(sql).get(...p) as { n: number }).n
  /** Rows of one document's own extraction (chunk + document entities, chunk + document relationships). */
  const extraction = (docId: number) => ({
    chunkEntities: count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE source_document_id = ? AND scope = 'chunk'`, docId),
    documentEntities: count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE source_document_id = ? AND scope = 'document'`, docId),
    chunkRelationships: count(`SELECT COUNT(*) AS n FROM extracted_relationship WHERE source_document_id = ? AND scope = 'chunk'`, docId),
    documentRelationships: count(`SELECT COUNT(*) AS n FROM extracted_relationship WHERE source_document_id = ? AND scope = 'document'`, docId),
  })
  const scopeEntities = (scopeId = scope) =>
    db.prepare(`SELECT id, label, source_document_id FROM extracted_entity WHERE scope = 'scope' AND knowledge_scope_id = ? ORDER BY label`).all(scopeId) as Array<{ id: number; label: string; source_document_id: number | null }>
  return { db, d1, env, scope, docs, addDocs, count, extraction, scopeEntities }
}

const FULL = { chunkEntities: 3, documentEntities: 2, chunkRelationships: 1, documentRelationships: 1 }

describe('scope promotion', () => {
  it('mints scope entities that belong to no document', async () => {
    const s = await seed()
    const ses = s.scopeEntities()
    expect(ses.map((e) => e.label)).toEqual(['唐三', '小舞'])
    expect(ses.every((e) => e.source_document_id === null)).toBe(true)
    // Every document entity is a member.
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'document' AND parent_id IS NULL`)).toBe(0)
  })
})

describe('DELETE /api/knowledge-scope/:id', () => {
  const del = (env: Env, id: number) =>
    knowledgeScopeRoutes.request(`/${id}`, { method: 'DELETE', headers: { cookie: 'session=user:alice' } }, env)

  it('detaches documents and drops scope entities without touching document extraction', async () => {
    const s = await seed()
    expect((await del(s.env, s.scope)).status).toBe(204)
    for (const d of s.docs) expect(s.extraction(d)).toEqual(FULL)
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'scope'`)).toBe(0)
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_relationship WHERE scope = 'scope'`)).toBe(0)
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'document' AND parent_id IS NOT NULL`)).toBe(0)
    expect(s.count('SELECT COUNT(*) AS n FROM document WHERE knowledge_scope_id IS NOT NULL')).toBe(0)
    expect(s.count('SELECT COUNT(*) AS n FROM knowledge_scope')).toBe(0)
  })

  it('also spares the documents of child scopes it cascades to', async () => {
    const s = await seed()
    const child = Number(s.db.prepare('INSERT INTO knowledge_scope (name, parent_id) VALUES (?, ?)').run('child', s.scope).lastInsertRowid)
    const childDocs = await s.addDocs(child, 2)
    expect(s.scopeEntities(child)).toHaveLength(2)
    expect((await del(s.env, s.scope)).status).toBe(204)
    for (const d of [...s.docs, ...childDocs]) expect(s.extraction(d)).toEqual(FULL)
    expect(s.count('SELECT COUNT(*) AS n FROM knowledge_scope')).toBe(0)
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'scope'`)).toBe(0)
  })

  it('deleting a child scope leaves the parent scope alone', async () => {
    const s = await seed()
    const child = Number(s.db.prepare('INSERT INTO knowledge_scope (name, parent_id) VALUES (?, ?)').run('child', s.scope).lastInsertRowid)
    const childDocs = await s.addDocs(child, 2)
    expect((await del(s.env, child)).status).toBe(204)
    for (const d of [...s.docs, ...childDocs]) expect(s.extraction(d)).toEqual(FULL)
    expect(s.scopeEntities()).toHaveLength(2)
    expect(s.scopeEntities(child)).toHaveLength(0)
  })
})

describe('deleting a document', () => {
  it('keeps other documents\' extraction and their scope entities', async () => {
    const s = await seed()
    // The first document promoted minted the scope entities.
    s.db.prepare('DELETE FROM document WHERE id = ?').run(s.docs[0])
    expect(s.extraction(s.docs[1])).toEqual(FULL)
    expect(s.extraction(s.docs[2])).toEqual(FULL)
    expect(s.extraction(s.docs[0])).toEqual({ chunkEntities: 0, documentEntities: 0, chunkRelationships: 0, documentRelationships: 0 })
    const ses = s.scopeEntities()
    expect(ses).toHaveLength(2)
    expect(s.count(`SELECT COUNT(*) AS n FROM extracted_entity WHERE scope = 'document' AND parent_id IS NULL`)).toBe(0)
  })

  it('drops a scope entity once its last member document is gone', async () => {
    const s = await seed(2)
    s.db.prepare('DELETE FROM document WHERE id = ?').run(s.docs[0])
    expect(s.scopeEntities()).toHaveLength(2)
    s.db.prepare('DELETE FROM document WHERE id = ?').run(s.docs[1])
    expect(s.scopeEntities()).toHaveLength(0)
  })
})

describe('deleteEntityCascade', () => {
  it('deletes a document entity in its own document only', async () => {
    const s = await seed()
    const docEntity = (s.db.prepare(`SELECT id FROM extracted_entity WHERE source_document_id = ? AND scope = 'document' AND label = '唐三'`).get(s.docs[0]) as { id: number }).id
    expect(await deleteEntityCascade(s.env, docEntity)).toEqual({ ok: true })
    expect(s.extraction(s.docs[0])).toEqual({ chunkEntities: 1, documentEntities: 1, chunkRelationships: 0, documentRelationships: 0 })
    expect(s.extraction(s.docs[1])).toEqual(FULL)
    expect(s.extraction(s.docs[2])).toEqual(FULL)
    expect(s.scopeEntities()).toHaveLength(2)
  })

  it('deletes a chunk mention\'s document entity in its own document only', async () => {
    const s = await seed()
    const mention = (s.db.prepare(`SELECT id FROM extracted_entity WHERE source_document_id = ? AND scope = 'chunk' AND extracted_text = '小舞'`).get(s.docs[2]) as { id: number }).id
    expect(await deleteEntityCascade(s.env, mention)).toEqual({ ok: true })
    expect(s.extraction(s.docs[2])).toEqual({ chunkEntities: 2, documentEntities: 1, chunkRelationships: 0, documentRelationships: 0 })
    expect(s.extraction(s.docs[0])).toEqual(FULL)
    expect(s.extraction(s.docs[1])).toEqual(FULL)
  })

  it('refuses a scope entity', async () => {
    const s = await seed()
    const [se] = s.scopeEntities()
    expect(await deleteEntityCascade(s.env, se.id)).toMatchObject({ ok: false, status: 400 })
    for (const d of s.docs) expect(s.extraction(d)).toEqual(FULL)
  })
})

describe('migration 0029', () => {
  it('detaches existing scope entities from their trigger document', async () => {
    const s = await seed()
    // As promotion stored them before the fix.
    s.db.prepare(`UPDATE extracted_entity SET source_document_id = ? WHERE scope = 'scope'`).run(s.docs[1])
    s.db.exec(readFileSync(join(process.cwd(), 'migrations/0029_scope-entity-no-document.sql'), 'utf8'))
    expect(s.scopeEntities().every((e) => e.source_document_id === null)).toBe(true)
    s.db.prepare('DELETE FROM document WHERE id = ?').run(s.docs[1])
    expect(s.extraction(s.docs[0])).toEqual(FULL)
    expect(s.scopeEntities()).toHaveLength(2)
  })
})
