import { describe, expect, it } from 'vitest'
import type { ChatRequest, LlmClient } from '../extraction/llm'
import { buildWikiFixture, type WikiFixture } from './fixture.test-helper'
import { loadScopeGraph } from './graph'
import { draftPage, saveDraft } from './pipeline'
import { ensurePage, getRevision } from './store'
import { addPost, createThread, getThread, listThreads, setThreadStatus, syncVerifierThreads, verifierFingerprint } from './talk'
import { findSection, incorporateProposals, parseCritiques, parseEditorReply, respondToThread, runCritic, sectionFp, spliceProposals, unmentionedFacts } from './talk-agents'

/** Answers each call with the next scripted reply; verifier calls get "supported" for every claim. */
function scripted(replies: string[], seen: ChatRequest[] = []): LlmClient {
  return {
    async chat(req) {
      seen.push(req)
      const user = req.messages[1]?.content ?? ''
      const claims = /CLAIMS:\n/.test(user) ? (user.split('CLAIMS:\n')[1].match(/^\d+\./gm) ?? []).length : 0
      const content = claims ? JSON.stringify({ verdicts: Array.from({ length: claims }, (_, i) => ({ id: i + 1, verdict: 'supported', relevant: [] })) }) : (replies.shift() ?? '{}')
      return { model: req.model, content, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, neurons: 1 }, latencyMs: 0 }
    },
  }
}

async function pageWithRevision(f: WikiFixture, article = '[[唐三|Tang San]] is a disciple of [[唐门|the Tang Sect]].[E1]\n\n## Skills\nHe practises [[玄天功|Xuantian Gong]].[E1]') {
  const g = await loadScopeGraph(f.d1, f.scopeId)
  const ts = g.entities.get(f.tangsan)!
  const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })
  const draft = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client: scripted([article]), strategy: 'kg-1hop' })
  const revisionId = await saveDraft(f.d1, draft, null)
  return { page, revisionId, graph: g }
}

describe('talk store', () => {
  it('keeps threads with their posts and records status changes as posts', async () => {
    const f = buildWikiFixture()
    const { page, revisionId } = await pageWithRevision(f)
    const t = await createThread(f.d1, { pageId: page.id, revisionId, sectionOrdinal: 1, sectionHeading: 'Skills', quote: 'Xuantian Gong', kind: 'question', topic: 'Is this his?', body: 'Is 玄天功 his own art?', author: 'user:1' })
    await addPost(f.d1, { threadId: t.id, author: 'user:2', body: 'I think so.' })
    await setThreadStatus(f.d1, t.id, 'resolved', { author: 'user:1', note: 'Settled.' })
    const got = (await getThread(f.d1, t.id))!
    expect(got).toMatchObject({ status: 'resolved', sectionHeading: 'Skills', kind: 'question' })
    expect(got.posts.map((p) => [p.kind, p.body])).toEqual([
      ['comment', 'Is 玄天功 his own art?'],
      ['comment', 'I think so.'],
      ['status', 'Settled.'],
    ])
    expect(await listThreads(f.d1, page.id, { status: ['open'] })).toEqual([])
  })
})

describe('verifier threads', () => {
  it('opens one thread per unsupported sentence and resolves it once the sentence is gone', async () => {
    const f = buildWikiFixture()
    const { page, revisionId } = await pageWithRevision(f)
    const rev = (await getRevision(f.d1, revisionId))!
    const bad = rev.sections.map((s, i) => (i === 1 ? { ...s, sentences: s.sentences.map((t) => ({ ...t, verdict: 'unsupported' as const })) } : s))
    expect(await syncVerifierThreads(f.d1, page.id, revisionId, bad)).toEqual({ opened: 1, resolved: 0 })
    expect(await syncVerifierThreads(f.d1, page.id, revisionId, bad)).toEqual({ opened: 0, resolved: 0 })
    const [t] = await listThreads(f.d1, page.id)
    expect(t).toMatchObject({ author: 'agent:verifier', kind: 'critique', sectionHeading: 'Skills', fingerprint: verifierFingerprint(rev.sections[1].sentences[0].md) })
    expect(t.topic).toContain('Unsupported: He practises Xuantian Gong.')
    expect(await syncVerifierThreads(f.d1, page.id, revisionId, rev.sections)).toEqual({ opened: 0, resolved: 1 })
    expect((await getThread(f.d1, t.id))!.status).toBe('resolved')
  })
})

