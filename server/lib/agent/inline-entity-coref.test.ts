/**
 * Issue #24 — creating an entity inline breaks entity resolution for the whole
 * document. `POST /api/knowledge/entity` (and the agent's create) inserts the new
 * mentions, then `enrichAfterEntityChange` re-runs LLM coreference over the
 * *entire* document, deleting and recreating every document entity.
 *
 * Validated 2026-12-17 on a copy of the local D1 (Douluo scope 7, doc 35, five
 * alias groups) with the real models (qwen3.8-27b coreference):
 *  - re-running coreference with no change reproduces the stored groups exactly
 *    (twice) — the model is deterministic on an unchanged prompt;
 *  - inline-creating one unrelated name (机璜, OBJECT) changes the answer for
 *    unrelated groups, identically on 3 runs: 老杰克{老杰克,杰克} is relabelled
 *    杰克 (and 诺丁城 → 诺丁), and two new merges appear. Scope 7 holds duplicate
 *    scope entities 老杰克 and 杰克, so promotion's same-label tie-break moves
 *    doc 35's Jack from one to the other;
 *  - when the coreference call fails (3 attempts), it falls back to identical-text
 *    grouping: all five alias groups dissolve (唐三/小三, 老杰克/杰克, …), 74 → 81
 *    document entities;
 *  - all 74 document entity ids are replaced on every run, so anything stored on
 *    a document entity (preferred translation of an unpromoted entity) is lost.
 *
 * The model is faked here to behave as observed. These are `it.fails` until #24
 * is fixed: each asserts the correct behaviour, which currently does not hold.
 * Flip them to `it` with the fix. The setup is checked by ordinary tests, so a
 * broken fixture cannot hide behind `it.fails`.
 */
import { describe, it, expect, vi } from 'vitest'
import { createEntityFromText, enrichAfterEntityChange } from './entities'
import { resolveDocumentCoreference, COREFERENCE_MODEL } from '../coreference'
import { runScopePromotion } from '../scope-promotion-run'
import { createSqliteD1, fixtures } from '../testing/sqlite-d1'

type Db = ReturnType<typeof createSqliteD1>['db']

const T_TEXT = '老杰克看著唐三。杰克笑了。小三说：机璜很精巧。'

/**
 * The coreference model as observed: groups 唐三/小三 and 老杰克/杰克, labelling
 * Jack 老杰克 — but 杰克 once 机璜 is among the forms (the inline-created name).
 * Every other call (relationship extraction) answers "nothing".
 */
function observedModel(opts: { failCoref?: boolean } = {}) {
  const calls = { coref: 0 }
  const run = vi.fn(async (model: string, args: { messages?: Array<{ role: string; content: string }> }) => {
    const system = args.messages?.find((m) => m.role === 'system')?.content ?? ''
    if (model !== COREFERENCE_MODEL || !system.includes('coreference')) return { response: '{"relationships":[]}' }
    calls.coref++
    if (opts.failCoref) throw new Error('3040: Capacity temporarily exceeded')
    const user = args.messages?.find((m) => m.role === 'user')?.content ?? ''
    const ids = new Map<string, number>()
    for (const line of user.split('\n')) {
      const m = /^(\d+) \| [^|]+ \| ×\d+ \| (.+)$/.exec(line.trim())
      if (m) ids.set(m[2].trim(), Number(m[1]))
    }
    const groups: Array<{ ids: number[]; label: string }> = []
    const group = (a: string, b: string, label: string) => {
      if (ids.has(a) && ids.has(b)) groups.push({ ids: [ids.get(a)!, ids.get(b)!], label })
    }
    group('唐三', '小三', '唐三')
    group('老杰克', '杰克', ids.has('机璜') ? '杰克' : '老杰克')
    return { response: JSON.stringify({ groups }) }
  })
  return { run, calls }
}

/** Chunk mentions of `text`, skipping occurrences inside a longer name (杰克 inside 老杰克). */
function mentions(db: Db, docId: number, chunkId: number, text: string, type: string, inside: string[] = []): number[] {
  const content = (db.prepare('SELECT content FROM text_chunk WHERE id = ?').get(chunkId) as { content: string }).content
  const ids: number[] = []
  for (let i = content.indexOf(text); i >= 0; i = content.indexOf(text, i + text.length)) {
    if (inside.some((outer) => { const at = content.lastIndexOf(outer, i); return at >= 0 && at + outer.length >= i + text.length && at <= i })) continue
    ids.push(Number(db.prepare(
      `INSERT INTO extracted_entity (source_document_id, source_chunk_id, entity_type, extracted_text, chunk_start_index, chunk_end_index, scope)
       VALUES (?, ?, ?, ?, ?, ?, 'chunk')`,
    ).run(docId, chunkId, type, text, i, i + text.length).lastInsertRowid))
  }
  return ids
}

