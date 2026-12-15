import { describe, it, expect, vi } from 'vitest'
import { promoteDocumentToScope, promoteDocumentRelationshipsToScope } from './scope-promotion'
import { createSqliteD1, fixtures } from './testing/sqlite-d1'
import type { KbEntity, LinkQuery } from './extraction/resolve'
import type { ChatRequest, LlmClient } from './extraction/llm'

// ── promoteDocumentToScope against a migrated in-memory database ──────────

/**
 * Two-chunk documents whose chunk mentions are already grouped under
 * document-scope entities (as coreference leaves them).
 */
function seed() {
  const { db, d1 } = createSqliteD1()
  const scope = fixtures.scope(db)
  const docEntity = (docId: number, label: string, type: string, mentionIds: number[]) => {
    const id = Number(db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, ?, ?, 'document')`).run(docId, type, label).lastInsertRowid)
    for (const m of mentionIds) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, m)
    return id
  }
  const addDoc = (text: string, entities: Array<{ label: string; type: string; forms: string[] }>) => {
    const docId = fixtures.document(db, scope)
    const chunk = fixtures.chunk(db, docId, 0, text)
    const ids = entities.map((e) => docEntity(docId, e.label, e.type, e.forms.flatMap((f) => fixtures.mentions(db, docId, chunk, f, e.type))))
    return { docId, ids }
  }
  const parentOf = (id: number) => (db.prepare('SELECT parent_id FROM extracted_entity WHERE id = ?').get(id) as { parent_id: number | null }).parent_id
  const scopeEntities = () => db.prepare(`SELECT id, label FROM extracted_entity WHERE scope = 'scope'`).all() as Array<{ id: number; label: string }>
  return { db, env: { DB: d1, AI: { run: vi.fn() } } as unknown as Env, scope, addDoc, parentOf, scopeEntities }
}

/** Linker stub: link each query to the KB entry whose label is in `pairs[query.label]`. */
const linkByLabel = (pairs: Record<string, string>) => async (queries: LinkQuery[], kb: KbEntity[]) =>
  new Map(queries.map((q) => [q.id, kb.find((e) => e.label === pairs[q.label])?.id ?? null] as const))

describe('promoteDocumentToScope', () => {
  it('returns skipped when only one document is in the scope', async () => {
    const s = seed()
    s.addDoc('劉備在涿縣。劉備。', [{ label: '劉備', type: 'PERSON', forms: ['劉備'] }])
    const result = await promoteDocumentToScope(1, s.scope, s.env, { link: linkByLabel({}) })
    expect(result.skipped).toBe('only_one_document_in_scope')
  })

  it('mints a scope entity when a new document links to another document\'s entity', async () => {
    const s = seed()
    const a = s.addDoc('劉備起兵。劉備。', [{ label: '劉備', type: 'PERSON', forms: ['劉備'] }])
    const b = s.addDoc('玄德曰：劉玄德。玄德。', [{ label: '劉玄德', type: 'PERSON', forms: ['玄德', '劉玄德'] }])
    const result = await promoteDocumentToScope(b.docId, s.scope, s.env, { link: linkByLabel({ 劉玄德: '劉備' }) })
    expect(result).toMatchObject({ scopeEntitiesCreated: 1, scopeEntitiesLinked: 0, affectedDocumentIds: [a.docId], skipped: null })
    const [se] = s.scopeEntities()
    expect(s.parentOf(a.ids[0])).toBe(se.id)
    expect(s.parentOf(b.ids[0])).toBe(se.id)
  })

  it('links to an existing scope entity (third document)', async () => {
    const s = seed()
    const a = s.addDoc('劉備起兵。劉備。', [{ label: '劉備', type: 'PERSON', forms: ['劉備'] }])
    const b = s.addDoc('劉備曰。劉備。', [{ label: '劉備', type: 'PERSON', forms: ['劉備'] }])
    await promoteDocumentToScope(b.docId, s.scope, s.env, { link: linkByLabel({ 劉備: '劉備' }) })
    const c = s.addDoc('玄德至。玄德。', [{ label: '玄德', type: 'PERSON', forms: ['玄德'] }])
    const result = await promoteDocumentToScope(c.docId, s.scope, s.env, { link: linkByLabel({ 玄德: '劉備' }) })
    expect(result).toMatchObject({ scopeEntitiesCreated: 0, scopeEntitiesLinked: 1 })
    expect(s.scopeEntities()).toHaveLength(1)
    expect(s.parentOf(c.ids[0])).toBe(s.parentOf(a.ids[0]))
  })

  it('leaves unlinked entities unpromoted', async () => {
    const s = seed()
    s.addDoc('王曰。王。', [{ label: '王', type: 'PERSON', forms: ['王'] }])
    const b = s.addDoc('王至。王。', [{ label: '王', type: 'PERSON', forms: ['王'] }])
    const result = await promoteDocumentToScope(b.docId, s.scope, s.env, { link: linkByLabel({}) })
    expect(result.scopeEntitiesCreated).toBe(0)
    expect(s.parentOf(b.ids[0])).toBeNull()
  })

  it('gives the linker aliases and contexts from chunk mentions, and auto-links exact matches', async () => {
    const s = seed()
    s.addDoc('劉備字玄德。玄德起兵。', [{ label: '劉備', type: 'PERSON', forms: ['劉備', '玄德'] }])
    const b = s.addDoc('玄德曰：雲長何在？雲長。玄德。', [
      { label: '玄德', type: 'PERSON', forms: ['玄德'] },
      { label: '雲長', type: 'PERSON', forms: ['雲長'] },
    ])
    const requests: ChatRequest[] = []
    const client: LlmClient = {
      async chat(req) {
        requests.push(req)
        return { model: req.model, content: '{"links":{}}', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 }
      },
    }
    const result = await promoteDocumentToScope(b.docId, s.scope, s.env, { client })
    // 玄德 is an exact alias of the KB's 劉備 → linked without a call; 雲長 has no candidate → no call.
    expect(requests).toHaveLength(0)
    expect(result.scopeEntitiesCreated).toBe(1)
    expect(s.scopeEntities()[0].label).toBe('劉備')
  })
})

// ── Drift: the same name left unpromoted in several documents ──────────────
//
// Observed on a six-chapter scope ingested concurrently: every document's
// coreference had finished before the first promotion, so each trigger saw the
// name in several other documents (and later also a scope entity carrying it)
// and treated those copies as ambiguous candidates — nothing linked, and the
// name stayed an unpromoted document entity in up to five documents.

describe('promoteDocumentToScope: copies of one name across documents', () => {
  const 唐三 = { label: '唐三', type: 'PERSON', forms: ['唐三'] }
  const 唐昊 = { label: '唐昊', type: 'PERSON', forms: ['唐昊'] }

  /** Labels with more than one entity among scope entities and unpromoted document entities. */
  const duplicates = (s: ReturnType<typeof seed>) =>
    s.db
      .prepare(
        `SELECT entity_type, label, COUNT(*) AS n FROM extracted_entity
         WHERE scope = 'scope' OR (scope = 'document' AND parent_id IS NULL)
         GROUP BY entity_type, label HAVING n > 1`,
      )
      .all()

  it('promotes a name that every document already has (all coreference done before promotion)', async () => {
    const s = seed()
    const docs = [0, 1, 2, 3].map(() => s.addDoc('唐三看著唐昊。唐三。', [唐三, 唐昊]))
    for (const d of docs) await promoteDocumentToScope(d.docId, s.scope, s.env)
    expect(s.scopeEntities().map((e) => e.label).sort()).toEqual(['唐三', '唐昊'])
    for (const d of docs) for (const id of d.ids) expect(s.parentOf(id)).not.toBeNull()
    expect(new Set(docs.map((d) => s.parentOf(d.ids[0]))).size).toBe(1)
    expect(duplicates(s)).toEqual([])
  })

  it('folds unpromoted copies into the scope entity of the same name (stale state from an earlier run)', async () => {
    const s = seed()
    const docs = [0, 1, 2, 3].map(() => s.addDoc('唐三。唐三。', [唐三]))
    // A scope entity whose other members were unlinked, as a re-promotion of
    // doc 2 or a coreference re-run leaves it: one child, three loose copies.
    const scopeId = Number(
      s.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope, knowledge_scope_id) VALUES (?, 'PERSON', '唐三', 'scope', ?)`).run(docs[0].docId, s.scope)
        .lastInsertRowid,
    )
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(scopeId, docs[0].ids[0])

    const result = await promoteDocumentToScope(docs[1].docId, s.scope, s.env)
    expect(result).toMatchObject({ scopeEntitiesCreated: 0, scopeEntitiesLinked: 1 })
    expect(result.affectedDocumentIds.sort((x, y) => x - y)).toEqual([docs[2].docId, docs[3].docId])
    for (const d of docs) expect(s.parentOf(d.ids[0])).toBe(scopeId)
    expect(duplicates(s)).toEqual([])
  })

  it('merges duplicate scope entities of one name, keeping their members and relationships', async () => {
    const s = seed()
    const a = s.addDoc('唐三見唐昊。', [唐三, 唐昊])
    const b = s.addDoc('唐三見唐昊。', [唐三, 唐昊])
    const insertScope = (docId: number, label: string) =>
      Number(
        s.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope, knowledge_scope_id) VALUES (?, 'PERSON', ?, 'scope', ?)`).run(docId, label, s.scope)
          .lastInsertRowid,
      )
    // Two concurrent promotions each minted their own 唐三 and 唐昊.
    const t1 = insertScope(a.docId, '唐三'), h1 = insertScope(a.docId, '唐昊')
    const t2 = insertScope(b.docId, '唐三'), h2 = insertScope(b.docId, '唐昊')
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(t1, a.ids[0])
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(h1, a.ids[1])
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(t2, b.ids[0])
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(h2, b.ids[1])
    s.db.prepare(`UPDATE extracted_entity SET preferred_translation = 'Tang San' WHERE id = ?`).run(t2)
    const rel = s.db.prepare(
      `INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, scope, knowledge_scope_id) VALUES (?, ?, ?, 'CHILD_OF', 'scope', ?)`,
    )
    rel.run(a.docId, t1, h1, s.scope)
    rel.run(b.docId, t2, h2, s.scope)

    // A third document triggers promotion; the duplicates heal on the way.
    const c = s.addDoc('唐三。', [唐三])
    await promoteDocumentToScope(c.docId, s.scope, s.env)
    expect(s.scopeEntities().map((e) => e.id).sort((x, y) => x - y)).toEqual([t1, h1].sort((x, y) => x - y))
    for (const d of [a, b]) {
      expect(s.parentOf(d.ids[0])).toBe(t1)
      expect(s.parentOf(d.ids[1])).toBe(h1)
    }
    expect(s.parentOf(c.ids[0])).toBe(t1)
    expect(s.db.prepare('SELECT preferred_translation FROM extracted_entity WHERE id = ?').get(t1)).toEqual({ preferred_translation: 'Tang San' })
    expect(s.db.prepare(`SELECT from_entity_id AS f, to_entity_id AS t FROM extracted_relationship WHERE scope = 'scope'`).all()).toEqual([{ f: t1, t: h1 }])
    expect(duplicates(s)).toEqual([])
  })

  it('deletes scope entities the trigger document was the last member of', async () => {
    const s = seed()
    const a = s.addDoc('唐三。', [唐三])
    s.addDoc('唐昊。', [唐昊])
    const stale = Number(
      s.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope, knowledge_scope_id) VALUES (?, 'PERSON', '唐三', 'scope', ?)`).run(a.docId, s.scope).lastInsertRowid,
    )
    s.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(stale, a.ids[0])
    await promoteDocumentToScope(a.docId, s.scope, s.env)
    expect(s.scopeEntities()).toEqual([])
    expect(s.parentOf(a.ids[0])).toBeNull()
  })

  it('still treats two different entities sharing an alias as ambiguous', async () => {
    const s = seed()
    // Two documents with different people called 王 (different labels) …
    s.addDoc('王允曰。王。', [{ label: '王允', type: 'PERSON', forms: ['王允', '王'] }])
    s.addDoc('王朗曰。王。', [{ label: '王朗', type: 'PERSON', forms: ['王朗', '王'] }])
    // … and a third that only says 王.
    const c = s.addDoc('王至。王。', [{ label: '王', type: 'PERSON', forms: ['王'] }])
    await promoteDocumentToScope(c.docId, s.scope, s.env)
    expect(s.parentOf(c.ids[0])).toBeNull()
    expect(s.scopeEntities()).toEqual([])
  })
})