describe('critic', () => {
  it('parses critiques defensively', () => {
    const c = parseCritiques('{"critiques":[{"kind":"missing","section":"Skills","quote":"","problem":"No birthplace.","evidence":["E2","x"],"severity":"high"},{"kind":"bogus","problem":"Vague."},{"kind":"missing"}]}')
    expect(c).toEqual([
      { kind: 'missing', section: 'Skills', quote: null, problem: 'No birthplace.', evidence: ['E2'], severity: 'high' },
      { kind: 'unclear', section: null, quote: null, problem: 'Vague.', evidence: [], severity: 'medium' },
    ])
    expect(parseCritiques('nonsense')).toEqual([])
  })

  it('posts critiques as threads anchored to sections, once', async () => {
    const f = buildWikiFixture()
    const { page, graph } = await pageWithRevision(f)
    const answer = '{"critiques":[{"kind":"missing","section":"(lead)","quote":"","problem":"His father 唐昊 is not mentioned.","evidence":["E1"],"severity":"high"},{"kind":"unclear","section":"## skills","quote":"Xuantian Gong","problem":"Name the art in Chinese too.","evidence":[],"severity":"low"}]}'
    const seen: ChatRequest[] = []
    const threads = await runCritic(f.d1, scripted([answer], seen), { pageId: page.id })
    expect(threads.map((t) => [t.sectionOrdinal, t.author, t.topic.split(':')[0]])).toEqual([
      [0, 'agent:critic', 'missing'],
      [1, 'agent:critic', 'unclear'],
    ])
    // The hint list names the city the article never mentions (and drops it once named).
    expect(seen[0].messages[1].content).toContain('- 唐三 —LOCATED_IN→ 诺丁城 (1 evidence)')
    expect(unmentionedFacts(graph, f.tangsan, [{ md: 'He went to 诺丁城.', sentences: [] }]).join('\n')).not.toContain('诺丁城')
    // Second run: the open topics are passed on, and the same critique is not posted twice.
    const again = await runCritic(f.d1, scripted([answer], seen), { pageId: page.id })
    expect(again).toEqual([])
    expect(seen[1].messages[1].content).toContain('OPEN TOPICS')
  })
})