/** Parent (document entity) of each chunk mention with this text in the document. */
const parentsOf = (db: Db, docId: number, text: string) =>
  [...new Set((db.prepare(`SELECT parent_id FROM extracted_entity WHERE source_document_id = ? AND scope = 'chunk' AND extracted_text = ?`)
    .all(docId, text) as Array<{ parent_id: number | null }>).map((r) => r.parent_id))]

/** Scope entity (id, label) the mentions of `text` in the document resolve to. */
const scopeOf = (db: Db, docId: number, text: string) =>
  db.prepare(
    `SELECT DISTINCT s.id, s.label FROM extracted_entity c
     JOIN extracted_entity d ON d.id = c.parent_id
     JOIN extracted_entity s ON s.id = d.parent_id AND s.scope = 'scope'
     WHERE c.source_document_id = ? AND c.scope = 'chunk' AND c.extracted_text = ?`,
  ).all(docId, text) as Array<{ id: number; label: string }>

/**
 * A scope like local scope 7: two documents call Jack 老杰克, two call him 杰克
 * (so the scope holds duplicate scope entities 老杰克 and 杰克), and 唐三 is in
 * all of them. Document T mentions 唐三, 小三, 老杰克 and 杰克, resolved and
 * promoted the way ingest does it.
 */
async function seedScope() {
  const { db, d1 } = createSqliteD1()
  const model = observedModel()
  const env = { DB: d1, AI: { run: model.run } } as unknown as Env
  const scope = fixtures.scope(db)

  // Two documents use both names (grouped as 老杰克), two use only 杰克. As in
  // scope 7, 杰克 is then as often under 老杰克 as under its own entity, so the
  // merge guard's scope check (fa908c4) still lets T join them.
  const docEntity = (docId: number, label: string) =>
    (db.prepare(`SELECT id FROM extracted_entity WHERE source_document_id = ? AND scope = 'document' AND label = ?`).get(docId, label) as { id: number }).id
  const members: Record<string, number[]> = { 唐三: [], 老杰克: [], 杰克: [] }
  for (const text of ['老杰克和唐三。杰克。', '老杰克和唐三。杰克。', '杰克和唐三。', '杰克和唐三。']) {
    const docId = fixtures.document(db, scope)
    const chunkId = fixtures.chunk(db, docId, 0, text)
    fixtures.mentions(db, docId, chunkId, '唐三', 'PERSON')
    if (text.startsWith('老杰克')) fixtures.mentions(db, docId, chunkId, '老杰克', 'PERSON')
    mentions(db, docId, chunkId, '杰克', 'PERSON', ['老杰克'])
    await resolveDocumentCoreference(docId, env)
    members['唐三'].push(docEntity(docId, '唐三'))
    const jack = text.startsWith('老杰克') ? '老杰克' : '杰克'
    members[jack].push(docEntity(docId, jack))
  }
  // Scope 7's duplicate Jack scope entities came from earlier code and concurrent
  // ingests, not from today's in-order promotion, so they are inserted as found.
  for (const [label, ids] of Object.entries(members)) {
    const sid = Number(db.prepare(`INSERT INTO extracted_entity (entity_type, label, scope, knowledge_scope_id) VALUES ('PERSON', ?, 'scope', ?)`).run(label, scope).lastInsertRowid)
    for (const id of ids) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(sid, id)
  }

  const docId = fixtures.document(db, scope)
  const chunkId = fixtures.chunk(db, docId, 0, T_TEXT)
  for (const name of ['唐三', '小三', '老杰克']) fixtures.mentions(db, docId, chunkId, name, 'PERSON')
  mentions(db, docId, chunkId, '杰克', 'PERSON', ['老杰克'])
  await resolveDocumentCoreference(docId, env)
  await runScopePromotion(env, docId, scope)
  model.run.mockClear()
  model.calls.coref = 0
  return { db, d1, env, model, scope, docId, chunkId }
}

