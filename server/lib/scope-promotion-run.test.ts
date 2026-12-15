import { describe, it, expect, vi } from 'vitest'
import { runScopePromotion } from './scope-promotion-run'
import { enrichAfterEntityChange } from './agent/entities'
import { createSqliteD1, fixtures } from './testing/sqlite-d1'

/** Two documents of one scope that both mention 唐三 and 唐昊, with coreference done (no LLM). */
function seed() {
  const { db, d1 } = createSqliteD1()
  const scope = fixtures.scope(db)
  // Every model call (coreference, relationship extraction) answers "nothing to add".
  const run = vi.fn(async () => ({ response: '{"groups":[],"relationships":[]}' }))
  const env = { DB: d1, AI: { run } } as unknown as Env
  const docs = [0, 1].map(() => {
    const docId = fixtures.document(db, scope)
    const chunkId = fixtures.chunk(db, docId, 0, '唐三看著唐昊。唐三。')
    const ids = ['唐三', '唐昊'].map((label) => {
      const id = Number(db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, 'PERSON', ?, 'document')`).run(docId, label).lastInsertRowid)
      for (const m of fixtures.mentions(db, docId, chunkId, label, 'PERSON')) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, m)
      return id
    })
    return { docId, chunkId, ids }
  })
  /** Scope parent of the document entity labelled `label` in `docId`. */
  const scopeParent = (docId: number, label: string) =>
    (db.prepare(`SELECT parent_id FROM extracted_entity WHERE source_document_id = ? AND scope = 'document' AND label = ?`).get(docId, label) as { parent_id: number | null })
      .parent_id
  const scopeEntities = () => db.prepare(`SELECT id, label FROM extracted_entity WHERE scope = 'scope' ORDER BY label`).all() as Array<{ id: number; label: string }>
  return { db, env, run, scope, docs, scopeParent, scopeEntities }
}

describe('runScopePromotion', () => {
  it('promotes and records the trigger and retroactive enrichment runs', async () => {
    const s = seed()
    const r = await runScopePromotion(s.env, s.docs[1].docId, s.scope, { params: { trigger: 'test' } })
    expect(r.entities).toMatchObject({ scopeEntitiesCreated: 2, affectedDocumentIds: [s.docs[0].docId] })
    const runs = s.db.prepare('SELECT document_id, kind, status, params_json FROM document_enrichment_run ORDER BY id').all() as Array<Record<string, unknown>>
    expect(runs.map((x) => [x.document_id, x.kind, x.status])).toEqual([
      [s.docs[1].docId, 'entity_resolution', 'completed'],
      [s.docs[0].docId, 'entity_resolution_retroactive', 'completed'],
    ])
    expect(JSON.parse(runs[1].params_json as string)).toEqual({ knowledge_scope_id: s.scope, trigger: 'test', triggered_by_document_id: s.docs[1].docId })
  })
})

describe('enrichAfterEntityChange', () => {
  it('re-links the rebuilt document entities to the scope entities (coreference re-run)', async () => {
    const s = seed()
    await runScopePromotion(s.env, s.docs[1].docId, s.scope)
    const before = s.scopeEntities()
    expect(before.map((e) => e.label)).toEqual(['唐三', '唐昊'])

    // An entity edit in document 0 re-runs its coreference, which deletes and
    // recreates its document entities, unlinking them from the scope.
    await enrichAfterEntityChange(s.env, s.docs[0].chunkId, s.docs[0].docId)

    expect(s.run).toHaveBeenCalled()
    expect(s.scopeEntities()).toEqual(before)
    for (const label of ['唐三', '唐昊']) {
      const parent = before.find((e) => e.label === label)!.id
      expect(s.scopeParent(s.docs[0].docId, label)).toBe(parent)
      expect(s.scopeParent(s.docs[1].docId, label)).toBe(parent)
    }
  })

  it('does nothing to scopes for a document without a knowledge scope', async () => {
    const { db, d1 } = createSqliteD1()
    const docId = fixtures.document(db)
    const chunkId = fixtures.chunk(db, docId, 0, '唐三。')
    fixtures.mentions(db, docId, chunkId, '唐三', 'PERSON')
    const env = { DB: d1, AI: { run: vi.fn(async () => ({ response: '{"groups":[]}' })) } } as unknown as Env
    await enrichAfterEntityChange(env, chunkId, docId)
    expect(db.prepare(`SELECT COUNT(*) AS n FROM document_enrichment_run WHERE kind = 'entity_resolution'`).get()).toEqual({ n: 0 })
  })
})
