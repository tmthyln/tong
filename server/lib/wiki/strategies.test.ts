import { describe, expect, it } from 'vitest'
import type { ChatRequest, LlmClient } from '../extraction/llm'
import { buildWikiFixture } from './fixture.test-helper'
import { loadScopeGraph } from './graph'
import { assembleContext } from './context'
import { crawlGraph, edgeWeight } from './crawl'
import { parseRequests, researchContext, researchSystemPrompt } from './research'
import { buildMessages } from './generate'

const label = (g: Awaited<ReturnType<typeof loadScopeGraph>>, id: number) => g.entities.get(id)!.label

describe('kg-crawl', () => {
  it('crawls past one-hop neighbours, and stops at entities that have their own page', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const open = await crawlGraph(g, f.tangsan)
    const visited = [...open.nodes.values()].map((n) => [label(g, n.id), n.depth])
    expect(visited).toContainEqual(['法斯诺行省', 2]) // via 诺丁城
    const nuoding = [...g.entities.values()].find((e) => e.label === '诺丁城')!
    const bounded = await crawlGraph(g, f.tangsan, { boundaries: new Set([nuoding.id]) })
    expect(bounded.nodes.get(nuoding.id)?.expanded).toBe(false)
    expect([...bounded.nodes.values()].map((n) => label(g, n.id))).not.toContain('法斯诺行省')
  })

  it('follows semantically close directions first when vectors are available', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    // a0 (唐门, 玄天功) points one way, b0 (诺丁城, 锻造) another; the subject averages a0, a1, b0.
    const vec = new Map([
      [f.chunks.a0, [1, 0]],
      [f.chunks.a1, [1, 0]],
      [f.chunks.b0, [0, 1]],
      [f.chunks.b1, [0, 1]],
    ])
    const r = await crawlGraph(g, f.tangsan, { vectors: async (ids) => new Map(ids.filter((i) => vec.has(i)).map((i) => [i, vec.get(i)!])) })
    const p = (l: string) => [...r.nodes.values()].find((n) => label(g, n.id) === l)!.priority
    expect(p('唐门')).toBeGreaterThan(p('诺丁城'))
    expect(r.relations[0].score).toBeGreaterThan(r.relations.at(-1)!.score)
    expect(edgeWeight(1)).toBeCloseTo(1 - Math.exp(-0.5))
  })

  it('builds a context with crawl facts, passages and boundary marks for the writer', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const nuoding = [...g.entities.values()].find((e) => e.label === '诺丁城')!
    const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-crawl', pagedEntityIds: new Set([nuoding.id]) })
    expect(ctx.crawl?.find((n) => n.id === nuoding.id)?.expanded).toBe(false)
    expect(ctx.facts.map((x) => x.key)).toContain('rel:唐三|LOCATED_IN|诺丁城')
    expect(ctx.passages.length).toBeGreaterThan(0)
    expect(ctx.entities.find((e) => e.id === nuoding.id)?.hasPage).toBe(true)
    const [sys, user] = buildMessages({ context: ctx })
    expect(user.content).toContain('- 诺丁城 | GPE | OWN PAGE')
    expect(sys.content).toContain('Entities marked OWN PAGE')
  })
})

describe('agentic research', () => {
  it('parses requests defensively', () => {
    expect(parseRequests('{"requests":[{"tool":"search_text","args":{"term":"圣魂村"},"reason":"birthplace"},{"tool":"rm -rf","args":{}}]}')).toEqual({
      requests: [{ tool: 'search_text', args: { term: '圣魂村' }, reason: 'birthplace' }],
      done: false,
    })
    expect(parseRequests('{"requests":[],"done":true}').done).toBe(true)
    expect(parseRequests('garbage').done).toBe(true)
  })

  it('runs tool requests, appends passages under new ids and keeps the trail', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const start = await assembleContext(f.d1, g, f.tangsan, { strategy: 'agentic', budgetChars: 20 })
    expect(start.passages).toHaveLength(1)
    const answers = [
      '{"requests":[{"tool":"search_text","args":{"term":"法斯诺行省"},"reason":"province"},{"tool":"crawl","args":{"entity":"诺丁城"}},{"tool":"entity","args":{"label":"小三"}}]}',
      '{"requests":[],"done":true}',
    ]
    const seen: ChatRequest[] = []
    const client: LlmClient = {
      async chat(req) {
        seen.push(req)
        return { model: req.model, content: answers.shift()!, finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, neurons: 1 }, latencyMs: 0 }
      },
    }
    const { context, usage } = await researchContext(f.d1, g, start, client)
    expect(seen).toHaveLength(2)
    expect(seen[0].messages[1].content).toContain('[no passage yet]')
    expect(context.passages.map((p) => p.chunkId)).toContain(f.chunks.b1)
    const added = context.passages.find((p) => p.chunkId === f.chunks.b1)!
    expect(added.id).toBe(`E${start.passages.length + 1}`)
    expect(added.reason).toBe('research:search_text')
    expect(context.research?.map((r) => r.tool)).toEqual(['search_text', 'crawl', 'entity'])
    expect(context.research?.[2].note).toContain('唐三 (PERSON)')
    expect(context.facts.map((x) => x.key)).toContain('rel:诺丁城|LOCATED_IN|法斯诺行省')
    expect(usage.neurons).toBe(2)
  })

  it('offers only the allowed tools (ablation) and drops requests for others', async () => {
    expect(researchSystemPrompt(['search_text'])).toContain('"search_text"')
    expect(researchSystemPrompt(['search_text'])).not.toContain('"crawl"')
    expect(parseRequests('{"requests":[{"tool":"crawl","args":{"entity":"诺丁城"}},{"tool":"search_text","args":{"term":"x"}}]}', ['search_text']).requests.map((r) => r.tool)).toEqual([
      'search_text',
    ])

    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const start = await assembleContext(f.d1, g, f.tangsan, { strategy: 'agentic', budgetChars: 20 })
    const seen: ChatRequest[] = []
    const client: LlmClient = {
      async chat(req) {
        seen.push(req)
        return { model: req.model, content: '{"requests":[{"tool":"crawl","args":{"entity":"诺丁城"}}]}', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, neurons: 1 }, latencyMs: 0 }
      },
    }
    // Only crawl requests come back, and crawl is not on offer: every round is "done".
    const textOnly = await researchContext(f.d1, g, start, client, { tools: ['search_text'] })
    expect(seen).toHaveLength(1)
    expect(textOnly.context.research).toEqual([])
    // No tools: no research call at all, the starting context unchanged.
    const none = await researchContext(f.d1, g, start, client, { tools: [] })
    expect(seen).toHaveLength(1)
    expect(none.context.passages).toEqual(start.passages)
  })
})
