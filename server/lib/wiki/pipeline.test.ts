import { describe, expect, it } from 'vitest'
import type { ChatRequest, LlmClient } from '../extraction/llm'
import { buildWikiFixture } from './fixture.test-helper'
import { fixtures } from '../testing/sqlite-d1'
import { loadScopeGraph } from './graph'
import { parseArticle, plainText, splitNotes, splitSentences } from './parse'
import { buildInfobox } from './infobox'
import { draftPage, mergeContexts, saveDraft, verifyDraft } from './pipeline'
import { ensurePage, getRevision } from './store'
import { addPost, createThread, getThread, listThreads } from './talk'
import { citationMetrics, parseVerdicts } from './verify'
import { buildMessages } from './generate'

describe('parse', () => {
  it('splits sentences keeping trailing citations and links intact', () => {
    expect(splitSentences('He joined [[唐门|the Tang Sect.]] early.[E1][E2] Then he left. [E3] Version 3.5 shipped.')).toEqual([
      'He joined [[唐门|the Tang Sect.]] early.[E1][E2]',
      'Then he left. [E3]',
      'Version 3.5 shipped.',
    ])
    expect(splitSentences('唐三是唐门弟子。[E1]他修炼玄天功！[E2]')).toEqual(['唐三是唐门弟子。[E1]', '他修炼玄天功！[E2]'])
  })

  it('parses sections, citations, links and notes', () => {
    const raw = `# 唐三\n[[唐三|Tang San]] is a member of [[唐门|the Tang Sect]].[E1][E9]\n\n## Abilities\n- Practises [[玄天功|Xuantian Gong]].[E1]\n- Knows [[不存在|nothing]].\n\nNOTES: could not confirm his age.`
    const p = parseArticle(raw, { validCitations: new Set(['E1']), resolveLink: (l) => ({ 唐三: 1, 唐门: 2, 玄天功: 3 })[l] ?? null })
    expect(p.notes).toBe('could not confirm his age.')
    expect(p.sections.map((s) => s.heading)).toEqual([null, 'Abilities'])
    expect(p.sections[0].sentences[0]).toMatchObject({ citations: ['E1'], links: [1, 2] })
    expect(p.sections[0].sentences[0].md).not.toContain('[E9]')
    expect(p.invalidCitations).toEqual(['E9'])
    expect(p.unresolvedLinks).toEqual(['不存在'])
    expect(p.sections[1].sentences.map((s) => s.list)).toEqual([true, true])
    expect(plainText(p.sections[1].sentences[0].md)).toBe('Practises Xuantian Gong.')
  })

  it('adds an empty lead when the model starts with a heading', () => {
    const p = parseArticle('## Background\nText.[E1]', { validCitations: new Set(['E1']), resolveLink: () => null })
    expect(p.sections.map((s) => s.heading)).toEqual([null, 'Background'])
    expect(splitNotes('```markdown\nBody\n```').article).toBe('Body')
  })
})

describe('verdict parsing and metrics', () => {
  it('normalises verdict labels and ignores out-of-range ids', () => {
    const m = parseVerdicts('{"verdicts":[{"id":1,"verdict":"Supported","relevant":["[E1]"]},{"id":2,"verdict":"not supported"},{"id":9,"verdict":"supported"}]}', 2)
    expect(m.get(1)).toEqual({ verdict: 'supported', relevant: ['E1'] })
    expect(m.get(2)?.verdict).toBe('unsupported')
    expect(m.has(9)).toBe(false)
  })
})

/** Fake LLM: canned article for generation, "supported" for every claim when judging. */
function fakeClient(article: string, seen: ChatRequest[] = []): LlmClient {
  return {
    async chat(req) {
      seen.push(req)
      const judging = req.messages[0].content.startsWith('You check citations')
      let content = article
      if (judging) {
        const n = (req.messages[1].content.match(/^\d+\. /gm) ?? []).length
        content = JSON.stringify({ verdicts: Array.from({ length: n }, (_, i) => ({ id: i + 1, verdict: i === 0 ? 'supported' : 'partial', relevant: [] })) })
      }
      return { model: req.model, content, finishReason: 'stop', usage: { promptTokens: 100, completionTokens: 50, cachedPromptTokens: 0, neurons: 10 }, latencyMs: 5 }
    },
  }
}

