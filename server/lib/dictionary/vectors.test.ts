import { describe, it, expect, beforeEach } from 'vitest'
import { dictionaryFixtureDb, insertEntries, sqliteD1 } from '../test/sqlite-d1'
import { fakeEmbeddingAi, fakeVectorize, type FakeVectorize } from '../test/fake-vectors'
import {
  embeddingSenses, entryDocument, entryKind, vectorKey, documentHash, similarEntries, vectorSearch, vectorsAvailable,
  vectorizeFilter,
} from './vectors'
import { planVectorRefresh, embedAndStoreVectors, forgetVectors, loadExistingVectors, forEachVectorSourcePage, VectorPlanner } from './vector-refresh'

describe('entry documents', () => {
  it('drops cross-references, classifiers, pronunciation notes and pinyin', () => {
    expect(embeddingSenses([
      'cell phone; mobile phone / CL:部[bu4],臺|台[tai2]',
      'variant of 個|个[ge4]',
      'see 某某|某某[mou3 mou3]',
      'surname Zhao',
      'Taiwan pr. [da3]',
      'to hold an umbrella (as in 打傘|打伞[da3 san3])',
    ])).toEqual(['cell phone; mobile phone', 'to hold an umbrella (as in 打伞)'])
  })

  it('titles the document with the headword; nothing left → no document', () => {
    expect(entryDocument({ simplified: '冰箱', definitions: ['refrigerator / (old) icebox'] }))
      .toEqual({ title: '冰箱', text: 'refrigerator; (old) icebox' })
    expect(entryDocument({ simplified: '亚当·斯密', definitions: ['Adam Smith'] })?.title).toBe('亚当斯密')
    expect(entryDocument({ simplified: '个', definitions: ['variant of 個|个[ge4]'] })).toBeNull()
  })

  it('caps very long entries at a sense boundary', () => {
    const doc = entryDocument({ simplified: '打', definitions: Array.from({ length: 80 }, (_, i) => `sense number ${i}`) })!
    expect(doc.text.length).toBeLessThanOrEqual(1000)
    expect(doc.text.endsWith(';')).toBe(false)
  })

  it('classifies entries', () => {
    expect(entryKind({ simplified: '水', pinyin: 'shui3', definitions: ['water'] })).toBe('char')
    expect(entryKind({ simplified: '水果', pinyin: 'shui3 guo3', definitions: ['fruit'] })).toBe('word')
    expect(entryKind({ simplified: '对牛弹琴', pinyin: 'dui4 niu2 tan2 qin2', definitions: ['lit. to play the lute to a cow (idiom)'] })).toBe('idiom')
    expect(entryKind({ simplified: '一模一样', pinyin: 'yi1 mu2 yi1 yang4', definitions: ['exactly the same'] })).toBe('word')
    expect(entryKind({ simplified: '北京', pinyin: 'Bei3 jing1', definitions: ['Beijing'] })).toBe('name')
    expect(entryKind({ simplified: '依样画葫芦', pinyin: 'yi1 yang4 hua4 hu2 lu5', definitions: ['lit. to draw a gourd from the model (idiom)'] })).toBe('idiom')
    expect(entryKind({ simplified: '杞人忧天', pinyin: 'Qi3 ren2 you1 tian1', definitions: ['lit. like the man of Qi who feared the sky would fall (idiom)'] })).toBe('idiom')
  })

  it('keys are stable, short enough for Vectorize, and change with any identity field', async () => {
    const e = { source: 'cedict:1', traditional: '冰箱', simplified: '冰箱', pinyin: 'bing1 xiang1' }
    const k = await vectorKey(e)
    expect(k).toMatch(/^[0-9a-f]{40}$/)
    expect(await vectorKey({ ...e })).toBe(k)
    expect(await vectorKey({ ...e, pinyin: 'bing1 xiang5' })).not.toBe(k)
    expect(await documentHash({ title: 'a', text: 'b' })).not.toBe(await documentHash({ title: 'a', text: 'c' }))
  })

  it('filters by kind', () => {
    expect(vectorizeFilter({})).toBeUndefined()
    expect(vectorizeFilter({ kinds: ['idiom'] })).toEqual({ kind: 'idiom' })
    expect(vectorizeFilter({ kinds: ['char', 'word'] })).toEqual({ kind: { $in: ['char', 'word'] } })
    expect(vectorizeFilter({ excludeNames: true })).toEqual({ kind: { $ne: 'name' } })
  })
})

const src = (id: number, s: string, d: string[], p = 'x1') => ({ id, source: 'cedict:1', traditional: s, simplified: s, pinyin: p, definitions: d })

describe('planVectorRefresh', () => {
  it('embeds new and changed entries, skips unchanged, removes orphans', async () => {
    const first = await planVectorRefresh([src(1, '冰箱', ['refrigerator']), src(2, '个', ['variant of 個|个[ge4]'])], [])
    expect(first.embed.map((x) => x.title)).toEqual(['冰箱'])
    expect(first.skipped).toBe(1)
    const stored = first.embed.map((x) => ({ vector_key: x.key, entry_id: x.entryId, text_hash: x.hash, kind: x.kind as string | null }))

    const same = await planVectorRefresh([src(1, '冰箱', ['refrigerator'])], stored)
    expect(same.embed).toEqual([])
    expect(same.remove).toEqual([])

    const changed = await planVectorRefresh([src(1, '冰箱', ['refrigerator; fridge'])], stored)
    expect(changed.embed.map((x) => x.text)).toEqual(['refrigerator; fridge'])

    const renumbered = await planVectorRefresh([src(7, '冰箱', ['refrigerator'])], stored)
    expect(renumbered.embed.map((x) => x.entryId)).toEqual([7])

    const reclassified = await planVectorRefresh([src(1, '冰箱', ['refrigerator'])], stored.map((r) => ({ ...r, kind: null })))
    expect(reclassified.embed.map((x) => x.kind)).toEqual(['word'])

    const gone = await planVectorRefresh([], stored)
    expect(gone.remove).toEqual([stored[0]!.vector_key])
  })

  it('pages accumulate like one list', async () => {
    const planner = new VectorPlanner([])
    await planner.add([src(1, '冰箱', ['refrigerator'])])
    await planner.add([src(2, '雨伞', ['umbrella'])])
    expect(planner.finish().embed.map((x) => x.title)).toEqual(['冰箱', '雨伞'])
  })
})

