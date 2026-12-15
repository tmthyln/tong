import { describe, it, expect, beforeAll } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { dictionaryFixtureDb, insertEntries, sqliteD1, localDevDbPath } from '../test/sqlite-d1'
import { basicSearch, searchDictionary } from './basic'
import { sequenceSearch } from './sequence'

// A small CEDICT slice with jieba-like frequencies; real SQL on node:sqlite.
const ENTRIES = [
  { t: '水', s: '水', p: 'shui3', d: ['water', 'river'], freq: 24314 },
  { t: '水', s: '水', p: 'Shui3', d: ['surname Shui'], freq: 24314 },
  { t: '水果', s: '水果', p: 'shui3 guo3', d: ['fruit'], freq: 3000 },
  { t: '喝水', s: '喝水', p: 'he1 shui3', d: ['to drink water'], freq: 302 },
  { t: '海水', s: '海水', p: 'hai3 shui3', d: ['seawater'], freq: 1590 },
  { t: '喝', s: '喝', p: 'he1', d: ['to drink'], freq: 10053 },
  { t: '睡', s: '睡', p: 'shui4', d: ['to sleep'], freq: 7171 },
  { t: '你好', s: '你好', p: 'ni3 hao3', d: ['hello; hi'], freq: 725 },
  { t: '你', s: '你', p: 'ni3', d: ['you (informal)'], freq: 120000 },
  { t: '好', s: '好', p: 'hao3', d: ['good', 'well'], freq: 92543 },
  { t: '好', s: '好', p: 'hao4', d: ['to be fond of'], freq: 92543 },
  { t: '先', s: '先', p: 'xian1', d: ['early', 'first'], freq: 25558 },
  { t: '西安', s: '西安', p: 'Xi1 an1', d: ["Xi'an, capital of Shaanxi"], freq: 3000 },
  { t: '現在', s: '现在', p: 'xian4 zai4', d: ['now', 'at present'], freq: 40000 },
  { t: '在', s: '在', p: 'zai4', d: ['to be located at', 'in'], freq: 300000 },
  { t: '我', s: '我', p: 'wo3', d: ['I', 'me', 'my'], freq: 328841 },
  { t: '愛', s: '爱', p: 'ai4', d: ['to love', 'to be fond of'], freq: 14878 },
  { t: '北京', s: '北京', p: 'Bei3 jing1', d: ['Beijing'], freq: 30000 },
  { t: '大學', s: '大学', p: 'da4 xue2', d: ['university'], freq: 20000 },
  { t: '北京大學', s: '北京大学', p: 'Bei3 jing1 Da4 xue2', d: ['Peking University'], freq: 2000 },
  { t: '綠', s: '绿', p: 'lu:4', d: ['green'], freq: 3701 },
  { t: 'AA制', s: 'AA制', p: 'AA zhi4', d: ['to go Dutch'], freq: 3 },
  { t: '一模一樣', s: '一模一样', p: 'yi1 mu2 yi1 yang4', d: ['exactly the same'], freq: 900 },
  { t: '主要', s: '主要', p: 'zhu3 yao4', d: ['main; principal'], freq: 57991 },
  { t: '長', s: '长', p: 'chang2', d: ['long', 'length'], freq: 40281 },
  { t: '龍', s: '龙', p: 'long2', d: ['dragon'], freq: 9197 },
  { t: '氵', s: '氵', p: 'shui3', d: ['"water" radical in Chinese characters'], freq: 22 },
  { t: '說', s: '说', p: 'shuo1', d: ['to speak', 'to say'], freq: 219817 },
  { t: '說', s: '说', p: 'shui4', d: ['to persuade'], freq: 219817 },
  { t: '說話', s: '说话', p: 'shuo1 hua4', d: ['to speak'], freq: 9000 },
  { t: '亞當·斯密', s: '亚当·斯密', p: 'Ya4 dang1 Si1 mi4', d: ['Adam Smith'] },
  { t: '趙', s: '赵', p: 'Zhao4', d: ['surname Zhao'], freq: 5000 },
  { t: '大紅', s: '大红', p: 'da4 hong2', d: ['big red', 'scarlet'], freq: 100 },
  { t: '大', s: '大', p: 'da4', d: ['big', 'red-letter (day)'], freq: 200000 },
]

