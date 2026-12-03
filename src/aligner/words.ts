/** Word segmentation with character offsets. */

export interface Word {
  text: string
  start: number // inclusive char offset (UTF-16 code units)
  end: number   // exclusive
}

/**
 * GLiNER2's WhitespaceTokenSplitter (`gliner2/processing/word_splitter.py`), which also defines the model's text words.
 * Python's `\w` (str regex) ≈ letters, digits/numerics and underscore.
 */
const GLINER_WORD =
  /(?:https?:\/\/[^\s]+|www\.[^\s]+)|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|@[a-z0-9_]+|[\p{L}\p{N}_]+(?:[-_][\p{L}\p{N}_]+)*|\S/giu

export function glinerSplit(text: string, lower = true): Word[] {
  const out: Word[] = []
  for (const m of text.matchAll(GLINER_WORD)) {
    out.push({ text: lower ? m[0].toLowerCase() : m[0], start: m.index, end: m.index + m[0].length })
  }
  return out
}

const CJK = /[一-鿿㐀-䶿]/g

export function isCjk(text: string): boolean {
  const n = text.length
  return n > 0 && (text.match(CJK)?.length ?? 0) / n > 0.3
}

let zhSegmenter: Intl.Segmenter | null = null

/**
 * Words of a sentence/paragraph. Chinese: ICU dictionary segmentation (`Intl.Segmenter`), every non-space segment
 * (punctuation included, as in the jieba / gold tokens the aligner was trained on). Other languages: the GLiNER regex.
 */
export function segmentWords(text: string, lang: string): Word[] {
  if (lang !== 'zh') return glinerSplit(text, false)
  zhSegmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
  const out: Word[] = []
  for (const s of zhSegmenter.segment(text)) {
    if (!s.segment.trim()) continue
    // ICU keeps runs like "2024年" or "iPhone15" together; a segment never contains whitespace except as its own segment.
    const w = { text: s.segment, start: s.index, end: s.index + s.segment.length }
    const prev = out.at(-1)
    if (prev && prev.end === w.start && splitsNumeral(prev.text, w.text)) {
      // keep a numeral whole: ICU cuts 二十九岁 into 二 | 十九岁 (the aligner was trained on jieba / gold words, which don't)
      prev.text += w.text
      prev.end = w.end
    } else out.push(w)
  }
  return out
}

const NUMERAL = '[零〇一二两三四五六七八九十百千万亿0-9０-９]'
const ALL_NUMERAL = new RegExp(`^${NUMERAL}+$`)

/** Two adjacent segments that cut through one numeral: one side is all numeral characters (not a lone 一, which is
 * usually "a" or part of a word like 一直) and the cut falls between numeral characters. */
function splitsNumeral(a: string, b: string): boolean {
  const whole = (s: string) => ALL_NUMERAL.test(s) && s !== '一'
  return (whole(a) || whole(b)) && new RegExp(`${NUMERAL}$`).test(a) && new RegExp(`^${NUMERAL}`).test(b)
}

/** Join words with single spaces (the training-time input layout) and return each word's offsets in the joined text. */
export function joinWords(words: readonly string[]): { text: string; offsets: Array<[number, number]> } {
  const offsets: Array<[number, number]> = []
  let pos = 0
  for (const w of words) {
    offsets.push([pos, pos + w.length])
    pos += w.length + 1
  }
  return { text: words.join(' '), offsets }
}

/**
 * Index of the word under textContent offset `off`. The caret sits *between* characters, so the character after it
 * (or, at a word's end, the one before) decides; null between words.
 */
export function wordAtOffset(words: ReadonlyArray<readonly [number, number]>, off: number): number | null {
  let hit: number | null = null
  words.forEach(([s, e], i) => {
    if (s <= off && off < e) hit = i
    else if (hit == null && off === e) hit = i
  })
  return hit
}