describe('index round trip (fake Vectorize + embeddings, real SQL)', () => {
  let env: Env
  let vec: FakeVectorize
  beforeEach(async () => {
    const db = dictionaryFixtureDb()
    insertEntries(db, [
      { t: '高興', s: '高兴', p: 'gao1 xing4', d: ['happy', 'glad'], freq: 3000 },
      { t: '開心', s: '开心', p: 'kai1 xin1', d: ['to feel happy', 'to rejoice'], freq: 1500 },
      { t: '快樂', s: '快乐', p: 'kuai4 le4', d: ['happy; joyful'], freq: 2500 },
      { t: '冰箱', s: '冰箱', p: 'bing1 xiang1', d: ['refrigerator'], freq: 391 },
      { t: '雨傘', s: '雨伞', p: 'yu3 san3', d: ['umbrella / CL:把[ba3]'], freq: 96 },
      { t: '快樂', s: '快乐', p: 'Kuai4 le4', d: ['Happy (a name)'] },
      { t: '個', s: '个', p: 'ge4', d: ['variant of 個|个[ge4]'] },
    ])
    vec = fakeVectorize()
    env = { DB: sqliteD1(db), AI: fakeEmbeddingAi(), DICT_VECTORS: vec } as unknown as Env
    const planner = new VectorPlanner(await loadExistingVectors(env))
    await forEachVectorSourcePage(env, (p) => planner.add(p))
    await embedAndStoreVectors(env, planner.finish().embed)
  })

  it('stores one vector per embeddable entry with kind metadata', async () => {
    expect(vec.store.size).toBe(6)
    expect([...vec.store.values()].map((v) => v.metadata.kind).sort()).toEqual(['name', 'word', 'word', 'word', 'word', 'word'])
    expect(await vectorsAvailable(env)).toBe(true)
    // A second run has nothing to do.
    const again = new VectorPlanner(await loadExistingVectors(env))
    await forEachVectorSourcePage(env, (p) => again.add(p))
    expect(again.finish().embed).toEqual([])
  })

  it('vectorSearch maps matches back to entries', async () => {
    const res = await vectorSearch(env, 'happy', { topK: 5, filter: { excludeNames: true } })
    expect(res.slice(0, 3).map((m) => m.entry.simplified).sort()).toEqual(['开心', '快乐', '高兴'])
    expect(res.every((m) => /^[a-z]/.test(m.entry.pinyin))).toBe(true)
    expect(res[0]!.entry.definitions.length).toBeGreaterThan(0)
  })

  it('similarEntries leaves out the entry itself, other readings of it, and names', async () => {
    const id = (await env.DB.prepare(`SELECT id FROM dictionary_entry WHERE simplified = '高兴'`).first<{ id: number }>())!.id
    const { indexed, results } = await similarEntries(env, id, 3)
    expect(indexed).toBe(true)
    const words = results.map((m) => m.entry.simplified)
    expect(words).not.toContain('高兴')
    expect(words.slice(0, 2).sort()).toEqual(['开心', '快乐'])
    expect(results.filter((m) => m.entry.simplified === '快乐')).toHaveLength(1)
    expect(results.every((m) => m.entry.pinyin !== 'Kuai4 le4')).toBe(true)
  })

  it('similarEntries says when an entry has no vector', async () => {
    const id = (await env.DB.prepare(`SELECT id FROM dictionary_entry WHERE simplified = '个'`).first<{ id: number }>())!.id
    expect(await similarEntries(env, id)).toEqual({ indexed: false, exists: true, results: [] })
    expect((await similarEntries(env, 999_999)).exists).toBe(false)
  })

  it('similarEntries survives a vector the index has not applied yet', async () => {
    const id = (await env.DB.prepare(`SELECT id FROM dictionary_entry WHERE simplified = '冰箱'`).first<{ id: number }>())!.id
    vec.queryById = async () => { throw new Error('vector not found') }
    expect(await similarEntries(env, id)).toEqual({ indexed: true, exists: true, results: [] })
  })

  it('forgetVectors drops this database\'s mappings but keeps the shared vectors', async () => {
    const keys = (await loadExistingVectors(env)).map((r) => r.vector_key)
    await forgetVectors(env, keys.slice(0, 2))
    expect(vec.store.size).toBe(6)
    expect(await loadExistingVectors(env)).toHaveLength(4)
    // Unmapped vectors never surface as results.
    const res = await vectorSearch(env, 'happy', { topK: 10 })
    expect(new Set(res.map((m) => m.entry.id)).size).toBe(res.length)
  })

  it('drain hands out full chunks as the plan grows', async () => {
    const planner = new VectorPlanner([])
    await planner.add([src(1, '冰箱', ['refrigerator']), src(2, '雨伞', ['umbrella']), src(3, '高兴', ['happy'])])
    expect(planner.drain(2).map((c) => c.length)).toEqual([2])
    expect(planner.finish().embed.map((x) => x.title)).toEqual(['高兴'])
  })
})
