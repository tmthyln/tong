import { describe, expect, it } from 'vitest'
import wikiRoutes from './wiki'
import { buildWikiFixture } from '../lib/wiki/fixture.test-helper'

function setup() {
  const f = buildWikiFixture()
  const created: unknown[] = []
  const env = {
    DB: f.d1,
    GENERATE_WIKI_WORKFLOW: {
      async create(opts: unknown) {
        created.push(opts)
        return { id: `wf-${created.length}` }
      },
    },
  } as unknown as Env
  const req = (path: string, init: RequestInit = {}, user = 'user:alice') =>
    wikiRoutes.request(path, { ...init, headers: { 'content-type': 'application/json', cookie: `session=${user}`, ...(init.headers ?? {}) } }, env)
  return { f, env, created, req }
}

describe('wiki routes', () => {
  it('lists candidates and creates + generates pages', async () => {
    const { f, created, req } = setup()
    const scope = await (await req(`/scope/${f.scopeId}`)).json<{ candidates: Array<{ label: string; entityId: number; pageId: number | null }> }>()
    expect(scope.candidates[0]).toMatchObject({ label: '唐三', pageId: null })

    const denied = await req(`/scope/${f.scopeId}/pages`, { method: 'POST', body: JSON.stringify({ entityIds: [f.tangsan] }) }, 'public')
    expect(denied.status).toBe(401)

    const res = await req(`/scope/${f.scopeId}/pages`, { method: 'POST', body: JSON.stringify({ entityIds: [f.tangsan, f.dShA] }) })
    expect(res.status).toBe(201)
    const { pageIds } = await res.json<{ pageIds: number[] }>()
    expect(pageIds).toHaveLength(2)
    expect(created[0]).toMatchObject({ params: { scopeId: f.scopeId, pageIds, mode: 'full', userId: 'user:alice' } })

    const again = await (await req(`/scope/${f.scopeId}`)).json<{ candidates: Array<{ label: string; pageId: number | null }>; pages: Array<{ status: string; orphaned: boolean }> }>()
    expect(again.candidates.find((x) => x.label === '唐三')?.pageId).toBe(pageIds[0])
    expect(again.pages.every((p) => p.status === 'pending' && !p.orphaned)).toBe(true)
  })

  it('serves a page with a live infobox and accepts feedback', async () => {
    const { f, req, created } = setup()
    const { pageIds } = await (await req(`/scope/${f.scopeId}/pages`, { method: 'POST', body: JSON.stringify({ entityIds: [f.tangsan], generate: false }) })).json<{ pageIds: number[] }>()
    expect(created).toHaveLength(0)
    const page = await (await req(`/page/${pageIds[0]}`)).json<{ revision: unknown; infobox: Array<{ label: string }>; links: Record<string, { pageId: number | null }> }>()
    expect(page.revision).toBeNull()
    expect(page.infobox.map((r) => r.label)).toContain('Member of')

    expect((await req(`/page/${pageIds[0]}/generate`, { method: 'POST', body: JSON.stringify({ mode: 'feedback' }) })).status).toBe(400)
    const fb = await req(`/page/${pageIds[0]}/feedback`, { method: 'POST', body: JSON.stringify({ comment: 'Mention his father', kind: 'suggestion' }) })
    expect(fb.status).toBe(201)
    const passages = await (await req(`/scope/${f.scopeId}/passages`, { method: 'POST', body: JSON.stringify({ chunkIds: [f.chunks.a0], entityIds: [f.tangsan] }) })).json<{ passages: Array<{ highlights: unknown[]; quotes: unknown[] }> }>()
    expect(passages.passages[0].highlights.length).toBeGreaterThan(0)
    expect(passages.passages[0].quotes.length).toBeGreaterThan(0)
  })
})