let env: Env
beforeAll(() => {
  const db = dictionaryFixtureDb()
  insertEntries(db, ENTRIES)
  db.prepare(`INSERT INTO char_reading VALUES ('说', 'shuo1', 99, 0.99), ('说', 'shui4', 1, 0.01)`).run()
  env = { DB: sqliteD1(db) } as unknown as Env
})

const heads = (r: { groups: Array<{ kind: string; results: Array<{ simplified: string; pinyin: string; match?: string }> }> }) =>
  Object.fromEntries(r.groups.map((g) => [g.kind, g.results.map((e) => `${e.simplified}:${e.pinyin}`)]))

describe('basicSearch', () => {
  it('Chinese: exact, then starting with, then containing', async () => {
    const r = await basicSearch(env, { q: '水' })
    expect(r.groups.map((g) => g.kind)).toEqual(['hanzi'])
    expect(r.groups[0]!.results.map((e) => [e.simplified, e.match])).toEqual([
      ['水', 'exact'], ['水', 'exact'], ['水果', 'prefix'], ['海水', 'contains'], ['喝水', 'contains'],
    ])
    // common reading before the surname
    expect(r.groups[0]!.results[0]!.pinyin).toBe('shui3')
  })

  it('traditional input finds the entry', async () => {
    expect(heads(await basicSearch(env, { q: '綠' })).hanzi).toEqual(['绿:lu:4'])
    expect(heads(await basicSearch(env, { q: '現在' })).hanzi).toEqual(['现在:xian4 zai4'])
  })

  it('pinyin: any tone, frequency order, readings split by char_reading', async () => {
    const r = heads(await basicSearch(env, { q: 'shui' }))
    // 说's frequency is nearly all shuo1's: shui4 (to persuade) keeps 1% of it.
    expect(r.pinyin).toEqual(['水:shui3', '水:Shui3', '睡:shui4', '说:shui4', '氵:shui3', '水果:shui3 guo3'])
  })

  it('pinyin with tones, marks, no spaces, ü', async () => {
    for (const q of ['shui3', 'shuǐ']) expect(heads(await basicSearch(env, { q })).pinyin!.slice(0, 3)).toEqual(['水:shui3', '水:Shui3', '氵:shui3'])
    for (const q of ['nihao', 'ni hao', 'ni3hao3', 'nǐ hǎo']) expect(heads(await basicSearch(env, { q })).pinyin![0]).toBe('你好:ni3 hao3')
    for (const q of ['lv4', 'lü', 'lu:4']) expect(heads(await basicSearch(env, { q })).pinyin).toEqual(['绿:lu:4'])
  })

  it('ambiguous pinyin finds both readings', async () => {
    const r = heads(await basicSearch(env, { q: 'xian' }))
    expect(r.pinyin).toEqual(expect.arrayContaining(['先:xian1', '西安:Xi1 an1']))
    expect(heads(await basicSearch(env, { q: "xi'an" })).pinyin).toEqual(['西安:Xi1 an1'])
  })

  it('unfinished pinyin matches as a prefix while typing', async () => {
    expect(heads(await basicSearch(env, { q: 'zhuy' })).pinyin).toEqual(['主要:zhu3 yao4'])
  })

  it('English: definition equal to the query first', async () => {
    const r = heads(await basicSearch(env, { q: 'water' }))
    expect(r.english![0]).toBe('水:shui3')
    expect(r.english).toContain('喝水:he1 shui3')
    expect(heads(await basicSearch(env, { q: 'to drink' })).english![0]).toBe('喝:he1')
  })

  it('Latin that is both pinyin and English returns both groups', async () => {
    const r = await basicSearch(env, { q: 'long' })
    expect(r.groups.map((g) => g.kind)).toEqual(['pinyin', 'english'])
    expect(heads(r).pinyin).toEqual(['龙:long2'])
    expect(heads(r).english).toEqual(['长:chang2'])
  })

  it('explicit wildcards mean exactly what they say', async () => {
    expect(heads(await basicSearch(env, { q: '水*' })).hanzi).toEqual(['水:shui3', '水:Shui3', '水果:shui3 guo3'])
    expect(heads(await basicSearch(env, { q: '*水' })).hanzi).toEqual(['水:shui3', '水:Shui3', '海水:hai3 shui3', '喝水:he1 shui3'])
    expect(heads(await basicSearch(env, { q: '?水' })).hanzi).toEqual(['海水:hai3 shui3', '喝水:he1 shui3'])
    expect(heads(await basicSearch(env, { q: '一?一?' })).hanzi).toEqual(['一模一样:yi1 mu2 yi1 yang4'])
    expect(heads(await basicSearch(env, { q: '?3?4' })).pinyin).toEqual(['主要:zhu3 yao4'])
    expect(heads(await basicSearch(env, { q: 'shui3 *' })).pinyin).toEqual(['水:shui3', '水:Shui3', '水果:shui3 guo3', '氵:shui3'])
  })

  it('def: filter narrows pattern results', async () => {
    expect(heads(await basicSearch(env, { q: 'shui def:fruit' })).pinyin).toEqual(['水果:shui3 guo3'])
    expect(heads(await basicSearch(env, { q: '水', def: 'river' })).hanzi).toEqual(['水:shui3'])
  })

  it('name headwords match with or without the dot', async () => {
    expect(heads(await basicSearch(env, { q: '亚当·斯密' })).hanzi).toEqual(['亚当·斯密:Ya4 dang1 Si1 mi4'])
    expect(heads(await basicSearch(env, { q: '亚当斯密' })).hanzi).toEqual(['亚当·斯密:Ya4 dang1 Si1 mi4'])
    expect((await seq('亚当·斯密'))[0]).toBe('亚当·斯密')
  })

  it('leading pinyin wildcard respects syllable boundaries', async () => {
    expect(heads(await basicSearch(env, { q: '*hao' })).pinyin).toEqual(['好:hao3', '好:hao4', '你好:ni3 hao3'])
  })

  it('several def: filters must each match', async () => {
    expect(heads(await basicSearch(env, { q: 'da def:big def:red' })).pinyin).toEqual(['大:da4', '大红:da4 hong2'])
    expect(heads(await basicSearch(env, { q: 'da def:big def:scarlet' })).pinyin).toEqual(['大红:da4 hong2'])
    expect(heads(await basicSearch(env, { q: 'da* def:scarlet def:big' })).pinyin).toEqual(['大红:da4 hong2'])
  })

  it('headword letters next to Chinese', async () => {
    expect(heads(await basicSearch(env, { q: 'AA制' })).hanzi).toEqual(['AA制:AA zhi4'])
  })

  it('headwordsOnly: exact matches, no English (reader popup)', async () => {
    expect(heads(await basicSearch(env, { q: '水', headwordsOnly: true })).hanzi).toEqual(['水:shui3', '水:Shui3'])
    expect((await basicSearch(env, { q: 'long', headwordsOnly: true })).groups.map((g) => g.kind)).toEqual(['pinyin'])
  })

  it('reports query errors instead of searching everything', async () => {
    expect((await basicSearch(env, { q: '*' })).errors.length).toBe(1)
    expect(await searchDictionary(env, { q: '' })).toEqual([])
  })

  it('limit and hasMore', async () => {
    const r = await basicSearch(env, { q: '水', limit: 2 })
    expect(r.groups[0]!.results).toHaveLength(2)
    expect(r.groups[0]!.hasMore).toBe(true)
  })
})

