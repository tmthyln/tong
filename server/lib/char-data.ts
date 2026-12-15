// Parsers for the ranking / character data behind dictionary search
// (loaded by server/workflows/refresh-char-data.ts).
//
//   jieba dict.txt   "word freq pos" per line — word frequencies (MIT licence)
//   Unihan IRG file  "U+6C34\tkTotalStrokes\t4", "U+6C34\tkRSUnicode\t85.0"

import { unzipSync } from 'fflate'

export const JIEBA_DICT_URL = 'https://raw.githubusercontent.com/fxsjy/jieba/master/jieba/dict.txt'
export const UNIHAN_ZIP_URL = 'https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip'
const UNIHAN_IRG_FILE = 'Unihan_IRGSources.txt'

const HAN_RE = /\p{Script=Han}/u

export interface FrequencyData {
  /** [word, freq] pairs. */
  words: Array<[string, number]>
  /** Character → summed frequency of every word containing it. */
  charFreq: Record<string, number>
}

export function parseJiebaDict(text: string): FrequencyData {
  const words: Array<[string, number]> = []
  const charFreq: Record<string, number> = {}
  for (const line of text.split('\n')) {
    const [word, f] = line.trim().split(/\s+/)
    const freq = Number(f)
    if (!word || !Number.isFinite(freq) || freq <= 0) continue
    words.push([word, freq])
    for (const ch of new Set(word)) if (HAN_RE.test(ch)) charFreq[ch] = (charFreq[ch] ?? 0) + freq
  }
  return { words, charFreq }
}

/** [character, codepoint, strokes, radical, residual strokes] */
export type CharRow = [string, string, number | null, number | null, number | null]

export function parseUnihanIrg(text: string): CharRow[] {
  const byCp = new Map<string, { strokes: number | null; radical: number | null; residual: number | null }>()
  for (const line of text.split('\n')) {
    if (!line.startsWith('U+')) continue
    const [cp, field, value] = line.split('\t')
    if (!cp || !value || (field !== 'kTotalStrokes' && field !== 'kRSUnicode')) continue
    const rec = byCp.get(cp) ?? { strokes: null, radical: null, residual: null }
    if (field === 'kTotalStrokes') {
      // Several values: the first is the mainland (G) count.
      rec.strokes = Number(value.split(' ')[0])
    } else {
      // "85.5", "120'.6" (simplified radical form), several readings → first one.
      const m = /^(\d+)'*\.(-?\d+)/.exec(value.split(' ')[0]!)
      if (m) { rec.radical = Number(m[1]); rec.residual = Number(m[2]) }
    }
    byCp.set(cp, rec)
  }
  const rows: CharRow[] = []
  for (const [cp, r] of byCp) {
    rows.push([String.fromCodePoint(parseInt(cp.slice(2), 16)), cp, r.strokes, r.radical, r.residual])
  }
  return rows
}

export function extractUnihanIrg(zip: ArrayBuffer): string {
  const files = unzipSync(new Uint8Array(zip), { filter: (f) => f.name === UNIHAN_IRG_FILE })
  const file = files[UNIHAN_IRG_FILE]
  if (!file) throw new Error(`${UNIHAN_IRG_FILE} not found in Unihan.zip`)
  return new TextDecoder('utf-8').decode(file)
}

/** Rows per INSERT … SELECT FROM json_each(?) statement (one bound parameter each). */
export const JSON_INSERT_ROWS = 4000

export const INSERT_WORD_FREQ_SQL = `INSERT OR REPLACE INTO dictionary_word_freq (word, freq)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`

export const INSERT_CHAR_INFO_SQL = `INSERT OR REPLACE INTO char_info (character, codepoint, strokes, radical, radical_strokes, freq)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
         json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]')
  FROM json_each(?)`

// Traditional characters are rare in jieba's (simplified) corpus: give each the
// frequency of its simplified counterpart when that is higher.
export const TRADITIONAL_FREQ_SQL = `UPDATE char_info SET freq = sub.f
  FROM (
    SELECT e.traditional AS t, max(ci.freq) AS f
    FROM dictionary_entry e JOIN char_info ci ON ci.character = e.simplified
    WHERE length(e.traditional) = 1 AND e.simplified <> e.traditional
    GROUP BY e.traditional
  ) AS sub
  WHERE char_info.character = sub.t AND sub.f > char_info.freq`
