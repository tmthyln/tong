import { describe, expect, it } from 'vitest'
import { buildWikiFixture } from './fixture.test-helper'
import { loadScopeGraph, neighboursOf, relationsOf, resolvePageEntity } from './graph'
import { rankEntities, selectPages } from './selection'
import { assembleContext, evidenceOrder, locateQuote, roundRobinByDocument, STRATEGIES } from './context'

describe('loadScopeGraph', () => {
  it('lifts mentions through document entities to the scope entity', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ts = g.entities.get(f.tangsan)!
    expect(ts.label).toBe('唐三')
    expect(ts.mentions).toHaveLength(5)
    expect(ts.documentIds).toEqual([f.docA, f.docB])
    expect(ts.aliases[0]).toEqual({ text: '唐三', count: 4 })
    expect(ts.aliases.map((a) => a.text)).toContain('小三')
  })

  it('consolidates drifted same-label duplicates into one entity', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const owner = g.ownerOf.get(f.dShA)
    expect(owner).toBe(g.ownerOf.get(f.dShB))
    expect(g.entities.get(owner!)!.documentIds).toEqual([f.docA, f.docB])
    expect([...g.entities.values()].filter((e) => e.label === '圣魂村')).toHaveLength(1)
  })

  it('aggregates relations by (from, edge, to) with every evidence row', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const rels = relationsOf(g, f.tangsan)
    expect(rels.map((r) => r.key).sort()).toEqual([
      'rel:唐三|HAS_ABILITY|玄天功',
      'rel:唐三|HAS_ABILITY|锻造',
      'rel:唐三|LOCATED_IN|诺丁城',
      'rel:唐三|MEMBER_OF|唐门',
    ])
    const member = rels.find((r) => r.edgeType === 'MEMBER_OF')!
    expect(member.evidence[0].chunkIds).toEqual([f.chunks.a0])
    expect(member.evidence[0].explanation).toBe('唐三是唐门弟子')
    expect(neighboursOf(g, f.tangsan).size).toBe(4)
  })
})

describe('resolvePageEntity', () => {
  it('keeps the stored id when it still names the entity', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    expect(resolvePageEntity(g, { entityId: f.tangsan, label: '唐三', type: 'PERSON', aliases: [] })?.id).toBe(f.tangsan)
  })

  it('re-binds by alias when the id is gone', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    expect(resolvePageEntity(g, { entityId: 999999, label: '唐三', type: 'PERSON', aliases: ['小三'] })?.id).toBe(f.tangsan)
    expect(resolvePageEntity(g, { entityId: null, label: '小三', type: 'PERSON', aliases: [] })?.id).toBe(f.tangsan)
    expect(resolvePageEntity(g, { entityId: null, label: '不存在', type: 'PERSON', aliases: [] })).toBeNull()
  })
})

describe('selection', () => {
  it('ranks the protagonist first and drops ineligible types', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ranked = rankEntities(g)
    expect(ranked[0].label).toBe('唐三')
    expect(ranked[0].eligible).toBe(true)
    expect(selectPages(g).map((c) => c.label)).toEqual(['唐三'])
    expect(selectPages(g, { minMentions: 2 }).map((c) => c.label)).toEqual(['唐三', '圣魂村', '诺丁城'])
    expect(selectPages(g, { minMentions: 2, excludedTypes: ['LOCATION'] }).map((c) => c.label)).toEqual(['唐三', '诺丁城'])
  })
})

describe('assembleContext', () => {
  it('gives every strategy numbered passages in reading order', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    for (const strategy of STRATEGIES) {
      const retrieve = async () => [f.chunks.b1, f.chunks.a0]
      const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy, retrieve })
      expect(ctx.passages.length, strategy).toBeGreaterThan(0)
      expect(ctx.passages.map((p) => p.id)).toEqual(ctx.passages.map((_, i) => `E${i + 1}`))
      const order = ctx.passages.map((p) => [p.documentId === f.docA ? 0 : 1, p.chunkOrder])
      expect(order).toEqual([...order].sort((a, b) => a[0] - b[0] || a[1] - b[1]))
      expect(ctx.entities[0].id).toBe(f.tangsan)
    }
  })

  it('shows facts only to graph strategies, with their passages', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const kg = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-1hop' })
    const member = kg.facts.find((x) => x.edgeType === 'MEMBER_OF')!
    const a0 = kg.passages.find((p) => p.chunkId === f.chunks.a0)!
    expect(member.passageIds).toEqual([a0.id])
    expect(a0.factKeys).toContain('rel:唐三|MEMBER_OF|唐门')
    expect(a0.quotes.find((q) => q.factKey === member.key)).toEqual({ start: 0, end: 7, factKey: member.key })
    expect(a0.highlights.filter((h) => h.entityId === f.tangsan)).toHaveLength(2)
    expect(kg.stats.coveredOneHopFacts).toBe(4)

    const mentions = await assembleContext(f.d1, g, f.tangsan, { strategy: 'mentions' })
    expect(mentions.facts).toEqual([])
    // Fact keys are still computed for staleness.
    expect(mentions.passages.find((p) => p.chunkId === f.chunks.a0)!.factKeys).toContain('rel:唐三|MEMBER_OF|唐门')
  })

  it('respects the budget but always includes at least one passage', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-cover', budgetChars: 20 })
    expect(ctx.passages).toHaveLength(1)
    const all = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-cover' })
    expect(all.stats.coveredDocuments).toBe(2)
  })

  it('puts feedback chunks first', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy: 'mentions', extraChunkIds: [f.chunks.b1], budgetChars: 40 })
    expect(ctx.passages.map((p) => p.reason)).toContain('feedback')
  })
})

describe('helpers', () => {
  it('locates ellipsis-split quotes', () => {
    expect(locateQuote('唐昊是唐三的父亲，住在圣魂村。', '唐昊...住在圣魂村')).toEqual([
      { start: 0, end: 2 },
      { start: 9, end: 14 },
    ])
    expect(locateQuote('abc', '…')).toEqual([])
  })

  it('round-robins across documents', () => {
    const doc = new Map([[1, 'a'], [2, 'a'], [3, 'b'], [4, 'a'], [5, 'b']])
    expect(roundRobinByDocument([1, 2, 3, 4, 5], (id) => (doc.get(id) === 'a' ? 1 : 2))).toEqual([1, 3, 2, 5, 4])
  })

  it('orders evidence one chunk per relation per pass', () => {
    const r = (key: string, chunks: number[][]) => ({
      key,
      from: 1,
      to: 2,
      edgeType: 'X',
      evidence: chunks.map((c, i) => ({ relationshipId: i, documentId: 1, chunkIds: c, explanation: null, fromMentionId: 0, toMentionId: 0 })),
    })
    expect(evidenceOrder([r('a', [[1], [2]]), r('b', [[3, 4]])])).toEqual([1, 3, 2, 4])
  })
})