// ── Mock env for promoteDocumentRelationshipsToScope ─────────────────────

interface FakeStatement {
  bind: (...args: unknown[]) => FakeStatement
  first: <T>() => Promise<T | null>
  all: <T>() => Promise<{ results: T[] }>
  run: () => Promise<void>
}

interface MockState {
  docCount: number
  triggerEntities: { id: number; entity_type: string; label: string }[]
  scopeEntities: { id: number; entity_type: string; label: string }[]
  otherEntities: { id: number; entity_type: string; label: string; source_document_id: number }[]
  insertedScopeEntities: {
    id: number
    entity_type: string
    label: string
    knowledge_scope_id: number
    source_document_id: number
  }[]
  parentIdUpdates: { ids: number[]; parentId: number }[]
  nextScopeEntityId: number
  // For relationship promotion
  docRelationships: {
    id: number
    edge_type: string
    explanation: string | null
    from_parent: number | null
    to_parent: number | null
  }[]
  existingScopeRels: Set<string>
  insertedScopeRels: {
    from: number
    to: number
    edge_type: string
    knowledge_scope_id: number
  }[]
}

function makeEnv(state: MockState): Env {
  const prepare = (sql: string): FakeStatement => {
    let bound: unknown[] = []
    const stmt: FakeStatement = {
      bind: (...args) => {
        bound = args
        return stmt
      },
      first: async <T>() => {
        if (sql.includes('COUNT(*) AS n FROM document WHERE knowledge_scope_id')) {
          return { n: state.docCount } as unknown as T
        }
        if (sql.includes('INSERT INTO extracted_entity')) {
          const id = state.nextScopeEntityId++
          state.insertedScopeEntities.push({
            id,
            source_document_id: bound[0] as number,
            entity_type: bound[1] as string,
            label: bound[2] as string,
            knowledge_scope_id: bound[3] as number,
          })
          return { id } as unknown as T
        }
        if (sql.includes("scope = 'scope'") && sql.includes('extracted_relationship') && sql.includes('LIMIT 1')) {
          const key = `${bound[1]}|${bound[2]}|${bound[3]}`
          return state.existingScopeRels.has(key) ? ({ id: 1 } as unknown as T) : null
        }
        return null
      },
      all: async <T>() => {
        if (sql.includes("scope = 'document'") && sql.includes('AND label IS NOT NULL') && sql.includes('source_document_id = ?')) {
          return { results: state.triggerEntities as unknown as T[] }
        }
        if (sql.includes("scope = 'scope'") && sql.includes('knowledge_scope_id = ?') && sql.includes('label IS NOT NULL')) {
          return { results: state.scopeEntities as unknown as T[] }
        }
        if (sql.includes("scope = 'document'") && sql.includes('parent_id IS NULL') && sql.includes('source_document_id != ?')) {
          return { results: state.otherEntities as unknown as T[] }
        }
        if (sql.includes("scope = 'document'") && sql.includes('extracted_relationship')) {
          return { results: state.docRelationships as unknown as T[] }
        }
        return { results: [] }
      },
      run: async () => {
        if (sql.includes('UPDATE extracted_entity SET parent_id = ? WHERE id IN')) {
          const parentId = bound[0] as number
          const ids = bound.slice(1) as number[]
          state.parentIdUpdates.push({ ids, parentId })
        }
        if (sql.includes('INSERT INTO extracted_relationship')) {
          state.insertedScopeRels.push({
            from: bound[1] as number,
            to: bound[2] as number,
            edge_type: bound[3] as string,
            knowledge_scope_id: bound[5] as number,
          })
        }
      },
    }
    return stmt
  }
  return { DB: { prepare } as unknown as D1Database, AI: { run: vi.fn() } } as unknown as Env
}

