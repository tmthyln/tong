import { describe, it, expect, beforeEach } from 'vitest'
import { dictionaryFixtureDb, insertEntries, sqliteD1 } from '../test/sqlite-d1'
import { fakeEmbeddingAi, fakeVectorize } from '../test/fake-vectors'
import type { LlmClient, ChatRequest } from '../extraction/llm'
import { VectorPlanner, embedAndStoreVectors, forEachVectorSourcePage, loadExistingVectors } from './vector-refresh'
import { meaningSearch, parseProposals, meaningMessages, normalizeMeaningQuery, salvageCandidates, verifyWords, MEANING_MODEL, MEANING_FALLBACK_MODEL } from './meaning'

const ENTRIES = [
  { t: '妻管嚴', s: '妻管严', p: 'qi1 guan3 yan2', d: ['henpecked male'], freq: 20 },
  { t: '懼內', s: '惧内', p: 'ju4 nei4', d: ['henpecked'], freq: 5 },
  { t: '怕老婆', s: '怕老婆', p: 'pa4 lao3 po5', d: ['henpecked', "to be under one's wife's thumb"], freq: 3 },
  { t: '怕', s: '怕', p: 'pa4', d: ['to be afraid; to fear'], freq: 9000 },
  { t: '害怕', s: '害怕', p: 'hai4 pa4', d: ['to be afraid; to be scared'], freq: 5000 },
  { t: '老婆', s: '老婆', p: 'lao3 po5', d: ['(coll.) wife'], freq: 3000 },
  { t: '高興', s: '高兴', p: 'gao1 xing4', d: ['happy', 'glad'], freq: 3000 },
  { t: '開心', s: '开心', p: 'kai1 xin1', d: ['to feel happy', 'to rejoice'], freq: 1500 },
  { t: '快樂', s: '快乐', p: 'kuai4 le4', d: ['happy; joyful'], freq: 2500 },
  { t: '快樂', s: '快乐', p: 'Kuai4 le4', d: ['Happy (a name)'] },
  { t: '杞人憂天', s: '杞人忧天', p: 'Qi3 ren2 you1 tian1', d: ['lit. like the man of Qi who feared the sky would fall (idiom)', 'fig. to entertain groundless fears'], freq: 57 },
  { t: '憂', s: '忧', p: 'you1', d: ['to worry'], freq: 400 },
  { t: '樂', s: '乐', p: 'le4', d: ['happy; cheerful; to laugh'], freq: 8000 },
  { t: '樂', s: '乐', p: 'yue4', d: ['music'], freq: 8000 },
  { t: '李白', s: '李白', p: 'Li3 Bai2', d: ['Li Bai (701-762), famous Tang dynasty poet'], freq: 500 },
  { t: '詩仙', s: '诗仙', p: 'shi1 xian1', d: ['immortal of poetry (epithet of Li Bai)'], freq: 30 },
  { t: '受氣包', s: '受气包', p: 'shou4 qi4 bao1', d: ['punching bag; henpecked person'], freq: 10 },
]

function fakeLlm(reply: (req: ChatRequest) => string | Error): LlmClient & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = []
  return {
    calls,
    async chat(req) {
      calls.push(req)
      const r = reply(req)
      if (r instanceof Error) throw r
      return { model: req.model, content: r, finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 1 }
    },
  }
}

async function buildIndex(env: Env) {
  const planner = new VectorPlanner(await loadExistingVectors(env))
  await forEachVectorSourcePage(env, (p) => planner.add(p))
  await embedAndStoreVectors(env, planner.finish().embed)
}