describe('editor and incorporation', () => {
  it('parses replies; finds sections by loose labels', () => {
    expect(parseEditorReply('{"stance":"agree","reply":"Yes [E1].","proposal":[{"section":"Skills","markdown":"New.[E1]"},{"section":"x"}]}')).toEqual({
      stance: 'agree',
      reply: 'Yes [E1].',
      proposal: [{ section: 'Skills', markdown: 'New.[E1]' }],
    })
    expect(parseEditorReply('{"stance":"maybe","reply":""}')).toBeNull()
    const s = [
      { ordinal: 0, heading: null },
      { ordinal: 1, heading: 'Skills' },
    ]
    expect(findSection(s, '(lead)')?.ordinal).toBe(0)
    expect(findSection(s, '## "skills"')?.ordinal).toBe(1)
    expect(findSection(s, 'History')).toBeNull()
  })

  it('answers a thread with a verified proposal, splices it on acceptance and marks the thread incorporated', async () => {
    const f = buildWikiFixture()
    const { page, revisionId } = await pageWithRevision(f)
    const t = await createThread(f.d1, { pageId: page.id, revisionId, sectionOrdinal: 1, sectionHeading: 'Skills', kind: 'critique', topic: 'Also 诺丁城', body: 'He lives in 诺丁城; say so.', author: 'user:1' })
    const rev = (await getRevision(f.d1, revisionId))!
    const next = `E${rev.context.passages.length + 1}`
    const reply = JSON.stringify({ stance: 'agree', reply: 'The passages place him in 诺丁城.', proposal: [{ section: 'Skills', markdown: `He practises [[玄天功|Xuantian Gong]].[E1] He lives in [[诺丁城|Nuoding]].[${next}][E99]` }] })
    const post = await respondToThread(f.d1, scripted([reply]), { threadId: t.id })
    expect(post).toMatchObject({ author: 'agent:editor', stance: 'agree', kind: 'proposal' })
    const p = post.proposal!
    expect(p.invalidCitations).toEqual(['E99'])
    expect(p.support).toBe(1)
    expect(p.sections[0]).toMatchObject({ ordinal: 1, heading: 'Skills', baseFp: sectionFp(rev.sections[1].md) })
    expect(p.passages.map((x) => x.id)).toEqual([next]) // the 诺丁城 chunk found from the thread text

    // Not accepted yet: nothing to incorporate.
    expect(await incorporateProposals(f.d1, { pageId: page.id })).toBeNull()
    await setThreadStatus(f.d1, t.id, 'accepted', { acceptedPostId: post.id })
    const draft = (await incorporateProposals(f.d1, { pageId: page.id }))!
    expect(draft.mode).toBe('talk')
    expect(draft.sections[1].md).toContain('He lives in [[诺丁城|Nuoding]]')
    expect(draft.sections[0].md).toBe(rev.sections[0].md)
    expect(draft.context.passages.map((x) => x.id)).toContain(next)
    expect(draft.sections[1].facts.map((x) => x.key)).toContain('ent:GPE:诺丁城')
    const saved = await saveDraft(f.d1, draft, 'user:1')
    expect((await getThread(f.d1, t.id))!).toMatchObject({ status: 'incorporated', incorporatedRevisionId: saved })
  })

  it('refuses proposals whose section changed since drafting, and re-ids clashing new passages', () => {
    const base = {
      sections: [
        { ordinal: 0, heading: null, md: 'Lead.[E1]', sentences: [], facts: [] },
        { ordinal: 1, heading: 'A', md: 'Old A.[E1]', sentences: [], facts: [] },
      ],
      context: { passages: [{ id: 'E1', chunkId: 1 }] } as never,
    }
    const passage = (id: string, chunkId: number) => ({ id, chunkId }) as never
    const r = spliceProposals(base, [
      { threadId: 1, proposal: { baseRevisionId: 1, sections: [{ ordinal: 1, heading: 'A', baseFp: sectionFp('Old A.[E1]'), md: 'New A.[E2]', sentences: [] }], passages: [passage('E2', 20)], support: 1, invalidCitations: [] } },
      // Drafted against the same revision: also took E2, for a different chunk.
      { threadId: 2, proposal: { baseRevisionId: 1, sections: [{ ordinal: null, heading: 'B', baseFp: null, md: 'B.[E2]', sentences: [] }], passages: [passage('E2', 30)], support: 1, invalidCitations: [] } },
      // Same section as thread 1: outdated.
      { threadId: 3, proposal: { baseRevisionId: 1, sections: [{ ordinal: 1, heading: 'A', baseFp: sectionFp('Old A.[E1]'), md: 'Other A.', sentences: [] }], passages: [], support: 1, invalidCitations: [] } },
      // Drafted against an older text of the lead.
      { threadId: 4, proposal: { baseRevisionId: 0, sections: [{ ordinal: 0, heading: null, baseFp: sectionFp('Older lead.'), md: 'x', sentences: [] }], passages: [], support: 1, invalidCitations: [] } },
    ])
    expect(r.applied).toEqual([1, 2])
    expect(r.outdated).toEqual([3, 4])
    expect(r.sections.map((s) => s.md)).toEqual(['Lead.[E1]', 'New A.[E2]', 'B.[E3]'])
    expect(r.context.passages.map((p) => `${p.id}:${p.chunkId}`)).toEqual(['E1:1', 'E2:20', 'E3:30'])
  })
})

describe('outdated proposals', () => {
  it('reopens an outdated thread when the editor drafts against the current revision', async () => {
    const f = buildWikiFixture()
    const { page, revisionId } = await pageWithRevision(f)
    const t = await createThread(f.d1, { pageId: page.id, revisionId, sectionOrdinal: 1, sectionHeading: 'Skills', kind: 'critique', topic: 't', body: 'Fix it.', author: 'user:1' })
    await setThreadStatus(f.d1, t.id, 'outdated', { acceptedPostId: 99 })
    const reply = JSON.stringify({ stance: 'agree', reply: 'Redrafted.', proposal: [{ section: 'Skills', markdown: 'He practises [[玄天功|Xuantian Gong]] daily.[E1]' }] })
    await respondToThread(f.d1, scripted([reply]), { threadId: t.id })
    expect(await getThread(f.d1, t.id)).toMatchObject({ status: 'open', acceptedPostId: null })
  })
})
