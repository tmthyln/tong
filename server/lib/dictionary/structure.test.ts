import { describe, it, expect, beforeAll } from 'vitest'
import { dictionaryFixtureDb, insertEntries, insertIds, sqliteD1 } from '../test/sqlite-d1'
import { structureSearch, charDetail } from './structure'
import { parseIdsPattern } from '../../../shared/dictionary/ids-pattern'

let env: Env
beforeAll(() => {
  const db = dictionaryFixtureDb()
  insertIds(db, {
    一: null, 亅: null, 口: null, 氵: null, 水: null, 工: null, 女: null, 子: null, 宀: null, 木: null,
    丁: '⿱一亅', 可: '⿹丁口', 河: '⿰氵可', 江: '⿰氵工', 好: '⿰女子', 字: '⿱宀子', 呆: '⿱口木', 㕤: '⿰口可',
  })
  insertEntries(db, [
    { t: '河', s: '河', p: 'he2', d: ['river'] },
    { t: '江', s: '江', p: 'jiang1', d: ['river', 'surname Jiang'] },
    { t: '可', s: '可', p: 'ke3', d: ['can', 'may'] },
    { t: '好', s: '好', p: 'hao3', d: ['good'] },
    { t: '好', s: '好', p: 'hao4', d: ['to be fond of'] },
    { t: '字', s: '字', p: 'zi4', d: ['letter', 'symbol'] },
    { t: '呆', s: '呆', p: 'dai1', d: ['foolish'] },
    { t: '丁', s: '丁', p: 'ding1', d: ['fourth of the ten heavenly stems'] },
  ])
  const info = db.prepare(`INSERT INTO char_info (character, codepoint, strokes, radical, radical_strokes, freq) VALUES (?, '', ?, ?, ?, ?)`)
  for (const [c, s, r, rs, f] of [['河', 8, 85, 5, 82549], ['江', 6, 85, 3, 60000], ['可', 5, 30, 2, 200000], ['好', 6, 38, 3, 150000], ['字', 6, 39, 3, 40000], ['呆', 7, 30, 4, 3000], ['丁', 2, 1, 1, 9000], ['㕤', 8, 30, 5, 0]] as const) {
    info.run(c, s, r, rs, f)
  }
  env = { DB: sqliteD1(db) } as unknown as Env
})

const chars = async (p: Parameters<typeof structureSearch>[1]) => (await structureSearch(env, p)).chars.map((c) => c.character)
const tpl = (s: string) => parseIdsPattern(s).node

describe('structureSearch', () => {
  it('a component slot matches decomposed components too (可 is ⿹丁口)', async () => {
    expect(await chars({ template: tpl('⿰氵可'), mode: 'exact' })).toEqual(['河'])
  })

  it('empty slots, frequency order', async () => {
    expect(await chars({ template: tpl('⿰氵?'), mode: 'exact' })).toEqual(['河', '江'])
    expect(await chars({ template: tpl('⿰??'), mode: 'exact' })).toEqual(['好', '河', '江'])
  })

  it('radical variants: 水 also matches 氵 unless turned off', async () => {
    const r = await structureSearch(env, { template: tpl('⿰水?'), mode: 'exact' })
    expect(r.chars.map((c) => c.character)).toEqual(['河', '江'])
    expect(r.expanded).toEqual({ 水: ['水', '氵', '氺'] })
    expect(await chars({ template: tpl('⿰水?'), mode: 'exact', variants: false })).toEqual([])
  })

  it('contains: the layout anywhere in the decomposition', async () => {
    expect(await chars({ template: tpl('⿹丁?'), mode: 'exact' })).toEqual(['可'])
    expect(await chars({ template: tpl('⿹丁?'), mode: 'contains' })).toEqual(['可', '河'])
  })

  it('components anywhere, ANDed, excluding the components themselves', async () => {
    expect(await chars({ components: ['口'] })).toEqual(['可', '河', '呆'])
    expect(await chars({ components: ['口', '氵'] })).toEqual(['河'])
    expect(await chars({ components: ['子'], template: tpl('⿰??'), mode: 'exact' })).toEqual(['好'])
  })

  it('strokes and radical filters', async () => {
    expect(await chars({ radicals: [85] })).toEqual(['河', '江'])
    expect(await chars({ strokes: { min: 6, max: 6 } })).toEqual(['好', '江', '字'])
    expect(await chars({ components: ['口'], strokes: { min: 7 } })).toEqual(['河', '呆'])
  })

  it('dictionary characters only, unless asked', async () => {
    expect(await chars({ components: ['可'] })).toEqual(['河'])
    expect(await chars({ components: ['可'], dictionaryOnly: false })).toEqual(['河', '㕤'])
  })

  it('returns readings and glosses', async () => {
    const r = await structureSearch(env, { components: ['女'] })
    expect(r.chars[0]).toMatchObject({ character: '好', pinyin: ['hao3', 'hao4'], gloss: 'good', strokes: 6, radical: 38 })
  })

  it('rejects empty or invalid queries', async () => {
    expect((await structureSearch(env, {})).error).toBeTruthy()
    expect((await structureSearch(env, { template: { type: 'op', operator: 'X', children: [] } })).error).toBeTruthy()
  })
})

describe('charDetail', () => {
  it('lists decompositions and direct components', async () => {
    const d = await charDetail(env, '河')
    expect(d).toMatchObject({ character: '河', strokes: 8, radical: 85, components: ['氵', '可'] })
    expect(d!.decompositions).toEqual([{ ids: '⿰氵可', tags: null }])
  })
})