function freshState(overrides: Partial<MockState> = {}): MockState {
  return {
    docCount: 2,
    triggerEntities: [],
    scopeEntities: [],
    otherEntities: [],
    insertedScopeEntities: [],
    parentIdUpdates: [],
    nextScopeEntityId: 1000,
    docRelationships: [],
    existingScopeRels: new Set(),
    insertedScopeRels: [],
    ...overrides,
  }
}

describe('promoteDocumentRelationshipsToScope', () => {
  it('promotes a relationship when both endpoints have scope parents', async () => {
    const state = freshState({
      docRelationships: [
        {
          id: 1,
          edge_type: 'defeated',
          explanation: 'A overcame B',
          from_parent: 500,
          to_parent: 501,
        },
      ],
    })
    const env = makeEnv(state)
    const result = await promoteDocumentRelationshipsToScope(7, 99, env)
    expect(result.relationshipsPromoted).toBe(1)
    expect(state.insertedScopeRels).toEqual([
      { from: 500, to: 501, edge_type: 'defeated', knowledge_scope_id: 99 },
    ])
  })

  it('skips a relationship when an endpoint has no scope parent', async () => {
    const state = freshState({
      docRelationships: [
        { id: 1, edge_type: 'x', explanation: null, from_parent: null, to_parent: 501 },
      ],
    })
    const env = makeEnv(state)
    const result = await promoteDocumentRelationshipsToScope(7, 99, env)
    expect(result.relationshipsPromoted).toBe(0)
  })

  it('skips duplicates of existing scope relationships', async () => {
    const state = freshState({
      docRelationships: [
        { id: 1, edge_type: 'defeated', explanation: 'x', from_parent: 500, to_parent: 501 },
      ],
      existingScopeRels: new Set(['500|501|defeated']),
    })
    const env = makeEnv(state)
    const result = await promoteDocumentRelationshipsToScope(7, 99, env)
    expect(result.relationshipsPromoted).toBe(0)
    expect(state.insertedScopeRels).toHaveLength(0)
  })

  it('promotes a single-document relationship (no ≥2-doc threshold)', async () => {
    const state = freshState({
      docRelationships: [
        { id: 1, edge_type: 'lived_in', explanation: null, from_parent: 500, to_parent: 501 },
      ],
    })
    const env = makeEnv(state)
    const result = await promoteDocumentRelationshipsToScope(7, 99, env)
    expect(result.relationshipsPromoted).toBe(1)
  })
})
