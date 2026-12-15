import { describe, it, expect } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import {
  parseJiebaDict, parseUnihanIrg, extractUnihanIrg,
  INSERT_WORD_FREQ_SQL, INSERT_CHAR_INFO_SQL, TRADITIONAL_FREQ_SQL,
} from './char-data'
import { dictionaryFixtureDb, insertEntries } from './test/sqlite-d1'

describe('parseJiebaDict', () => {
  it('reads word frequencies and sums character frequencies', () => {
    const { words, charFreq } = parseJiebaDict('水 24314 n\n喝水 302 v\nAT&T 3 nz\nbad line\n')
    expect(words).toEqual([['水', 24314], ['喝水', 302], ['AT&T', 3]])
    expect(charFreq).toEqual({ 水: 24616, 喝: 302 })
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