describe('meaning helpers', () => {
  it('parses JSON proposals, dropping non-Chinese, duplicates and name dots', () => {
    expect(parseProposals('{"words": ["妻管严", "惧内", "henpecked", "妻管严", "亚当·斯密"]}')).toEqual(['妻管严', '惧内', '亚当斯密'])
    expect(parseProposals('Sure! 妻管严, 惧内')).toEqual(['妻管严', '惧内'])
    expect(parseProposals(null)).toEqual([])
  })

  it('salvage looks for long substrings only', () => {
    expect(salvageCandidates('术后并发症')).toEqual(['术后并发', '后并发症', '术后并', '后并发', '并发症'])
    expect(salvageCandidates('术后意外')).toEqual(['术后意', '后意外'])
    expect(salvageCandidates('老婆奴')).toEqual([])
  })

  it('normalizes queries', () => {
    expect(normalizeMeaningQuery('  afraid   of\nwife ')).toBe('afraid of wife')
    expect(normalizeMeaningQuery('x'.repeat(500))).toHaveLength(200)
  })

  it('builds describe / similar prompts with kind hints', () => {
    expect(meaningMessages('afraid of wife', 'describe', 'idiom')[1]!.content).toMatch(/best matches: "afraid of wife".*four-character idioms/)
    expect(meaningMessages('高兴', 'similar', 'any')[1]!.content).toMatch(/closest in meaning to "高兴".*Do not include "高兴"/)
  })
})

