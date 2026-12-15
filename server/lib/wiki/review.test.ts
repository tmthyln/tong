import { describe, expect, it } from 'vitest'
import type { ChatRequest, LlmClient } from '../extraction/llm'
import { fixtures } from '../testing/sqlite-d1'
import { buildWikiFixture, type WikiFixture } from './fixture.test-helper'
import { diffFactMaps, factMapFp, parseEntKey, parseRelKey, scopeFactMap } from './changes'
import { loadScopeGraph } from './graph'
import { draftPage, saveDraft } from './pipeline'
import { assessReview, autoApplies, parseAssessment, sweepScope } from './review'
import { ensurePage, getRevision, getReview, getScopeState, listReviews, saveConfig, setScopeBaseline } from './store'

const client = (content: string, seen: ChatRequest[] = []): LlmClient => ({
  async chat(req) {
    seen.push(req)
    return { model: req.model, content, finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 }
  },
})

/** A third chapter where 唐三 is born in 圣魂村 (and feels 高兴, a STATE). */
function addChapter(f: WikiFixture) {
  const doc = fixtures.document(f.db, f.scopeId)
  f.db.prepare(`UPDATE document SET title = '第三章', sort_index = 3 WHERE id = ?`).run(doc)
  const chunk = fixtures.chunk(f.db, doc, 0, '唐三出生在圣魂村。唐三很高兴。')
  const ts = fixtures.mentions(f.db, doc, chunk, '唐三', 'PERSON')
  const sh = fixtures.mentions(f.db, doc, chunk, '圣魂村', 'LOCATION')
  const gx = fixtures.mentions(f.db, doc, chunk, '高兴', 'STATE')
  const parent = (label: string, type: string, ids: number[]) => {
    const id = Number(f.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, ?, ?, 'document')`).run(doc, type, label).lastInsertRowid)
    for (const c of ids) f.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, c)
    return id
  }
  const dTs = parent('唐三', 'PERSON', ts)
  f.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(f.tangsan, dTs)
  parent('圣魂村', 'LOCATION', sh)
  parent('高兴', 'STATE', gx)
  const rel = f.db.prepare(`INSERT INTO extracted_relationship (source_document_id, from_entity_id, to_entity_id, edge_type, explanation, scope) VALUES (?, ?, ?, ?, ?, 'chunk')`)
  rel.run(doc, ts[0], sh[0], 'BORN_IN', '唐三出生在圣魂村')
  rel.run(doc, ts[1], gx[0], 'IN_STATE', '唐三很高兴')
  return { doc, chunk }
}

async function withPage(f: WikiFixture) {
  const g = await loadScopeGraph(f.d1, f.scopeId)
  const ts = g.entities.get(f.tangsan)!
  const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })
  const draft = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client: client('[[唐三|Tang San]] is a disciple of [[唐门|the Tang Sect]].[E1]\n\n## Skills\nHe practises [[玄天功|Xuantian Gong]].[E1]'), strategy: 'kg-1hop' })
  await saveDraft(f.d1, draft, null)
  return page
}

describe('fact keys', () => {
  it('parses relation and entity keys', () => {
    expect(parseRelKey('rel:唐三|MEMBER_OF|唐门')).toEqual(['唐三', 'MEMBER_OF', '唐门'])
    expect(parseEntKey('ent:TIME.ABSOLUTE:三年')).toEqual(['TIME.ABSOLUTE', '三年'])
    expect(parseEntKey('appear:PERSON:唐三')).toEqual(['PERSON', '唐三'])
  })

  it('diffs a new chapter into added relations and new appearances', async () => {
    const f = buildWikiFixture()
    const before = scopeFactMap(await loadScopeGraph(f.d1, f.scopeId))
    addChapter(f)
    const d = diffFactMaps(before, scopeFactMap(await loadScopeGraph(f.d1, f.scopeId)))
    expect(d.added).toEqual(expect.arrayContaining(['rel:唐三|BORN_IN|圣魂村', 'ent:STATE:高兴']))
    expect(d.changed).toEqual(expect.arrayContaining(['appear:PERSON:唐三', 'appear:LOCATION:圣魂村']))
    expect(d.removed).toEqual([])
  })
})

describe('sweepScope', () => {
  it('initialises, waits for a settled change, then opens a review with readable lines and evidence', async () => {
    const f = buildWikiFixture()
    const page = await withPage(f)
    expect((await sweepScope(f.d1, f.scopeId)).status).toBe('initialized')
    expect((await sweepScope(f.d1, f.scopeId)).status).toBe('unchanged')
    const { chunk } = addChapter(f)
    expect((await sweepScope(f.d1, f.scopeId)).status).toBe('settling')
    const r = await sweepScope(f.d1, f.scopeId)
    expect(r.status).toBe('reviewed')
    expect(r.reviewIds).toHaveLength(1)
    const review = (await getReview(f.d1, r.reviewIds[0]))!
    expect(review.pageId).toBe(page.id)
    expect(review.delta.lines).toEqual(expect.arrayContaining(['+ 唐三 —BORN_IN→ 圣魂村: 「唐三出生在圣魂村」 in 《第三章》', '+ 唐三 now also appears in 《第三章》']))
    // The STATE relation is extraction noise for review purposes.
    expect(review.delta.added).not.toContain('rel:唐三|IN_STATE|高兴')
    expect(review.delta.chunkIds).toContain(chunk)
    // Baseline advanced: nothing more to review.
    expect((await sweepScope(f.d1, f.scopeId)).status).toBe('unchanged')
  })

  it('force skips the debounce, and a deleted relation reaches the page that cited it', async () => {
    const f = buildWikiFixture()
    const page = await withPage(f)
    await sweepScope(f.d1, f.scopeId)
    f.db.prepare(`DELETE FROM extracted_relationship WHERE edge_type = 'MEMBER_OF'`).run()
    const r = await sweepScope(f.d1, f.scopeId, { force: true, trigger: 'manual' })
    const review = (await getReview(f.d1, r.reviewIds[0]))!
    expect(review).toMatchObject({ pageId: page.id, trigger: 'manual' })
    expect(review.delta.lines).toContain('− 唐三 —MEMBER_OF→ 唐门 (no longer in the knowledge graph)')
  })

  it('suggests newly eligible entities without creating pages', async () => {
    const f = buildWikiFixture()
    await withPage(f)
    await sweepScope(f.d1, f.scopeId)
    addChapter(f) // 圣魂村 now in 3 documents
    await sweepScope(f.d1, f.scopeId, { force: true })
    const suggest = (await listReviews(f.d1, { scopeId: f.scopeId })).find((x) => x.decision === 'suggest')
    expect(suggest?.delta.newEntities?.map((e) => e.label)).toEqual(['圣魂村'])
  })

  it('does not re-announce entities that were already eligible when they appear in a new document', async () => {
    const f = buildWikiFixture() // no pages: 唐三 is already a candidate
    await sweepScope(f.d1, f.scopeId)
    expect(Object.keys((await getScopeState(f.d1, f.scopeId))!.facts)).toContain('elig:PERSON:唐三')
    addChapter(f) // 唐三 appears in a third document; 圣魂村 crosses the mention floor
    await sweepScope(f.d1, f.scopeId, { force: true })
    const suggest = (await listReviews(f.d1, { scopeId: f.scopeId })).find((x) => x.decision === 'suggest')
    expect(suggest?.delta.newEntities?.map((e) => e.label)).toEqual(['圣魂村'])
  })

  it('announces nothing against a snapshot taken before eligibility was recorded', async () => {
    const f = buildWikiFixture()
    const legacy = Object.fromEntries(Object.entries(scopeFactMap(await loadScopeGraph(f.d1, f.scopeId))).filter(([k]) => !k.startsWith('elig:')))
    await setScopeBaseline(f.d1, f.scopeId, legacy, factMapFp(legacy))
    addChapter(f)
    await sweepScope(f.d1, f.scopeId, { force: true })
    expect((await listReviews(f.d1, { scopeId: f.scopeId })).filter((x) => x.decision === 'suggest')).toEqual([])
  })

  it('does not re-review facts the revision already used', async () => {
    const f = buildWikiFixture()
    // Snapshot first, then the chapter lands, then the page is (re)generated from the new graph.
    await sweepScope(f.d1, f.scopeId)
    addChapter(f)
    await withPage(f)
    const r = await sweepScope(f.d1, f.scopeId, { force: true })
    const reviews = await Promise.all(r.reviewIds.map((id) => getReview(f.d1, id)))
    expect(reviews.flatMap((x) => x!.delta.added)).not.toContain('rel:唐三|BORN_IN|圣魂村')
  })
})

describe('assessment', () => {
  it('parses decisions and clamps sections', () => {
    expect(parseAssessment('{"decision":"Revise","sections":[0,7,1,1],"rationale":"born in 圣魂村"}', 3)).toEqual({ decision: 'revise', sections: [0, 1], rationale: 'born in 圣魂村' })
    expect(parseAssessment('{"decision":"maybe"}', 3)).toBeNull()
  })

  it('applies by policy', () => {
    expect(autoApplies('auto', 'rewrite')).toBe(true)
    expect(autoApplies('revise-only', 'rewrite')).toBe(false)
    expect(autoApplies('revise-only', 'revise')).toBe(true)
    expect(autoApplies('manual', 'revise')).toBe(false)
    expect(autoApplies('manual', 'none')).toBe(true)
  })

  it('shows the model the article outline and the change lines', async () => {
    const f = buildWikiFixture()
    const page = await withPage(f)
    await sweepScope(f.d1, f.scopeId)
    addChapter(f)
    const r = await sweepScope(f.d1, f.scopeId, { force: true })
    const review = (await getReview(f.d1, r.reviewIds[0]))!
    const seen: ChatRequest[] = []
    const rev = (await getRevision(f.d1, (await (await import('./store')).getPage(f.d1, page.id))!.currentRevisionId!))!
    const a = await assessReview(client('{"decision":"revise","sections":[0],"rationale":"birthplace"}', seen), rev, review.delta, '唐三')
    expect(a.decision).toBe('revise')
    expect(seen[0].messages[1].content).toContain('[1] Skills')
    expect(seen[0].messages[1].content).toContain('+ 唐三 —BORN_IN→ 圣魂村')
  })
})

describe('update mode', () => {
  it('revises from the previous text with the changes and their evidence, and records the review', async () => {
    const f = buildWikiFixture()
    const page = await withPage(f)
    await saveConfig(f.d1, f.scopeId, { reviewPolicy: 'auto' })
    await sweepScope(f.d1, f.scopeId)
    const { chunk } = addChapter(f)
    const r = await sweepScope(f.d1, f.scopeId, { force: true })
    const seen: ChatRequest[] = []
    const draft = await draftPage(
      f.d1,
      { pageId: page.id, mode: 'update', sections: [0], reviewId: r.reviewIds[0] },
      { client: client('[[唐三|Tang San]] is a disciple of [[唐门|the Tang Sect]].[E1] He was born in [[圣魂村|Shenghun Village]].[E5]\n\n## Skills\nHe practises [[玄天功|Xuantian Gong]].[E1]', seen), strategy: 'kg-1hop' },
    )
    const prompt = seen[0].messages[1].content
    expect(prompt).toContain('GRAPH CHANGES SINCE THE PREVIOUS REVISION')
    expect(prompt).toContain('TASK: Update the previous revision')
    expect(prompt).toContain('mainly in "(lead)"')
    expect(draft.context.passages.some((p) => p.chunkId === chunk)).toBe(true)
    // Old passages keep their ids.
    expect(draft.context.passages[0].id).toBe('E1')
    const revId = await saveDraft(f.d1, draft, null)
    expect((await getRevision(f.d1, revId))?.reviewId).toBe(r.reviewIds[0])
    expect((await getScopeState(f.d1, f.scopeId))?.pendingFp).toBeNull()
  })
})
