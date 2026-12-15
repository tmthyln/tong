/// <reference types="node" />
/**
 * A tiny two-chapter knowledge scope for wiki tests, built with the real
 * migrations (createSqliteD1). Shape mirrors production after coreference +
 * scope promotion, including one drifted duplicate (圣魂村 unpromoted in both
 * documents) that the wiki graph must consolidate.
 */
import { createSqliteD1, fixtures } from '../testing/sqlite-d1'

type Db = ReturnType<typeof createSqliteD1>['db']

export function buildWikiFixture() {
  const { db, d1 } = createSqliteD1()
  const scopeId = fixtures.scope(db, '斗罗')
  const docA = fixtures.document(db, scopeId)
  const docB = fixtures.document(db, scopeId)
  db.prepare(`UPDATE document SET title = '第一章', sort_index = 1 WHERE id = ?`).run(docA)
  db.prepare(`UPDATE document SET title = '第二章', sort_index = 2 WHERE id = ?`).run(docB)

  const a0 = fixtures.chunk(db, docA, 0, '唐三是唐门弟子。唐三修炼玄天功。')
  const a1 = fixtures.chunk(db, docA, 1, '唐昊是唐三的父亲，住在圣魂村。')
  const b0 = fixtures.chunk(db, docB, 0, '小三来到诺丁城。唐三学习锻造。')
  const b1 = fixtures.chunk(db, docB, 1, '诺丁城位于法斯诺行省。圣魂村很小。')

  const m = (doc: number, chunk: number, text: string, type: string) => fixtures.mentions(db, doc, chunk, text, type)
  const docEntity = (doc: number, label: string, type: string, members: number[]) => {
    const id = Number(
      db
        .prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, ?, ?, 'document')`)
        .run(doc, type, label).lastInsertRowid,
    )
    for (const c of members) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, c)
    return id
  }
  const scopeEntity = (label: string, type: string, members: number[]) => {
    const id = Number(
      db
        .prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope, knowledge_scope_id) VALUES (?, ?, ?, 'scope', ?)`)
        .run(docA, type, label, scopeId).lastInsertRowid,
    )
    for (const c of members) db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, c)
    return id
  }

  // Document A
  const tsA = [...m(docA, a0, '唐三', 'PERSON'), ...m(docA, a1, '唐三', 'PERSON')]
  const tangmen = m(docA, a0, '唐门', 'ORGANIZATION')
  const xuantian = m(docA, a0, '玄天功', 'ABILITY')
  const tanghao = m(docA, a1, '唐昊', 'PERSON')
  const shenghunA = m(docA, a1, '圣魂村', 'LOCATION')
  const dTsA = docEntity(docA, '唐三', 'PERSON', tsA)
  docEntity(docA, '唐门', 'ORGANIZATION', tangmen)
  docEntity(docA, '玄天功', 'ABILITY', xuantian)
  docEntity(docA, '唐昊', 'PERSON', tanghao)
  const dShA = docEntity(docA, '圣魂村', 'LOCATION', shenghunA)

  // Document B (小三 is an alias of 唐三)
  const tsB = [...m(docB, b0, '小三', 'PERSON'), ...m(docB, b0, '唐三', 'PERSON')]
  const nuoding = [...m(docB, b0, '诺丁城', 'GPE'), ...m(docB, b1, '诺丁城', 'GPE')]
  const duanzao = m(docB, b0, '锻造', 'ABILITY')
  const fasinuo = m(docB, b1, '法斯诺行省', 'GPE')
  const shenghunB = m(docB, b1, '圣魂村', 'LOCATION')
  const dTsB = docEntity(docB, '唐三', 'PERSON', tsB)
  docEntity(docB, '诺丁城', 'GPE', nuoding)
  docEntity(docB, '锻造', 'ABILITY', duanzao)
  docEntity(docB, '法斯诺行省', 'GPE', fasinuo)
  const dShB = docEntity(docB, '圣魂村', 'LOCATION', shenghunB)

  const tangsan = scopeEntity('唐三', 'PERSON', [dTsA, dTsB])

  const rel = (doc: number, from: number, to: number, edge: string, explanation: string) =>
    db
      .prepare(`INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, explanation, scope) VALUES (?, ?, ?, ?, ?, 'chunk')`)
      .run(doc, from, to, edge, explanation)
  rel(docA, tsA[0], tangmen[0], 'MEMBER_OF', '唐三是唐门弟子')
  rel(docA, tsA[1], xuantian[0], 'HAS_ABILITY', '唐三修炼玄天功')
  rel(docA, tanghao[0], shenghunA[0], 'LOCATED_IN', '唐昊...住在圣魂村')
  rel(docB, tsB[1], duanzao[0], 'HAS_ABILITY', '唐三学习锻造')
  rel(docB, nuoding[1], fasinuo[0], 'LOCATED_IN', '诺丁城位于法斯诺行省')
  rel(docB, tsB[0], nuoding[0], 'LOCATED_IN', '小三来到诺丁城')

  return { db, d1, scopeId, docA, docB, chunks: { a0, a1, b0, b1 }, tangsan, dShA, dShB }
}

export type WikiFixture = ReturnType<typeof buildWikiFixture>
export type { Db }