const seq = async (q: string, n = 3) =>
  (await sequenceSearch(env, q, n)).segmentations.map((s) =>
    s.segments.map((g) => (g.kind === 'word' ? g.text : g.kind === 'separator' ? g.text : `<${g.text}>`)).join(' '))

describe('sequenceSearch', () => {
  it('segments Chinese into the most probable words', async () => {
    expect((await seq('北京大学'))[0]).toBe('北京大学')
    expect(await seq('我爱你', 1)).toEqual(['我 爱 你'])
  })

  it('reads pinyin with or without spaces and tones', async () => {
    for (const q of ['woaini', 'wo ai ni', 'wo3ai4ni3', 'wǒ ài nǐ']) expect((await seq(q))[0]).toBe('我 爱 你')
    expect((await seq('xianzai'))[0]).toBe('现在')
  })

  it('mixes characters, pinyin, wildcards and English slots', async () => {
    expect((await seq('我ai你'))[0]).toBe('我 爱 你')
    expect((await seq('喝[water]'))[0]).toBe('喝 水')
    expect((await seq('drink water'))[0]).toBe('喝 水')
    expect((await seq('一?一?'))[0]).toBe('一模一样')
  })

  it('keeps punctuation and marks what nothing matches', async () => {
    expect((await seq('你好，我'))[0]).toBe('你好 ， 我')
    const r = await sequenceSearch(env, '我爱龘', 1)
    const segs = r.segmentations[0]!.segments
    expect(segs.map((s) => s.kind)).toEqual(['word', 'word', 'unmatched'])
    expect(segs[2]).toMatchObject({ text: '龘', from: 2, to: 3 })
  })

  it('returns entries with definitions and query offsets', async () => {
    const r = await sequenceSearch(env, 'ni hao', 1)
    const s = r.segmentations[0]!.segments[0]!
    expect(s).toMatchObject({ kind: 'word', text: '你好', from: 0, to: 6 })
    expect(s.entries[0]!.definitions).toEqual(['hello; hi'])
  })
})