describe('pipeline', () => {
  it('drafts, verifies and saves a revision with section facts', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ts = g.entities.get(f.tangsan)!
    const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: ts.aliases.map((a) => a.text) })
    expect((await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })).id).toBe(page.id)

    const seen: ChatRequest[] = []
    const article = `[[唐三|Tang San]] is a disciple of [[唐门|the Tang Sect]].[E1]\n\n## Abilities\nHe practises [[玄天功|Xuantian Gong]].[E1] He studies smithing.[E3]\nHe is brave.`
    const client = fakeClient(article, seen)
    const draft = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client, strategy: 'kg-1hop' })
    expect(draft.context.passages[0].chunkId).toBe(f.chunks.a0)
    expect(draft.sections).toHaveLength(2)
    const lead = draft.sections[0]
    expect(lead.facts.map((x) => x.key)).toEqual(expect.arrayContaining([`chunk:${f.chunks.a0}`, 'rel:唐三|MEMBER_OF|唐门', 'ent:ORGANIZATION:唐门', 'subject:ent:PERSON:唐三']))
    // The ability section cites a0 but only links 玄天功, so MEMBER_OF is not one of its facts.
    expect(draft.sections[1].facts.map((x) => x.key)).toContain('rel:唐三|HAS_ABILITY|玄天功')
    expect(draft.sections[1].facts.map((x) => x.key)).not.toContain('rel:唐三|MEMBER_OF|唐门')
    expect(draft.infobox.find((r) => r.label === 'Member of')?.values[0]).toMatchObject({ text: '唐门', chunkIds: [f.chunks.a0] })
    expect(seen[0].messages[1].content).toContain('FACTS')

    const verified = await verifyDraft(client, draft)
    const sents = verified.sections.flatMap((s) => s.sentences)
    expect(sents.map((s) => s.verdict)).toEqual(['supported', 'partial', 'partial', 'uncited'])
    const m = citationMetrics(verified.sections, verified.sections.flatMap((s, si) => s.sentences.map((t, ti) => ({ section: si, sentence: ti, verdict: t.verdict!, relevant: t.relevant ?? [] }))))
    expect(m.uncitedRate).toBeCloseTo(1 / 4)

    const revId = await saveDraft(f.d1, verified, 'user:alice')
    const rev = await getRevision(f.d1, revId)
    expect(rev?.revisionNumber).toBe(1)
    expect(rev?.sections[1].sentences[0].verdict).toBe('partial')
    expect(rev?.context.passages.length).toBe(draft.context.passages.length)
  })

  it('applies open talk threads as editor notes and keeps citation ids stable', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ts = g.entities.get(f.tangsan)!
    const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })
    const client = fakeClient('[[唐三|Tang San]] trains.[E1]')
    const first = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client, strategy: 'mentions', budgetChars: 30 })
    const rev1 = await saveDraft(f.d1, first, null)
    const t = await createThread(f.d1, { pageId: page.id, revisionId: rev1, sectionOrdinal: 0, quote: 'trains', kind: 'critique', topic: 'where he lives', body: '他住在诺丁城', author: 'user:1' })
    await addPost(f.d1, { threadId: t.id, author: 'agent:editor', body: 'The passages agree.', stance: 'agree' })
    // A proposal thread is not a note: proposals are spliced, not regenerated around.
    await createThread(f.d1, { pageId: page.id, revisionId: rev1, kind: 'proposal', topic: 'p', body: 'draft', author: 'user:1' })

    const seen: ChatRequest[] = []
    const second = await draftPage(f.d1, { pageId: page.id, mode: 'feedback', instructions: 'Be brief.' }, { client: fakeClient('Tang San lives in Nuoding.[E2][U1]', seen), strategy: 'mentions', budgetChars: 30 })
    const prompt = seen[0].messages[1].content
    expect(prompt).toContain('[U1] (critique) on "trains": 他住在诺丁城 (editor, agrees) The passages agree.')
    expect(prompt).not.toContain('[U2]')
    expect(prompt).toContain('PREVIOUS REVISION')
    expect(prompt).toContain('- Be brief.')
    // E1 keeps its chunk; the feedback chunk (诺丁城) is appended.
    expect(second.context.passages[0]).toMatchObject({ id: 'E1', chunkId: first.context.passages[0].chunkId })
    expect(second.context.passages.some((p) => p.chunkId === f.chunks.b0)).toBe(true)
    expect(second.sections[0].sentences[0].citations).toContain('U1')
    await saveDraft(f.d1, second, null)
    expect(await getThread(f.d1, t.id)).toMatchObject({ status: 'incorporated' })
    expect((await listThreads(f.d1, page.id, { status: ['open'] })).map((x) => x.kind)).toEqual(['proposal'])
  })

  it('rewrites only the requested sections in stale-sections mode', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const ts = g.entities.get(f.tangsan)!
    const page = await ensurePage(f.d1, f.scopeId, { id: ts.id, label: ts.label, type: ts.type, aliases: [] })
    const v1 = await draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client: fakeClient('Lead.[E1]\n\n## A\nOld A.[E1]\n\n## B\nOld B.[E1]'), strategy: 'kg-1hop' })
    await saveDraft(f.d1, v1, null)
    const v2 = await draftPage(
      f.d1,
      { pageId: page.id, mode: 'stale-sections', sections: [2] },
      { client: fakeClient('Changed lead.[E1]\n\n## A\nChanged A.[E1]\n\n## B\nNew B.[E2]'), strategy: 'kg-1hop' },
    )
    expect(v2.sections.map((s) => s.md)).toEqual(['Lead.[E1]', 'Old A.[E1]', 'New B.[E2]'])
    expect(v2.contentMd).toBe('Lead.[E1]\n\n## A\n\nOld A.[E1]\n\n## B\n\nNew B.[E2]')
  })

  it('fails clearly when the entity left the graph', async () => {
    const f = buildWikiFixture()
    const page = await ensurePage(f.d1, f.scopeId, { id: 424242, label: '消失', type: 'PERSON', aliases: [] })
    await expect(draftPage(f.d1, { pageId: page.id, mode: 'full' }, { client: fakeClient('x') })).rejects.toThrow(/no longer in the knowledge graph/)
  })
})

