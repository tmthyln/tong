// Basic's "close in meaning" fallback and Advanced's hybrid [english] slots, on
// real SQL with the fake vector index and embeddings.
import { describe, it, expect, beforeEach } from 'vitest'
import { dictionaryFixtureDb, insertEntries, sqliteD1 } from '../test/sqlite-d1'
import { fakeEmbeddingAi, fakeVectorize } from '../test/fake-vectors'
import { VectorPlanner, embedAndStoreVectors, forEachVectorSourcePage, loadExistingVectors } from './vector-refresh'
import { basicSearch } from './basic'
import { sequenceSearch } from './sequence'

const ENTRIES = [
  { t: '冰箱', s: '冰箱', p: 'bing1 xiang1', d: ['refrigerator; icebox'], freq: 391 },
  { t: '冰', s: '冰', p: 'bing1', d: ['ice'], freq: 3000 },
  { t: '我', s: '我', p: 'wo3', d: ['I', 'me', 'my'], freq: 328841 },
  { t: '的', s: '的', p: 'de5', d: ['of; ~\'s (possessive particle)'], freq: 1000000 },
  { t: '水', s: '水', p: 'shui3', d: ['water'], freq: 24314 },
  { t: '湯', s: '汤', p: 'tang1', d: ['soup; hot water'], freq: 2000 },
  { t: '喝', s: '喝', p: 'he1', d: ['to drink'], freq: 10053 },
  { t: '他', s: '他', p: 'ta1', d: ['he or him'], freq: 200000 },
  { t: '是', s: '是', p: 'shi4', d: ['is; are; am; yes; to be'], freq: 800000 },
  { t: '妻管嚴', s: '妻管严', p: 'qi1 guan3 yan2', d: ['henpecked male'], freq: 20 },
  { t: '老婆', s: '老婆', p: 'lao3 po5', d: ['(coll.) wife'], freq: 3000 },
  { t: '你', s: '你', p: 'ni3', d: ['you'], freq: 120000 },
  { t: '喜歡', s: '喜欢', p: 'xi3 huan5', d: ['to like; to be fond of'], freq: 20000 },
  { t: '知難而退', s: '知难而退', p: 'zhi1 nan2 er2 tui4', d: ["to back down once one realizes what it's really like (idiom)"], freq: 50 },
  { t: '吝嗇', s: '吝啬', p: 'lin4 se4', d: ['stingy; mean; miserly'], freq: 300 },
  { t: '鹹', s: '咸', p: 'xian2', d: ['salted; salty; (dialect) stingy, miserly'], freq: 4000 },
]

async function setup(chat?: (prompt: string) => string, index = true) {
  const db = dictionaryFixtureDb()
  insertEntries(db, ENTRIES)
  const env = { DB: sqliteD1(db), AI: fakeEmbeddingAi(chat), DICT_VECTORS: fakeVectorize() } as unknown as Env
  if (index) {
    const planner = new VectorPlanner(await loadExistingVectors(env))
    await forEachVectorSourcePage(env, (p) => planner.add(p))
    await embedAndStoreVectors(env, planner.finish().embed)
  }
  return env
}

describe('basic: close-in-meaning fallback', () => {
  let env: Env
  beforeEach(async () => { env = await setup() })

  it('steps in only when nothing matched an English reading', async () => {
    // "icebox refrigerator" has no definition match as a phrase… but the fake embedding shares words.
    const miss = await basicSearch(env, { q: 'en:icebox fridge cold' })
    expect(miss.groups.map((g) => g.kind)).toEqual(['meaning'])
    expect(miss.groups[0]!.results[0]).toMatchObject({ simplified: '冰箱', match: 'meaning' })
    expect(miss.groups[0]!.results.length).toBeLessThanOrEqual(8)
  })

  it('stays out for gibberish and for a lone def:', async () => {
    expect((await basicSearch(env, { q: 'blorftangle' })).groups.every((g) => !g.results.length)).toBe(true)
    expect((await basicSearch(env, { q: 'def:icebox fridge cold' })).groups.map((g) => g.kind)).not.toContain('meaning')
  })

  it('stays out when anything matched, for headword lookups, def: filters and semantic=false', async () => {
    expect((await basicSearch(env, { q: 'water' })).groups.map((g) => g.kind)).not.toContain('meaning')
    expect((await basicSearch(env, { q: 'en:icebox fridge cold', headwordsOnly: true })).groups).toEqual([])
    expect((await basicSearch(env, { q: 'en:icebox fridge cold', semantic: false })).groups.every((g) => !g.results.length)).toBe(true)
    expect((await basicSearch(env, { q: 'shui def:fridge' })).groups.map((g) => g.kind)).not.toContain('meaning')
  })

  it('is silent without an index', async () => {
    const bare = await setup(undefined, false)
    expect((await basicSearch(bare, { q: 'en:icebox fridge cold' })).groups.every((g) => !g.results.length)).toBe(true)
  })
})

describe('advanced: [english] slots also match by meaning', () => {
  it('a slot with no definition match is filled by a vector neighbour', async () => {
    const env = await setup()
    const res = await sequenceSearch(env, '我的[icebox fridge]')
    expect(res.segmentations[0]!.segments.map((s) => s.text)).toEqual(['我', '的', '冰箱'])
  })

  it('definition matches still win over neighbours', async () => {
    const env = await setup()
    const res = await sequenceSearch(env, '喝[water]')
    expect(res.segmentations[0]!.segments.map((s) => s.text)).toEqual(['喝', '水'])
  })

  it('a description slot (3+ words) asks the Meaning search', async () => {
    const env = await setup((prompt) => (/afraid of his wife/.test(prompt) ? '{"words": ["妻管严"]}' : '{"words": []}'))
    const res = await sequenceSearch(env, '他是[afraid of his wife]')
    expect(res.segmentations[0]!.segments.map((s) => s.text)).toEqual(['他', '是', '妻管严'])
  })

  it('a stray weak definition match does not cap better meaning candidates', async () => {
    const env = await setup()
    const res = await sequenceSearch(env, '我[really like]你')
    expect(res.segmentations[0]!.segments.map((s) => s.text)).toEqual(['我', '喜欢', '你'])
  })

  it('gibberish slots stay gaps instead of grabbing a neighbour', async () => {
    const env = await setup()
    const res = await sequenceSearch(env, '我[blorftangle]')
    expect(res.segmentations[0]!.segments.map((s) => s.kind)).toEqual(['word', 'unmatched'])
  })

  it('works without an index (definition matches only)', async () => {
    const env = await setup(undefined, false)
    const res = await sequenceSearch(env, '喝[water]')
    expect(res.segmentations[0]!.segments.map((s) => s.text)).toEqual(['喝', '水'])
  })
})
