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

  it('serves a page with a live infobox and accepts feedback (as talk)', async () => {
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

describe('wiki review routes', () => {
  it('sweeps on demand, applies queued reviews and dismisses others', async () => {
    const { f, created, req } = setup()
    const { pageIds } = await (await req(`/scope/${f.scopeId}/pages`, { method: 'POST', body: JSON.stringify({ entityIds: [f.tangsan], generate: false }) })).json<{ pageIds: number[] }>()
    // First sweep only takes the baseline.
    expect((await (await req(`/scope/${f.scopeId}/review`, { method: 'POST' })).json<{ status: string }>()).status).toBe('initialized')
    // Give the page a revision, then change the graph.
    const { draftPage, saveDraft } = await import('../lib/wiki/pipeline')
    const fake = { async chat(r: { model: string }) { return { model: r.model, content: '[[唐三|Tang San]] joined [[唐门|the sect]].[E1]', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 } } }
    await saveDraft(f.d1, await draftPage(f.d1, { pageId: pageIds[0], mode: 'full' }, { client: fake, strategy: 'kg-1hop' }), null)
    f.db.prepare(`DELETE FROM extracted_relationship WHERE edge_type = 'MEMBER_OF'`).run()
    const sweep = await (await req(`/scope/${f.scopeId}/review`, { method: 'POST' })).json<{ status: string; reviewIds: number[]; workflowId: string }>()
    expect(sweep.status).toBe('reviewed')
    expect(created.at(-1)).toMatchObject({ params: { reviewIds: sweep.reviewIds, pageIds: [] } })

    const { updateReview } = await import('../lib/wiki/store')
    await updateReview(f.d1, sweep.reviewIds[0], { decision: 'revise', status: 'queued' })
    const applied = await req(`/review/${sweep.reviewIds[0]}/apply`, { method: 'POST' })
    expect(applied.status).toBe(202)
    expect(created.at(-1)).toMatchObject({ params: { reviewIds: [sweep.reviewIds[0]], approved: true } })
    expect((await req(`/review/${sweep.reviewIds[0]}/apply`, { method: 'POST' })).status).toBe(409)
    expect((await req(`/review/${sweep.reviewIds[0]}/dismiss`, { method: 'POST' })).status).toBe(200)

    const page = await (await req(`/page/${pageIds[0]}`)).json<{ reviews: Array<{ status: string }> }>()
    expect(page.reviews[0].status).toBe('dismissed')
  })
})

describe('wiki talk routes', () => {
  it('opens threads (also via the feedback wrapper), starts agents, accepts and incorporates proposals', async () => {
    const { f, created, req } = setup()
    const { pageIds } = await (await req(`/scope/${f.scopeId}/pages`, { method: 'POST', body: JSON.stringify({ entityIds: [f.tangsan], generate: false }) })).json<{ pageIds: number[] }>()
    const pageId = pageIds[0]
    const { draftPage, saveDraft } = await import('../lib/wiki/pipeline')
    const fake = { async chat(r: { model: string }) { return { model: r.model, content: 'Lead.[E1]\n\n## Skills\nHe trains.[E1]', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 0 } } }
    const revisionId = await saveDraft(f.d1, await draftPage(f.d1, { pageId, mode: 'full' }, { client: fake, strategy: 'kg-1hop' }), null)

    expect((await req(`/page/${pageId}/talk`, { method: 'POST', body: JSON.stringify({ body: 'x' }) }, 'public')).status).toBe(401)
    const opened = await req(`/page/${pageId}/talk`, { method: 'POST', body: JSON.stringify({ body: 'Say what he trains.\nDetails…', sectionOrdinal: 1, quote: 'He trains.' }) })
    expect(opened.status).toBe(201)
    const { thread } = await opened.json<{ thread: { id: number; topic: string; sectionHeading: string; author: string; revisionId: number } }>()
    expect(thread).toMatchObject({ topic: 'Say what he trains.', sectionHeading: 'Skills', author: 'user:alice', revisionId })
    expect((await req(`/page/${pageId}/feedback`, { method: 'POST', body: JSON.stringify({ comment: 'Mention his father', kind: 'question' }) })).status).toBe(201)
    expect((await req(`/talk/${thread.id}/posts`, { method: 'POST', body: JSON.stringify({ body: 'Agreed.' }) })).status).toBe(201)

    expect((await req(`/talk/${thread.id}/editor`, { method: 'POST' })).status).toBe(202)
    expect(created.at(-1)).toMatchObject({ params: { pageIds: [], talk: { editor: [thread.id] } } })
    expect((await req(`/page/${pageId}/critic`, { method: 'POST', body: JSON.stringify({ draft: true }) })).status).toBe(202)
    expect(created.at(-1)).toMatchObject({ params: { talk: { critic: [pageId], draftCritiques: true } } })

    // A comment is not a proposal; an editor proposal post is.
    const talk1 = await (await req(`/page/${pageId}/talk`)).json<{ talk: Array<{ id: number; kind: string; posts: Array<{ id: number }> }> }>()
    const t = talk1.talk.find((x) => x.id === thread.id)!
    expect((await req(`/talk/post/${t.posts[0].id}/accept`, { method: 'POST' })).status).toBe(400)
    const { addPost } = await import('../lib/wiki/talk')
    const { sectionFp } = await import('../lib/wiki/talk-agents')
    const rev = (await (await import('../lib/wiki/store')).getRevision(f.d1, revisionId))!
    const post = await addPost(f.d1, {
      threadId: thread.id,
      author: 'agent:editor',
      body: 'Proposal.',
      stance: 'agree',
      proposal: { baseRevisionId: revisionId, sections: [{ ordinal: 1, heading: 'Skills', baseFp: sectionFp(rev.sections[1].md), md: 'He trains in 玄天功.[E1]', sentences: [{ p: 0, md: 'He trains in 玄天功.[E1]', citations: ['E1'], links: [], verdict: 'supported' }] }], passages: [], support: 1, invalidCitations: [] },
    })
    // Nothing accepted yet.
    expect((await req(`/page/${pageId}/incorporate`, { method: 'POST' })).status).toBe(409)
    expect((await req(`/talk/post/${post.id}/accept`, { method: 'POST' })).status).toBe(200)
    const inc = await (await req(`/page/${pageId}/incorporate`, { method: 'POST' })).json<{ revisionId: number; incorporated: number[]; talk: Array<{ id: number; status: string }> }>()
    expect(inc.incorporated).toEqual([thread.id])
    expect(inc.talk.find((x) => x.id === thread.id)?.status).toBe('incorporated')
    const page = await (await req(`/page/${pageId}`)).json<{ revision: { mode: string; threadIds: number[]; sections: Array<{ md: string }> }; talk: unknown[] }>()
    expect(page.revision).toMatchObject({ mode: 'talk', threadIds: [thread.id] })
    expect(page.revision.sections[1].md).toBe('He trains in 玄天功.[E1]')

    // Decline the other thread via the feedback wrapper, reopen it with PATCH.
    const other = inc.talk.find((x) => x.id !== thread.id)!
    expect((await req(`/feedback/${other.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'dismissed' }) })).status).toBe(200)
    const reopened = await (await req(`/talk/${other.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'open', note: 'still relevant' }) })).json<{ thread: { status: string; posts: Array<{ body: string }> } }>()
    expect(reopened.thread.status).toBe('open')
    expect(reopened.thread.posts.at(-1)?.body).toBe('Reopened: still relevant')
  })
})