describe('#24 setup (must pass: guards the it.fails below)', () => {
  it('builds a scope with duplicate Jack scope entities and T resolved like ingest', async () => {
    const s = await seedScope()
    const scopeLabels = (s.db.prepare(`SELECT label FROM extracted_entity WHERE scope = 'scope' ORDER BY label`).all() as Array<{ label: string }>).map((r) => r.label)
    expect(scopeLabels).toEqual(['唐三', '杰克', '老杰克'].sort())
    // T: 唐三/小三 share a document entity, as do 老杰克/杰克 (labelled 老杰克) ...
    expect(parentsOf(s.db, s.docId, '唐三')).toEqual(parentsOf(s.db, s.docId, '小三'))
    expect(parentsOf(s.db, s.docId, '老杰克')).toEqual(parentsOf(s.db, s.docId, '杰克'))
    // ... and T's Jack is linked to the 老杰克 scope entity (same-label tie-break).
    expect(scopeOf(s.db, s.docId, '杰克').map((e) => e.label)).toEqual(['老杰克'])
  })

  it('creating 机璜 inline inserts its mention and re-runs coreference for the whole document', async () => {
    const s = await seedScope()
    const r = await createEntityFromText(s.env, { text: '机璜', entityType: 'OBJECT', chunkId: s.chunkId, documentId: s.docId })
    expect(r.ok).toBe(true)
    await enrichAfterEntityChange(s.env, s.chunkId, s.docId)
    expect(s.model.calls.coref).toBe(1)
  })
})

describe('#24: inline entity creation keeps the rest of the document resolved', () => {
  it.fails('keeps alias groups when the coreference call fails', async () => {
    const s = await seedScope()
    const failing = observedModel({ failCoref: true })
    const env = { DB: s.d1, AI: { run: failing.run } } as unknown as Env
    const r = await createEntityFromText(env, { text: '机璜', entityType: 'OBJECT', chunkId: s.chunkId, documentId: s.docId })
    expect(r.ok).toBe(true)

    await enrichAfterEntityChange(env, s.chunkId, s.docId)

    expect(failing.calls.coref).toBeGreaterThan(0)
    // Today: falls back to identical-text grouping, so 唐三 and 小三 (and 老杰克 /
    // 杰克) end up in separate document entities.
    expect(parentsOf(s.db, s.docId, '小三')).toEqual(parentsOf(s.db, s.docId, '唐三'))
    expect(parentsOf(s.db, s.docId, '杰克')).toEqual(parentsOf(s.db, s.docId, '老杰克'))
  }, 15_000)

  it.fails("doesn't move an unrelated entity to another scope entity", async () => {
    const s = await seedScope()
    const before = scopeOf(s.db, s.docId, '杰克')
    await createEntityFromText(s.env, { text: '机璜', entityType: 'OBJECT', chunkId: s.chunkId, documentId: s.docId })

    await enrichAfterEntityChange(s.env, s.chunkId, s.docId)

    // Today: the re-run relabels T's Jack 杰克, and promotion's same-label
    // tie-break links him to the duplicate 杰克 scope entity instead of 老杰克.
    expect(scopeOf(s.db, s.docId, '杰克')).toEqual(before)
    expect(scopeOf(s.db, s.docId, '老杰克')).toEqual(before)
  })

  it.fails("keeps an unpromoted entity's preferred translation", async () => {
    // A document with no knowledge scope: the preferred-translation route writes
    // to the document entity itself (`parent_id ?? id`).
    const { db, d1 } = createSqliteD1()
    const model = observedModel()
    const env = { DB: d1, AI: { run: model.run } } as unknown as Env
    const docId = fixtures.document(db)
    const chunkId = fixtures.chunk(db, docId, 0, T_TEXT)
    for (const name of ['唐三', '小三']) fixtures.mentions(db, docId, chunkId, name, 'PERSON')
    await resolveDocumentCoreference(docId, env)
    const [tangSan] = parentsOf(db, docId, '唐三')
    db.prepare(`UPDATE extracted_entity SET preferred_translation = 'Tang San', preferred_translation_by = 'user:alice' WHERE id = ?`).run(tangSan)

    await createEntityFromText(env, { text: '机璜', entityType: 'OBJECT', chunkId, documentId: docId })
    await enrichAfterEntityChange(env, chunkId, docId)

    // Today: coreference deletes and recreates every document entity, so the
    // preference stored on the old 唐三 entity is gone.
    const now = db.prepare(
      `SELECT d.preferred_translation FROM extracted_entity c JOIN extracted_entity d ON d.id = c.parent_id
       WHERE c.source_document_id = ? AND c.extracted_text = '唐三' LIMIT 1`,
    ).get(docId) as { preferred_translation: string | null }
    expect(now.preferred_translation).toBe('Tang San')
  })
})
