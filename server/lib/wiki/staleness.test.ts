import { describe, expect, it } from 'vitest'
import type { LlmClient } from '../extraction/llm'
import { buildWikiFixture } from './fixture.test-helper'
import { loadScopeGraph } from './graph'
import { draftPage, saveDraft } from './pipeline'
import { currentSectionFacts, ensurePage, getRevision } from './store'
import { newFacts, staleSections } from './staleness'

const client = (content: string): LlmClient => ({
  async chat(req) {
    return { model: req.model, content, finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 }
  },
})

async function setup() {
  const f = buildWikiFixture()
  const g = await loadScopeGraph(f.d1, f.scopeId)
  const ts = g.entities.get(f.tangsan)!
  const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })
  const article = `[[唐三|Tang San]] is a disciple of [[唐门|the Tang Sect]].[E1]\n\n## Abilities\nHe practises [[玄天功|Xuantian Gong]].[E1]`
  const draft = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client: client(article), strategy: 'kg-1hop' })
  const revId = await saveDraft(f.d1, draft, null)
  const check = async () => {
    const graph = await loadScopeGraph(f.d1, f.scopeId)
    return (await staleSections(f.d1, graph, await currentSectionFacts(f.d1, f.scopeId))).get(page.id) ?? []
  }
  return { f, page, revId, check }
}

describe('staleness', () => {
  it('is clean right after generation', async () => {
    const { check } = await setup()
    expect(await check()).toEqual([])
  })

  it('flags only the section whose relation was deleted', async () => {
    const { f, check } = await setup()
    f.db.prepare(`DELETE FROM extracted_relationship WHERE edge_type = 'MEMBER_OF'`).run()
    const stale = await check()
    expect(stale).toEqual([{ ordinal: 0, heading: null, removed: ['rel:唐三|MEMBER_OF|唐门'], changed: [] }])
  })

  it('cascades a preferred-translation change of a linked entity', async () => {
    const { f, check } = await setup()
    f.db.prepare(`UPDATE extracted_entity SET preferred_translation = 'Tang Clan' WHERE label = '唐门' AND scope = 'document'`).run()
    const stale = await check()
    expect(stale.map((s) => [s.ordinal, s.changed])).toEqual([[0, ['ent:ORGANIZATION:唐门']]])
  })

  it('flags every section citing a chunk whose text changed', async () => {
    const { f, check } = await setup()
    f.db.prepare(`UPDATE text_chunk SET content = content || '又' WHERE id = ?`).run(f.chunks.a0)
    const stale = await check()
    expect(stale.map((s) => s.ordinal)).toEqual([0, 1])
    expect(stale[1].changed).toContain(`chunk:${f.chunks.a0}`)
  })

  it('survives entity id churn (re-run coreference keeps the same facts)', async () => {
    const { f, check } = await setup()
    // Recreate 唐门's document entity under a new id, as coreference does.
    const old = f.db.prepare(`SELECT id, source_document_id FROM extracted_entity WHERE label = '唐门' AND scope = 'document'`).get() as { id: number; source_document_id: number }
    const fresh = Number(f.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, 'ORGANIZATION', '唐门', 'document')`).run(old.source_document_id).lastInsertRowid)
    f.db.prepare(`UPDATE extracted_entity SET parent_id = ? WHERE parent_id = ?`).run(fresh, old.id)
    f.db.prepare(`DELETE FROM extracted_entity WHERE id = ?`).run(old.id)
    expect(await check()).toEqual([])
  })

  it('reports subject relations the revision never saw', async () => {
    const { f, revId } = await setup()
    const ts = f.db.prepare(`SELECT id FROM extracted_entity WHERE scope = 'chunk' AND extracted_text = '唐三' ORDER BY id LIMIT 1`).get() as { id: number }
    const sh = f.db.prepare(`SELECT id FROM extracted_entity WHERE scope = 'chunk' AND extracted_text = '圣魂村' ORDER BY id LIMIT 1`).get() as { id: number }
    f.db.prepare(`INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, explanation, scope) VALUES (?, ?, ?, 'BORN_IN', 'x', 'chunk')`).run(f.docA, ts.id, sh.id)
    const graph = await loadScopeGraph(f.d1, f.scopeId)
    const rev = await getRevision(f.d1, revId)
    expect(newFacts(graph, f.tangsan, rev!.context)).toEqual(['rel:唐三|BORN_IN|圣魂村'])
  })
})