describe('meaningSearch', () => {
  let env: Env
  beforeEach(async () => {
    const db = dictionaryFixtureDb()
    insertEntries(db, ENTRIES)
    env = { DB: sqliteD1(db), AI: fakeEmbeddingAi(), DICT_VECTORS: fakeVectorize() } as unknown as Env
    await buildIndex(env)
  })

  it('describe: LLM proposals verified against the dictionary, in order, then vector neighbours', async () => {
    const llm = fakeLlm(() => '{"words": ["妻管严", "不存在的词", "惧内", "怕老婆"]}')
    const res = await meaningSearch(env, { q: 'someone who is afraid of his wife' }, { llm })
    expect(res.mode).toBe('describe')
    expect(res.degraded).toBe(false)
    const ai = res.results.filter((r) => r.source === 'ai').map((r) => r.simplified)
    expect(ai).toEqual(['妻管严', '惧内', '怕老婆'])
    const related = res.results.filter((r) => r.source === 'related')
    expect(related.length).toBeGreaterThan(0)
    expect(related.every((r) => !ai.includes(r.simplified))).toBe(true)
    expect(res.results.indexOf(res.results.find((r) => r.source === 'related')!)).toBe(3)
  })

  it('a proposal that is not a headword stands for its longest headword substring', async () => {
    const found = await verifyWords(env, ['怕老婆子', '高兴', '老婆婆婆婆'])
    expect([...found.entries()].map(([w, es]) => `${w}→${es[0]!.simplified}`)).toEqual(['怕老婆子→怕老婆', '高兴→高兴'])
  })

  it('similar: a headword query pins its entries and asks for near-synonyms, never itself', async () => {
    const llm = fakeLlm(() => '{"words": ["高兴", "开心", "快乐"]}')
    const res = await meaningSearch(env, { q: '高兴' }, { llm })
    expect(res.mode).toBe('similar')
    expect(res.results[0]).toMatchObject({ simplified: '高兴', source: 'query' })
    expect(res.results.filter((r) => r.simplified === '高兴')).toHaveLength(1)
    expect(res.results.filter((r) => r.source === 'ai').map((r) => r.simplified)).toEqual(['开心', '快乐'])
    expect(llm.calls[0]!.messages[1]!.content).toMatch(/closest in meaning/)
    // Proper nouns stay out unless asked for.
    expect(res.results.some((r) => r.pinyin === 'Kuai4 le4')).toBe(false)
  })

  it('a Chinese description containing a headword is still a description (不怕老婆 is not 怕老婆)', async () => {
    const res = await meaningSearch(env, { q: '不怕老婆' }, { llm: fakeLlm(() => '{"words": []}') })
    expect(res.mode).toBe('describe')
    expect(res.results.some((r) => r.source === 'query')).toBe(false)
  })

  it('keeps only the readings of a proposed word that fit the meaning (乐 le4, not yue4)', async () => {
    const res = await meaningSearch(env, { q: 'happy cheerful' }, { llm: fakeLlm(() => '{"words": ["乐"]}') })
    expect(res.results.filter((r) => r.simplified === '乐' && r.source === 'ai').map((r) => r.pinyin)).toEqual(['le4'])
  })

  it('says how many suggested names the names filter hid', async () => {
    const res = await meaningSearch(env, { q: 'famous Tang poet' }, { llm: fakeLlm(() => '{"words": ["李白", "诗仙"]}') })
    expect(res.results.filter((r) => r.source === 'ai').map((r) => r.simplified)).toEqual(['诗仙'])
    expect(res.hiddenNames).toBe(1)
  })

  it('a short English query also gets CEDICT entries defined with it', async () => {
    const res = await meaningSearch(env, { q: 'henpecked' }, { llm: fakeLlm(() => '{"words": ["妻管严"]}') })
    const defs = res.results.filter((r) => r.source === 'definition').map((r) => r.simplified)
    expect(defs).toEqual(expect.arrayContaining(['惧内', '怕老婆']))
    expect(res.results.findIndex((r) => r.source === 'definition')).toBeGreaterThan(res.results.findIndex((r) => r.source === 'ai'))
  })

  it('gibberish gets no related entries', async () => {
    const res = await meaningSearch(env, { q: 'blorftangle zib' }, { llm: fakeLlm(() => '{"words": []}') })
    expect(res.results).toEqual([])
  })

  it('a slow LLM times out into the degraded path', async () => {
    const slow: LlmClient = { chat: () => new Promise((r) => setTimeout(() => r({ model: 'm', content: '{"words": ["怕"]}', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 1 }), 200)) }
    const res = await meaningSearch(env, { q: 'to be afraid' }, { llm: slow, timeoutMs: 20 })
    expect(res).toMatchObject({ degraded: true, degradedReason: 'timeout' })
  })

  it('kind filter applies to proposals and neighbours', async () => {
    const llm = fakeLlm(() => '{"words": ["杞人忧天", "忧", "害怕"]}')
    const res = await meaningSearch(env, { q: 'worrying about things that will never happen', kind: 'idiom' }, { llm })
    expect(res.results.map((r) => r.simplified)).toEqual(['杞人忧天'])
    expect(llm.calls[0]!.messages[1]!.content).toMatch(/four-character idioms/)
  })

  it('names=1 lets proper nouns through', async () => {
    const llm = fakeLlm(() => '{"words": ["李白", "诗仙"]}')
    const res = await meaningSearch(env, { q: 'famous Tang poet', names: true }, { llm })
    expect(res.results.filter((r) => r.source === 'ai').map((r) => r.simplified)).toEqual(['李白', '诗仙'])
    expect(res.hiddenNames).toBeUndefined()
  })

  it('falls back to the second model when the first fails (e.g. its rate limit)', async () => {
    const llm = fakeLlm((req) => (req.model.includes('deepseek') ? new Error('3021: rate limiting') : '{"words": ["妻管严"]}'))
    const res = await meaningSearch(env, { q: 'someone who is afraid of his wife' }, { llm })
    expect(res.degraded).toBe(false)
    expect(res.results[0]).toMatchObject({ simplified: '妻管严', source: 'ai' })
    expect(llm.calls.map((c) => c.model)).toEqual([MEANING_MODEL, MEANING_FALLBACK_MODEL])
  })

  it('degrades to vector neighbours when the LLM fails', async () => {
    const res = await meaningSearch(env, { q: 'to be afraid' }, { llm: fakeLlm(() => new Error('boom')) })
    expect(res.degraded).toBe(true)
    expect(res.error).toBeUndefined()
    expect(res.results.length).toBeGreaterThan(0)
    expect(res.results.every((r) => r.source === 'related')).toBe(true)
  })

  it('says so when neither the LLM nor the index is available', async () => {
    await env.DB.prepare(`DELETE FROM dictionary_entry_vector`).run()
    const res = await meaningSearch(env, { q: 'to be afraid' }, { llm: fakeLlm(() => new Error('boom')) })
    expect(res.indexed).toBe(false)
    expect(res.results).toEqual([])
    expect(res.error).toMatch(/unavailable/)
  })

  it('ignores one-letter queries', async () => {
    const llm = fakeLlm(() => '{"words": []}')
    expect((await meaningSearch(env, { q: 'a' }, { llm })).results).toEqual([])
    expect(llm.calls).toHaveLength(0)
  })
})
