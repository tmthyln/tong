import { describe, it, expect } from 'vitest'
import { syllabify, plainPinyin } from './pinyin'
import { parseQuery, type PosToken } from './query'
import { entryForm, matchTokens } from './match'

const sylls = (run: string, opts?: Parameters<typeof syllabify>[1]) =>
  syllabify(run, opts).map((alt) => alt.map((s) => s.syl + (s.tone ?? '') + (s.partial ? '…' : '')).join(' '))

const pat = (tokens: PosToken[]) =>
  tokens.map((t) => {
    switch (t.kind) {
      case 'lit': return t.char
      case 'syl': return t.syl + (t.tone ?? '') + (t.partial ? '…' : '')
      case 'any': return '?' + (t.tone ?? '')
      case 'star': return '*'
      case 'gloss': return `[${t.text}]`
      case 'sep': return `|${t.text}|`
    }
  }).join(' ')

describe('syllabify', () => {
  it('splits unseparated pinyin, fewest syllables first', () => {
    expect(sylls('nihao')[0]).toBe('ni hao')
    expect(sylls('woaini')).toEqual(['wo ai ni'])
    expect(sylls('xian')).toEqual(['xian', 'xi an'])
    expect(sylls("xi'an")).toEqual(['xi an'])
    expect(sylls('fangan')).toEqual(expect.arrayContaining(['fang an', 'fan gan']))
  })

  it('reads tone digits and tone marks', () => {
    expect(sylls('ni3hao3')[0]).toBe('ni3 hao3')
    expect(sylls('nǐhǎo')[0]).toBe('ni3 hao3')
    expect(sylls('Xī’ān')).toEqual(['xi1 an1'])
    expect(sylls('ma0')).toEqual(['ma5'])
    expect(sylls('xian1')).toEqual(['xian1', 'xi an1'])
  })

  it('normalises ü / v / u:', () => {
    expect(sylls('lü4')).toEqual(['lv4'])
    expect(sylls('lv4')).toEqual(['lv4'])
    expect(sylls('lu:4')).toEqual(['lv4'])
    expect(sylls('nǚ')).toEqual(['nv3'])
  })

  it('rejects non-pinyin and keeps r/m explicit-only', () => {
    expect(sylls('water')).toEqual([])
    expect(sylls('hello')).toEqual([])
    expect(sylls('ran')).toEqual(['ran'])
    expect(sylls('wanr')).toEqual([])
    expect(sylls("wan'r")).toEqual(['wan r'])
    expect(sylls('3abc')).toEqual([])
  })

  it('accepts an unfinished last syllable only when asked and only if needed', () => {
    expect(sylls('zhon')).toEqual([])
    expect(sylls('zhon', { allowPartial: true })).toEqual(['zhon…'])
    expect(sylls('xia', { allowPartial: true })).toEqual(['xia', 'xi a'])
  })

  it('plainPinyin matches the SQL generated column', () => {
    expect(plainPinyin('Ni3 hao3')).toBe('nihao')
    expect(plainPinyin('nu:3 er2')).toBe('nver')
    expect(plainPinyin('yi1 bu4 zuo4 , er4 bu4 xiu1')).toBe('yibuzuoerbuxiu')
  })
})

