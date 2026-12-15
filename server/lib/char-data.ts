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
  /** Single characters jieba tags as particles / interjections (吗 y, 了 ul, 的 uj …). */
  particles: string[]
}

// jieba POS tags of function words that are mostly used on their own, in their
// neutral-tone reading: modal particles, structural/aspect auxiliaries, interjections.
const PARTICLE_TAGS = new Set(['y', 'e', 'o', 'u', 'ul', 'uj', 'uz', 'uv', 'ud', 'ug'])

export function parseJiebaDict(text: string): FrequencyData {
  const words: Array<[string, number]> = []
  const charFreq: Record<string, number> = {}
  const particles: string[] = []
  for (const line of text.split('\n')) {
    const [word, f, pos] = line.trim().split(/\s+/)
    const freq = Number(f)
    if (!word || !Number.isFinite(freq) || freq <= 0) continue
    words.push([word, freq])
    for (const ch of new Set(word)) if (HAN_RE.test(ch)) charFreq[ch] = (charFreq[ch] ?? 0) + freq
    if ([...word].length === 1 && pos && PARTICLE_TAGS.has(pos)) particles.push(word)
  }
  return { words, charFreq, particles }
}

/** [character, codepoint, strokes, radical, residual strokes] */
export type CharRow = [string, string, number | null, number | null, number | null]

export function parseUnihanIrg(text: string): CharRow[] {
  const byCp = new Map<string, { strokes: number | null; radical: number | null; residual: number | null }>()
  // Scan only the two fields we need: splitting the whole ~13 MB file into lines
  // would hold ~1M strings at once on a 128 MB Worker.
  const re = /^U\+([0-9A-F]+)\t(kTotalStrokes|kRSUnicode)\t([^\n]+)$/gm
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [, cp, field, value] = m as unknown as [string, string, string, string]
    const rec = byCp.get(cp) ?? { strokes: null, radical: null, residual: null }
    if (field === 'kTotalStrokes') {
      // Several values: the first is the mainland (G) count.
      rec.strokes = Number(value.split(' ')[0])
    } else {
      // "85.5", "120'.6" (simplified radical form), several readings → first one.
      const r = /^(\d+)'*\.(-?\d+)/.exec(value.split(' ')[0]!)
      if (r) { rec.radical = Number(r[1]); rec.residual = Number(r[2]) }
    }
    byCp.set(cp, rec)
  }
  const rows: CharRow[] = []
  for (const [cp, r] of byCp) rows.push([String.fromCodePoint(parseInt(cp, 16)), `U+${cp}`, r.strokes, r.radical, r.residual])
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
// frequency of its simplified counterpart (for that reading: char_reading must be
// filled first) when that is higher — but not archaic
// or variant forms (灋, 㳒 for 法), whose entries say "variant of".
export const TRADITIONAL_FREQ_SQL = `UPDATE char_info SET freq = sub.f
  FROM (
    SELECT e.traditional AS t, max(ci.freq * coalesce(r.share, 1)) AS f
    FROM dictionary_entry e JOIN char_info ci ON ci.character = e.simplified
      -- only the reading this form stands for: 瞭 is 了 liao3, not the particle le5
      LEFT JOIN char_reading r ON r.character = e.simplified AND r.reading = e.pinyin_norm
    WHERE length(e.traditional) = 1 AND e.simplified <> e.traditional
      AND NOT EXISTS (SELECT 1 FROM dictionary_definition d WHERE d.entry_id = e.id AND d.definition LIKE '%variant of%')
    GROUP BY e.traditional
  ) AS sub
  WHERE char_info.character = sub.t AND sub.f > char_info.freq`

// ── Reading shares ────────────────────────────────────────────────────────────

/** [character, reading, weight, share] */
export type ReadingRow = [string, string, number, number]

/**
 * Per-character reading shares from the dictionary words that use each reading,
 * each word weighted by 1 + ln(1 + freq) (so many words beat one very common one):
 * 说 appears as shuo1 in 说话, 小说 … and as shui4 only in 游说, so shui4 gets a
 * tiny share. Particles (吗, 了, 的 — used mostly on their own, which the words
 * cannot show) get their neutral-tone reading boosted. Headword and pinyin must
 * align position by position.
 */
export function computeReadingShares(
  entries: Array<{ simplified: string; traditional: string; pinyin: string; freq: number }>,
  particles: Iterable<string> = [],
): ReadingRow[] {
  const weights = new Map<string, Map<string, number>>()
  const add = (ch: string, reading: string, w: number) => {
    let m = weights.get(ch)
    if (!m) weights.set(ch, (m = new Map()))
    m.set(reading, (m.get(reading) ?? 0) + w)
  }
  for (const e of entries) {
    const s = [...e.simplified]
    const t = [...e.traditional]
    const syl = e.pinyin.toLowerCase().replace(/u:/g, 'v').split(/\s+/)
    if (syl.length !== s.length || !syl.every((x) => /^[a-z]+[1-5]$/.test(x))) continue
    // A single character's own frequency covers all its readings, so it says
    // nothing about which one is common; proper nouns say little about everyday use.
    const w = s.length === 1 ? 0.5 : (/^[A-Z]/.test(e.pinyin) ? 0.3 : 1) * (1 + Math.log1p(e.freq))
    s.forEach((ch, k) => {
      if (!HAN_RE.test(ch)) return
      add(ch, syl[k]!, w)
      if (t.length === s.length && t[k] !== ch) add(t[k]!, syl[k]!, w)
    })
  }
  for (const ch of particles) {
    const m = weights.get(ch)
    if (!m) continue
    const total = [...m.values()].reduce((a, b) => a + b, 0)
    for (const reading of m.keys()) if (reading.endsWith('5')) m.set(reading, m.get(reading)! + total * 3)
  }
  const rows: ReadingRow[] = []
  for (const [ch, m] of weights) {
    const total = [...m.values()].reduce((a, b) => a + b, 0)
    for (const [reading, w] of m) rows.push([ch, reading, w, w / total])
  }
  return rows
}

export const INSERT_CHAR_READING_SQL = `INSERT OR REPLACE INTO char_reading (character, reading, weight, share)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
  FROM json_each(?)`