// Against the full local dictionary (after `npm run dev` + the Settings data refreshes):
//   DICT_E2E=1 npx vitest run server/lib/dictionary
const devDb = process.env.DICT_E2E ? localDevDbPath() : null
describe.skipIf(!devDb)('real dictionary (DICT_E2E=1)', () => {
  let real: Env
  beforeAll(() => { real = { DB: sqliteD1(new DatabaseSync(devDb!, { readOnly: true })) } as unknown as Env })
  const top = async (q: string, kind: string) => (await basicSearch(real, { q, limit: 5 })).groups.find((g) => g.kind === kind)?.results.map((e) => e.simplified) ?? []
  const best = async (q: string) => (await sequenceSearch(real, q, 1)).segmentations[0]?.segments.map((s) => s.text).join(' ')

  it('ranks the everyday word first', async () => {
    expect((await top('water', 'english'))[0]).toBe('水')
    expect((await top('shui', 'pinyin'))[0]).toBe('水')
    expect((await top('xian', 'pinyin'))[0]).toBe('先')
    expect((await top('ma5', 'pinyin'))[0]).toBe('吗')
    expect(await top('nihao', 'pinyin')).toContain('你好')
  })

  it('segments sentences', async () => {
    expect(await best('我们今天去北京大学图书馆看书')).toBe('我们 今天 去 北京大学 图书馆 看书')
    expect(await best('woaini')).toBe('我 爱 你')
    expect(await best('drink water')).toBe('喝 水')
  })
})

describe('cross-check regressions', () => {
  it('long queries stay within D1\'s 50-byte GLOB limit', async () => {
    const { candidateCondition, GLOB_MAX_BYTES } = await import('./entries')
    const { parseQuery } = await import('../../../shared/dictionary/query')
    for (const q of ['中央人民政府驻香港特别行政区联络办公室', '我' + '?'.repeat(40), 'zhonghuarenmingongheguo?', '?3'.repeat(17), '一寸光阴一寸金寸金难买寸光阴*']) {
      for (const p of parseQuery(q, 'basic').patterns) {
        for (const tokens of [p, [...p, { kind: 'star' as const, from: -1, to: -1 }], [{ kind: 'star' as const, from: -1, to: -1 }, ...p]]) {
          const { sql, binds } = candidateCondition(tokens)
          const globs = [...sql.matchAll(/GLOB \?/g)].length
          if (globs) for (const b of binds) if (!/^[a-z]+$/.test(b)) expect(new TextEncoder().encode(b).length).toBeLessThanOrEqual(GLOB_MAX_BYTES + 40)
        }
      }
      expect((await basicSearch(env, { q })).errors).toEqual([])
    }
  })

  it('mixed scripts within a word', async () => {
    expect(heads(await basicSearch(env, { q: '北京大學' })).hanzi).toEqual(['北京大学:Bei3 jing1 Da4 xue2'])
    // shown in the script the query mostly used
    expect((await seq('北京大學'))[0]).toBe('北京大學')
  })

  it('quoted Chinese is dialogue, not English', async () => {
    expect((await seq('我说“你好”'))[0]).toBe('我 说 “ 你好 ”')
  })

  it('English sentences in advanced read pinyin-like words as English', async () => {
    expect((await seq('drink tea'))[0]).not.toContain('特')
  })

  it('English: a common word with the sense first beats a rare exact gloss', async () => {
    expect(heads(await basicSearch(env, { q: 'long' })).english![0]).toBe('长:chang2')
  })

  it('Latin headwords are found as headwords', async () => {
    expect(heads(await basicSearch(env, { q: 'AA制' })).hanzi).toEqual(['AA制:AA zhi4'])
  })
})