describe('parseQuery — basic', () => {
  it('reads Chinese as a literal pattern', () => {
    const q = parseQuery('喝水', 'basic')
    expect(q.patterns.map(pat)).toEqual(['喝 水'])
    expect(q.english).toBeNull()
    expect(q.hasHanzi).toBe(true)
  })

  it('reads ambiguous Latin as pinyin and English', () => {
    const q = parseQuery('fan', 'basic')
    expect(q.patterns.map(pat)).toEqual(['fan'])
    expect(q.english).toBe('fan')
  })

  it('pinyin with tones is not English; English words are not pinyin', () => {
    expect(parseQuery('shui3', 'basic').english).toBeNull()
    const water = parseQuery('water', 'basic')
    expect(water.patterns).toEqual([])
    expect(water.english).toBe('water')
    expect(parseQuery('to eat', 'basic').english).toBe('to eat')
  })

  it('spaces separate syllables', () => {
    expect(parseQuery('ni hao', 'basic').patterns.map(pat)[0]).toBe('ni hao')
    expect(parseQuery('xi an', 'basic').patterns.map(pat)).toEqual(['xi an'])
  })

  it('handles wildcards with tones and mixed pinyin', () => {
    expect(parseQuery('?3?4', 'basic').patterns.map(pat)).toEqual(['?3 ?4'])
    expect(parseQuery('水*', 'basic').patterns.map(pat)).toEqual(['水 *'])
    expect(parseQuery('我?你', 'basic').patterns.map(pat)).toEqual(['我 ? 你'])
    expect(parseQuery('我ai你', 'basic').patterns.map(pat)).toEqual(['我 ai 你'])
    expect(parseQuery('shui*', 'basic').patterns.map(pat)).toEqual(['shui *'])
  })

  it('refuses wildcard-only patterns', () => {
    expect(parseQuery('*', 'basic').errors.length).toBeGreaterThan(0)
    expect(parseQuery('??', 'basic').errors.length).toBeGreaterThan(0)
  })

  it('keeps non-pinyin Latin next to Chinese as literal headword characters', () => {
    expect(parseQuery('AA制', 'basic').patterns.map(pat)[0]).toBe('A A 制')
    expect(parseQuery('T恤', 'basic').patterns.map(pat)).toEqual(['T 恤'])
  })

  it('supports def: filters, quotes and prefixes', () => {
    const q = parseQuery('shui def:river', 'basic')
    expect(q.patterns.map(pat)).toEqual(['shui'])
    expect(q.defFilters).toEqual(['river'])
    expect(q.english).toBeNull()
    expect(parseQuery('def:"fire truck"', 'basic').english).toBe('fire truck')
    expect(parseQuery('"long"', 'basic').patterns).toEqual([])
    expect(parseQuery('"long"', 'basic').english).toBe('long')
    expect(parseQuery('en: ma', 'basic').patterns).toEqual([])
    expect(parseQuery('py: long', 'basic').english).toBeNull()
  })

  it('records offsets for highlighting', () => {
    const q = parseQuery('ni hao', 'basic')
    const [ni, hao] = q.patterns[0]!
    expect([ni!.from, ni!.to, hao!.from, hao!.to]).toEqual([0, 2, 3, 6])
  })
})

describe('parseQuery — advanced', () => {
  it('turns brackets and bare English words into word slots', () => {
    expect(parseQuery('喝[water]', 'advanced').patterns.map(pat)).toEqual(['喝 [water]'])
    expect(parseQuery('drink water', 'advanced').patterns.map(pat)).toEqual(['[drink] [water]'])
    expect(parseQuery('to drink water', 'advanced').patterns.map(pat)).toEqual(['[to drink] [water]'])
  })

  it('keeps punctuation as separators', () => {
    expect(parseQuery('你好，世界', 'advanced').patterns.map(pat)).toEqual(['你 好 |，| 世 界'])
    expect(parseQuery('你好吗？', 'advanced').patterns.map(pat)).toEqual(['你 好 吗 |？|'])
  })

  it('expands ambiguous pinyin into several patterns', () => {
    expect(parseQuery('xianzai', 'advanced').patterns.map(pat)).toEqual(['xian zai', 'xi an zai'])
  })
})

describe('matchTokens', () => {
  const nihao = entryForm({ simplified: '你好', traditional: '你好', pinyin: 'ni3 hao3' })
  const shuiguo = entryForm({ simplified: '水果', traditional: '水果', pinyin: 'shui3 guo3' })
  const lv = entryForm({ simplified: '绿', traditional: '綠', pinyin: 'lu:4' })
  const name = entryForm({ simplified: '凯茜·弗里曼', traditional: '凱茜·弗里曼', pinyin: 'Kai3 xi1 Fu2 li3 man4' })
  const tokens = (q: string, mode: 'basic' | 'advanced' = 'basic') => parseQuery(q, mode).patterns[0]!

  it('matches pinyin with and without tones', () => {
    expect(matchTokens(tokens('nihao'), nihao)).toBe(true)
    expect(matchTokens(tokens('ni3hao3'), nihao)).toBe(true)
    expect(matchTokens(tokens('ni2hao'), nihao)).toBe(false)
    expect(matchTokens(tokens('lv4'), lv)).toBe(true)
  })

  it('matches simplified or traditional characters', () => {
    expect(matchTokens(tokens('綠'), lv)).toBe(true)
    expect(matchTokens(tokens('绿'), lv)).toBe(true)
  })

  it('handles star and any', () => {
    expect(matchTokens(tokens('水*'), shuiguo)).toBe(true)
    expect(matchTokens(tokens('*果'), shuiguo)).toBe(true)
    expect(matchTokens(tokens('水?'), shuiguo)).toBe(true)
    expect(matchTokens(tokens('水??'), shuiguo)).toBe(false)
    expect(matchTokens(tokens('?3?3'), shuiguo)).toBe(true)
    expect(matchTokens(tokens('?3?4'), shuiguo)).toBe(false)
    expect(matchTokens(tokens('*水*'), shuiguo)).toBe(true)
  })

  it('ignores name separators and capitalisation', () => {
    expect(name.s.length).toBe(5)
    expect(matchTokens(tokens('kaixi*'), name)).toBe(true)
  })

  it('partial last syllable matches as a prefix', () => {
    expect(matchTokens(tokens('shuig'), shuiguo)).toBe(true)
    expect(matchTokens(tokens('shui3gu'), shuiguo)).toBe(false)
  })
})

