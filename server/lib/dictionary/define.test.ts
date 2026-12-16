// Define's tool cascade on real SQL: headword → context boundary → segmentation → AI.
import { describe, it, expect, beforeEach } from 'vitest'
import { dictionaryFixtureDb, insertEntries, sqliteD1 } from '../test/sqlite-d1'
import type { ChatRequest, LlmClient } from '../extraction/llm'
import { defineTerm, defineMessages, hanRun, normalizeTerm, parseAnswer } from './define'

const ENTRIES = [
  { t: '冰箱', s: '冰箱', p: 'bing1 xiang1', d: ['refrigerator; icebox'], freq: 391 },
  { t: '電冰箱', s: '电冰箱', p: 'dian4 bing1 xiang1', d: ['refrigerator'], freq: 200 },
  { t: '冰', s: '冰', p: 'bing1', d: ['ice'], freq: 3000 },
  { t: '電', s: '电', p: 'dian4', d: ['electricity', 'electric'], freq: 9000 },
  { t: '箱', s: '箱', p: 'xiang1', d: ['box; trunk; chest'], freq: 2000 },
  { t: '裡', s: '里', p: 'li3', d: ['inside'], freq: 50000 },
  { t: '我', s: '我', p: 'wo3', d: ['I', 'me', 'my'], freq: 328841 },
  { t: '的', s: '的', p: 'de5', d: ["of; ~'s (possessive particle)"], freq: 1000000 },
  { t: '行', s: '行', p: 'xing2', d: ['to walk', 'to go', 'to travel', 'capable', 'OK'], freq: 30000 },
  { t: '行', s: '行', p: 'hang2', d: ['row; line', 'business; profession', 'firm'], freq: 20000 },
  { t: '銀行', s: '银行', p: 'yin2 hang2', d: ['bank'], freq: 15000 },
  { t: '去', s: '去', p: 'qu4', d: ['to go'], freq: 90000 },
  { t: '打', s: '打', p: 'da3', d: ['to beat', 'to strike', 'to hit', 'to play (a game)', 'to make a phone call'], freq: 40000 },
  { t: '水', s: '水', p: 'shui3', d: ['water'], freq: 24314 },
  { t: '喝', s: '喝', p: 'he1', d: ['to drink'], freq: 10053 },
  { t: '著', s: '着', p: 'zhuo2', d: ['variant of 著[zhuo2]'], freq: 0 },
  { t: 'T恤', s: 'T恤', p: 'T xu4', d: ['T-shirt'], freq: 100 },
  { t: '凡爾賽', s: '凡尔赛', p: 'Fan2 er3 sai4', d: ['Versailles (France)'], freq: 30 },
  { t: '學生', s: '学生', p: 'xue2 sheng5', d: ['student'], freq: 30000 },
  { t: '生活', s: '生活', p: 'sheng1 huo2', d: ['life', 'to live'], freq: 30000 },
  { t: '活動', s: '活动', p: 'huo2 dong4', d: ['activity', 'to exercise'], freq: 25000 },
  { t: '這', s: '这', p: 'zhe4', d: ['this'], freq: 300000 },
  { t: '次', s: '次', p: 'ci4', d: ['next in sequence', 'time (occurrence)'], freq: 50000 },
  { t: '很', s: '很', p: 'hen3', d: ['very'], freq: 200000 },
  { t: '成功', s: '成功', p: 'cheng2 gong1', d: ['success'], freq: 20000 },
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

function setup(): Env {
  const db = dictionaryFixtureDb()
  insertEntries(db, ENTRIES)
  return { DB: sqliteD1(db) } as unknown as Env
}

describe('define helpers', () => {
  it('trims punctuation at the edges and takes Han runs next to the selection', () => {
    expect(normalizeTerm(' “冰箱”。 ')).toBe('冰箱')
    expect(hanRun('他说：我的电', 'before')).toBe('我的电')
    expect(hanRun('箱里有水。还有', 'after')).toBe('箱里有水')
    expect(hanRun('abc', 'after')).toBe('')
    expect(hanRun('一二三四五六七八', 'before', 3)).toBe('六七八')
  })

  it('parses the model answer leniently', () => {
    expect(parseAnswer('Sure: {"word": "银行", "candidate": "3", "senses": [1, "2", "x"], "gloss": "bank"}', 'm'))
      .toEqual({ word: '银行', candidate: 3, senses: [1, 2], gloss: 'bank', split: false, model: 'm' })
    expect(parseAnswer('{"word": "学生 活动", "split": true}', 'm').split).toBe(true)
    expect(parseAnswer('nonsense', 'm')).toEqual({ word: '', candidate: null, senses: [], gloss: null, split: false, model: 'm' })
  })

  it('marks the selection in the prompt and numbers candidates and senses', () => {
    const [, user] = defineMessages('行', '我去银', '取钱', [
      { id: 1, traditional: '行', simplified: '行', pinyin: 'xing2', definitions: ['to walk', 'to go'] },
    ])
    expect(user!.content).toContain('我去银【行】取钱')
    expect(user!.content).toContain('1. 行 [xing2]: (1) to walk (2) to go')
  })
})

describe('defineTerm', () => {
  let env: Env
  beforeEach(() => { env = setup() })

  it('a headword with one plain entry is the whole answer: no AI needed', async () => {
    const res = await defineTerm(env, { term: '冰箱', before: '我的', after: '里' })
    expect(res.entries.map((e) => e.simplified)).toEqual(['冰箱'])
    expect(res.reasons).toEqual([])
    expect(res.needsAi).toBe(false)
    expect(res.steps.map((s) => `${s.step}:${s.outcome}`)).toEqual(['headword:hit', 'context:hit'])
  })

  it('punctuation trimmed off the selection stays between it and its context', async () => {
    // Without the quote, 电 + 冰箱 would read as 电冰箱.
    const res = await defineTerm(env, { term: '“冰箱', before: '我的电', after: '里' })
    expect(res.term).toBe('冰箱')
    expect(res.reasons).not.toContain('boundary')
  })

  it('flags a selection that is part of a longer word in context', async () => {
    const res = await defineTerm(env, { term: '冰', before: '我的电', after: '箱里' })
    expect(res.entries.map((e) => e.simplified)).toEqual(['冰'])
    expect(res.context?.map((p) => p.text)).toEqual(['电冰箱'])
    expect(res.reasons).toContain('boundary')
    expect(res.needsAi).toBe(true)
  })

  it('several readings and many senses are uncertain only with context to resolve them', async () => {
    const readings = await defineTerm(env, { term: '行', before: '我去银', after: '' })
    expect(readings.entries.map((e) => e.pinyin).sort()).toEqual(['hang2', 'xing2'])
    expect(readings.reasons).toEqual(expect.arrayContaining(['readings']))
    expect(readings.needsAi).toBe(true)

    const senses = await defineTerm(env, { term: '打', before: '', after: '' })
    expect(senses.reasons).toEqual(['senses'])
    expect(senses.needsAi).toBe(false)

    expect((await defineTerm(env, { term: '着' })).reasons).toEqual(['weak'])

    // Only a proper noun: in a sentence it may be the name, or a word (凡尔赛 the slang).
    const name = await defineTerm(env, { term: '凡尔赛', before: '他又在朋友圈', after: '了' })
    expect(name.reasons).toEqual(['names'])
    expect(name.needsAi).toBe(true)
    expect((await defineTerm(env, { term: '凡尔赛' })).needsAi).toBe(false)
  })

  it('a phrase is broken into its words; gaps or single characters only make it uncertain', async () => {
    const phrase = await defineTerm(env, { term: '我的冰箱' })
    expect(phrase.entries).toEqual([])
    expect(phrase.parts?.map((p) => p.text)).toEqual(['我', '的', '冰箱'])
    expect(phrase.reasons).toEqual([])
    expect(phrase.steps.map((s) => `${s.step}:${s.outcome}`)).toEqual(['headword:miss', 'segment:hit'])

    // Slang or a new word read as characters (绝绝子 → 绝 绝 子).
    const pieces = await defineTerm(env, { term: '喝水' })
    expect(pieces.parts?.map((p) => p.text)).toEqual(['喝', '水'])
    expect(pieces.reasons).toEqual(['pieces'])
    expect(pieces.needsAi).toBe(true)

    const gap = await defineTerm(env, { term: '喝咖啡' })
    expect(gap.parts?.map((p) => [p.text, p.entries.length > 0])).toEqual([['喝', true], ['咖啡', false]])
    expect(gap.reasons).toEqual(['gaps'])
    expect(gap.needsAi).toBe(true)
  })

  it('looks up non-Chinese headwords as written, never as pinyin', async () => {
    expect((await defineTerm(env, { term: 'T恤' })).entries.map((e) => e.simplified)).toEqual(['T恤'])
    const latin = await defineTerm(env, { term: 'da' })
    expect(latin.entries).toEqual([])
    expect(latin.parts?.map((p) => [p.text, p.entries.length])).toEqual([['da', 0]])
  })

  it('rejects empty and over-long selections', async () => {
    expect((await defineTerm(env, { term: ' 。' })).error).toBeTruthy()
    expect((await defineTerm(env, { term: '水'.repeat(61) })).error).toBeTruthy()
  })

  it('AI step: picks the context word, verified against CEDICT', async () => {
    const llm = fakeLlm(() => '{"word": "银行", "candidate": 3, "senses": [1], "gloss": "bank"}')
    const res = await defineTerm(env, { term: '行', before: '我去银', after: '取钱', ai: true }, { llm })
    expect(llm.calls).toHaveLength(1)
    // Candidates: 行 xing2, 行 hang2, then the context word 银行.
    expect(llm.calls[0]!.messages[1]!.content).toContain('3. 银行/銀行 [yin2 hang2]')
    expect(res.ai).toMatchObject({ word: '银行', senses: [0] })
    expect(res.ai!.entryId).toBe(res.context!.flatMap((p) => p.entries).find((e) => e.simplified === '银行')!.id)
    expect(res.steps.at(-1)).toMatchObject({ step: 'ai', outcome: 'hit' })
  })

  it('AI step: picks a reading and its senses; out-of-range senses are dropped', async () => {
    const llm = fakeLlm(() => '{"word": "行", "candidate": 2, "senses": [2, 9], "gloss": "line of business"}')
    const res = await defineTerm(env, { term: '行', before: '他在这一', after: '很有名', ai: true }, { llm })
    const hang = res.entries.find((e) => e.pinyin === 'hang2')!
    expect(res.ai).toMatchObject({ word: '行', entryId: hang.id, senses: [1] })
  })

  it('AI step: a word it names outside the candidates counts only if CEDICT has it', async () => {
    const known = fakeLlm(() => '{"word": "冰箱", "candidate": null, "senses": [], "gloss": "fridge"}')
    const res = await defineTerm(env, { term: '咖啡冰', before: '', after: '箱', ai: true }, { llm: known })
    // 咖啡冰 has a gap (咖啡) → AI; "冰箱" overlaps the selection and occurs in the text.
    expect(res.ai?.word).toBe('冰箱')
    expect(res.aiEntry?.simplified).toBe('冰箱')

    const invented = fakeLlm(() => '{"word": "咖啡", "candidate": null, "senses": [], "gloss": "coffee"}')
    const gloss = await defineTerm(env, { term: '喝咖啡', ai: true }, { llm: invented })
    expect(gloss.ai).toMatchObject({ word: '咖啡', entryId: null, gloss: 'coffee' })
    expect(gloss.aiEntry).toBeUndefined()
    expect(gloss.steps.at(-1)).toMatchObject({ step: 'ai', outcome: 'hit', detail: 'own gloss (no CEDICT entry fits)' })
  })

  it('AI step: a selection that cuts across words, when segmentation agrees', async () => {
    const llm = fakeLlm(() => '{"word": "生活", "split": true, "candidate": null, "senses": [], "gloss": null}')
    const res = await defineTerm(env, { term: '生活', before: '这次学', after: '动很成功', ai: true }, { llm })
    expect(res.context?.map((p) => p.text)).toEqual(['学生', '活动'])
    expect(res.ai).toMatchObject({ word: '学生 活动', entryId: null, split: true })

    // Without a boundary from segmentation, "split" is not believed.
    const sure = await defineTerm(env, { term: '行', before: '我去', after: '', ai: true }, { llm })
    expect(sure.ai?.split).toBeUndefined()
  })

  it('AI step: a word not in the text falls back to the selection', async () => {
    const llm = fakeLlm(() => '{"word": "冰淇淋", "candidate": null, "senses": [], "gloss": "ice cream"}')
    const res = await defineTerm(env, { term: '喝咖啡', ai: true }, { llm })
    expect(res.ai).toMatchObject({ word: '喝咖啡', entryId: null, gloss: 'ice cream' })
  })

  it('AI step runs only when needed, and a failure keeps the dictionary answer', async () => {
    const llm = fakeLlm(() => new Error('3021: rate limited'))
    const sure = await defineTerm(env, { term: '冰箱', before: '我的', after: '里', ai: true }, { llm })
    expect(llm.calls).toHaveLength(0)
    expect(sure.ai).toBeUndefined()

    const failed = await defineTerm(env, { term: '冰', before: '我的电', after: '箱里', ai: true }, { llm })
    expect(llm.calls).toHaveLength(2) // the primary model, then the fallback
    expect(failed.entries.map((e) => e.simplified)).toEqual(['冰'])
    expect(failed.aiError).toContain('rate limited')
    expect(failed.steps.at(-1)).toMatchObject({ step: 'ai', outcome: 'error' })
  })
})

describe('defineTerm model fallback', () => {
  it('asks the fallback model when the primary fails', async () => {
    const env = setup()
    const { DEFINE_MODEL, DEFINE_FALLBACK_MODEL } = await import('./define')
    const llm = fakeLlm((req) => (req.model === DEFINE_MODEL ? new Error('3021') : '{"word": "电冰箱", "candidate": 2, "senses": [1]}'))
    const res = await defineTerm(env, { term: '冰', before: '我的电', after: '箱里', ai: true }, { llm })
    expect(llm.calls.map((c) => c.model)).toEqual([DEFINE_MODEL, DEFINE_FALLBACK_MODEL])
    expect(res.ai).toMatchObject({ word: '电冰箱', model: DEFINE_FALLBACK_MODEL })
  })
})
