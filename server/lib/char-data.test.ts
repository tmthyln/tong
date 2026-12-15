import { describe, it, expect } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import {
  parseJiebaDict, parseUnihanIrg, extractUnihanIrg,
  INSERT_WORD_FREQ_SQL, INSERT_CHAR_INFO_SQL, TRADITIONAL_FREQ_SQL,
} from './char-data'
import { dictionaryFixtureDb, insertEntries } from './test/sqlite-d1'

describe('parseJiebaDict', () => {
  it('reads word frequencies and sums character frequencies', () => {
    const { words, charFreq, particles } = parseJiebaDict('水 24314 n\n喝水 302 v\n吗 21245 y\nAT&T 3 nz\nbad line\n')
    expect(words).toEqual([['水', 24314], ['喝水', 302], ['吗', 21245], ['AT&T', 3]])
    expect(charFreq).toEqual({ 水: 24616, 喝: 302, 吗: 21245 })
    expect(particles).toEqual(['吗'])
  })
})

describe('parseUnihanIrg', () => {
  const irg = [
    '# comment',
    'U+6C34\tkIRG_GSource\tG0-4B2E',
    'U+6C34\tkRSUnicode\t85.0',
    'U+6C34\tkTotalStrokes\t4',
    'U+7EA2\tkRSUnicode\t120\'.3',
    'U+7EA2\tkTotalStrokes\t6',
    'U+5E7F\tkRSUnicode\t53.0 53.0',
    'U+5E7F\tkTotalStrokes\t3 3',
  ].join('\n')

  it('reads strokes and radical/residual per character', () => {
    expect(parseUnihanIrg(irg)).toEqual([
      ['水', 'U+6C34', 4, 85, 0],
      ['红', 'U+7EA2', 6, 120, 3],
      ['广', 'U+5E7F', 3, 53, 0],
    ])
  })

  it('extracts the IRG file from the Unihan zip', () => {
    const zip = zipSync({ 'Unihan_IRGSources.txt': strToU8(irg), 'Unihan_Readings.txt': strToU8('x') })
    expect(extractUnihanIrg(zip.buffer as ArrayBuffer)).toBe(irg)
  })
})

describe('char data SQL', () => {
  it('inserts via json_each and lifts traditional frequencies', () => {
    const db = dictionaryFixtureDb()
    insertEntries(db, [{ t: '紅', s: '红', p: 'hong2', d: ['red'] }])
    db.prepare(INSERT_WORD_FREQ_SQL).run(JSON.stringify([['红', 900], ['水', 50]]))
    db.prepare(INSERT_CHAR_INFO_SQL).run(JSON.stringify([
      ['红', 'U+7EA2', 6, 120, 3, 900],
      ['紅', 'U+7D05', 9, 120, 3, 2],
    ]))
    db.prepare(TRADITIONAL_FREQ_SQL).run()
    expect(db.prepare(`SELECT word, freq FROM dictionary_word_freq ORDER BY word`).all()).toEqual([
      { word: '水', freq: 50 }, { word: '红', freq: 900 },
    ])
    expect(db.prepare(`SELECT character, strokes, radical, radical_strokes, freq FROM char_info ORDER BY character`).all()).toEqual([
      { character: '紅', strokes: 9, radical: 120, radical_strokes: 3, freq: 900 },
      { character: '红', strokes: 6, radical: 120, radical_strokes: 3, freq: 900 },
    ])
  })
})

describe('computeReadingShares', async () => {
  const { computeReadingShares } = await import('./char-data')
  it('weights readings by the frequency of the words using them', () => {
    const rows = computeReadingShares([
      { simplified: '说', traditional: '說', pinyin: 'shuo1', freq: 1000 },
      { simplified: '说', traditional: '說', pinyin: 'shui4', freq: 1000 },
      { simplified: '说话', traditional: '說話', pinyin: 'shuo1 hua4', freq: 500 },
      { simplified: '游说', traditional: '遊說', pinyin: 'you2 shui4', freq: 9 },
      { simplified: '21三体综合症', traditional: '21三體綜合症', pinyin: 'er4 shi2 yi1 san1 ti3 zong1 he2 zheng4', freq: 0 },
    ])
    const share = (c: string, r: string) => rows.find((x) => x[0] === c && x[1] === r)?.[3] ?? 0
    const w = (f: number) => 1 + Math.log1p(f)
    expect(share('说', 'shuo1')).toBeCloseTo((0.5 + w(500)) / (1 + w(500) + w(9)), 3)
    expect(share('說', 'shui4')).toBeCloseTo((0.5 + w(9)) / (1 + w(500) + w(9)), 3)
    expect(share('话', 'hua4')).toBe(1)
    expect(rows.some((x) => x[0] === '三')).toBe(false)
  })

  it('boosts the neutral-tone reading of particles', () => {
    const entries = [
      { simplified: '吗', traditional: '嗎', pinyin: 'ma5', freq: 21245 },
      { simplified: '吗', traditional: '嗎', pinyin: 'ma3', freq: 21245 },
      { simplified: '吗啡', traditional: '嗎啡', pinyin: 'ma3 fei1', freq: 400 },
    ]
    const share = (rows: ReturnType<typeof computeReadingShares>) => rows.find((x) => x[0] === '吗' && x[1] === 'ma5')![3]
    expect(share(computeReadingShares(entries))).toBeLessThan(0.2)
    expect(share(computeReadingShares(entries, ['吗']))).toBeGreaterThan(0.7)
  })
})