describe('radicals', async () => {
  const { RADICALS, radicalsFromInput, componentVariants } = await import('./radicals')
  it('has 214 radicals grouped by stroke count', () => {
    expect(RADICALS).toHaveLength(214)
    expect(RADICALS[84]).toMatchObject({ number: 85, char: '水', strokes: 4 })
    expect(RADICALS[213]).toMatchObject({ number: 214, char: '龠', strokes: 17 })
  })
  it('resolves numbers, full forms and variants', () => {
    expect(radicalsFromInput('85')).toEqual([85])
    expect(radicalsFromInput('氵')).toEqual([85])
    expect(radicalsFromInput('讠')).toEqual([149])
    expect(radicalsFromInput('阝')).toEqual([163, 170])
    expect(radicalsFromInput('999')).toEqual([])
  })
  it('expands full forms to positional forms only', () => {
    expect(componentVariants('水')).toEqual(['水', '氵', '氺'])
    expect(componentVariants('氵')).toEqual(['氵'])
    expect(componentVariants('口')).toEqual(['口'])
  })
})

describe('ids patterns', async () => {
  const { parseIdsPattern, formatIdsPattern } = await import('./ids-pattern')
  it('round-trips and reports errors', () => {
    const p = parseIdsPattern('⿰氵?')
    expect(p.error).toBeNull()
    expect(p.node).toEqual({ type: 'op', operator: '⿰', children: [{ type: 'char', character: '氵' }, null] })
    expect(formatIdsPattern(p.node)).toBe('⿰氵?')
    expect(formatIdsPattern(parseIdsPattern('⿱艹 ⿰ ? ？').node)).toBe('⿱艹⿰??')
    expect(parseIdsPattern('⿰氵').error).toMatch(/needs more parts/)
    expect(parseIdsPattern('⿰氵可口').error).toMatch(/extra/)
    expect(parseIdsPattern('').node).toBeNull()
  })
})

describe('review regressions', () => {
  it('conflicting tones in long unseparated pinyin stay fast', () => {
    const t = Date.now()
    expect(syllabify('xian'.repeat(20) + 'à3')).toEqual([])
    parseQuery('xian'.repeat(30), 'basic')
    expect(Date.now() - t).toBeLessThan(200)
  })
  it('an unmarked trailing m / r is an unfinished syllable', () => {
    expect(sylls('nihaom', { allowPartial: true })[0]).toBe('ni hao m…')
    expect(sylls('wom', { allowPartial: true })).toEqual(['wo m…'])
  })
  it('several def: filters stay separate; advanced def: is a slot where typed', () => {
    expect(parseQuery('水 def:big def:red', 'basic').defFilters).toEqual(['big', 'red'])
    expect(parseQuery('def:big 狗', 'advanced').patterns.map(pat)).toEqual(['[big] 狗'])
  })
  it('name dots are ignored; decomposed tone marks normalise', () => {
    expect(parseQuery('亚当·斯密', 'basic').patterns.map(pat)).toEqual(['亚 当 斯 密'])
    const q = parseQuery('nǐ'.normalize('NFD'), 'basic')
    expect(q.hasHanzi).toBe(false)
    expect(q.patterns.map(pat)).toEqual(['ni3'])
  })
})