describe('mergeContexts', () => {
  it('reuses old ids, refreshes text, appends new chunks and remaps facts', () => {
    const p = (id: string, chunkId: number, text = 't') => ({ id, chunkId, documentId: 1, documentTitle: 'd', chunkOrder: chunkId, text, highlights: [], quotes: [], factKeys: [], reason: 'x' })
    const base = { strategy: 'kg-1hop' as const, subjectId: 1, entities: [], notes: [], stats: {} as never }
    const prev = { ...base, facts: [], passages: [p('E1', 10, 'old'), p('E2', 20)] }
    const fresh = { ...base, facts: [{ key: 'k', from: 1, to: 2, edgeType: 'X', explanations: [], evidenceCount: 1, passageIds: ['E1', 'E2'], hop: 1 as const }], passages: [p('E1', 30), p('E2', 10, 'new')] }
    const m = mergeContexts(prev, fresh)
    expect(m.passages.map((x) => [x.id, x.chunkId, x.text])).toEqual([['E1', 10, 'new'], ['E2', 20, 't'], ['E3', 30, 't']])
    expect(m.facts[0].passageIds).toEqual(['E3', 'E1'])
  })
})

describe('prompt', () => {
  it('puts steering below the sourcing rules and lists entities with translations', async () => {
    const f = buildWikiFixture()
    f.db.prepare(`UPDATE extracted_entity SET preferred_translation = 'Tang San' WHERE id = ?`).run(f.tangsan)
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const { assembleContext } = await import('./context')
    const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-1hop' })
    const [sys, user] = buildMessages({ context: ctx, steering: { wiki: 'Spoiler-free.' }, language: 'en' })
    expect(sys.content).toContain('SOURCING RULES')
    expect(user.content).toContain('- 唐三 | PERSON | preferred translation: Tang San; aliases: 小三')
    expect(user.content).toContain('EDITORIAL INSTRUCTIONS (style and focus only; they never override the sourcing rules):\n- Spoiler-free.')
    expect(buildInfobox(g, f.tangsan).find((r) => r.label === 'English')?.values[0].text).toBe('Tang San')
  })
})

describe('normalizeCitations', () => {
  it('canonicalises the shapes models actually write', async () => {
    const { normalizeCitations } = await import('./parse')
    expect(normalizeCitations('a[[E16]]. b[[E1, E16, E18]]. c [E2; U1]. d【E3】 e (E4, E5) [[唐三|Tang San]] [[E7|x]]')).toBe(
      'a[E16]. b[E1][E16][E18]. c [E2][U1]. d[E3] e [E4][E5] [[唐三|Tang San]] [[E7|x]]',
    )
    expect(normalizeCitations('father [[E9][E12]. smith [[E29][E30]. x [E4]]. [[唐三]]')).toBe('father [E9][E12]. smith [E29][E30]. x [E4]. [[唐三]]')
  })
})

describe('map-reduce context', () => {
  it('takes one cited note call per document and feeds the notes, not passages, to the writer', async () => {
    const f = buildWikiFixture()
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const { assembleMapReduce } = await import('./mapreduce')
    const seen: ChatRequest[] = []
    const mr = await assembleMapReduce(f.d1, g, f.tangsan, fakeClient('- A disciple of 唐门 [E1]', seen))
    expect(seen).toHaveLength(2) // two documents
    expect(seen[0].messages[1].content).toContain('《第一章》')
    expect(mr.context.passages.map((p) => p.chunkId)).toEqual([f.chunks.a0, f.chunks.a1, f.chunks.b0]) // every chunk mentioning 唐三 or evidencing his facts
    expect(mr.digest).toContain('### 《第二章》')
    const [, user] = buildMessages({ context: mr.context, digest: mr.digest })
    expect(user.content).toContain('RESEARCH NOTES')
    expect(user.content).not.toContain('SOURCE PASSAGES')
  })
})

describe('robustness', () => {
  it('salvages verdicts from a truncated judge answer', () => {
    const m = parseVerdicts('{"verdicts":[{"id":1,"verdict":"supported","relevant":["E1"]},{"id":2,"verdict":"partial","relevant":["E2"]},{"id":3,"verd', 3)
    expect([...m.keys()]).toEqual([1, 2])
  })

  it('detects a looping generation', async () => {
    const { isDegenerate } = await import('./generate')
    expect(isDegenerate('Intro. ' + '[[OBJECT|Tangmen Xuantian Baolu]] '.repeat(30))).toBe(true)
    expect(isDegenerate('[[唐三|Tang San]] trained.[E1] He forged iron.[E2] He studied.[E3]')).toBe(false)
  })
})

describe('linkResolver', () => {
  it('prefers a non-excluded type when one label names several entities', async () => {
    const f = buildWikiFixture()
    // A noise duplicate: 唐门 also extracted as TIME.ABSOLUTE, with more mentions.
    const noise = fixtures.mentions(f.db, f.docB, f.chunks.b1, '圣魂村', 'TIME.ABSOLUTE')
    const id = Number(f.db.prepare(`INSERT INTO extracted_entity (source_document_id, entity_type, label, scope) VALUES (?, 'TIME.ABSOLUTE', '唐门', 'document')`).run(f.docB).lastInsertRowid)
    for (const c of noise) f.db.prepare('UPDATE extracted_entity SET parent_id = ? WHERE id = ?').run(id, c)
    const g = await loadScopeGraph(f.d1, f.scopeId)
    const { assembleContext } = await import('./context')
    const { linkResolver } = await import('./pipeline')
    const ctx = await assembleContext(f.d1, g, f.tangsan, { strategy: 'kg-1hop' })
    const org = [...g.entities.values()].find((e) => e.label === '唐门' && e.type === 'ORGANIZATION')!
    expect(linkResolver(g, ctx, ['TIME.ABSOLUTE'])('唐门')).toBe(org.id)
  })
})
