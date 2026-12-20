/**
 * Natural ordering for library titles and filenames, so chapters come out in reading order: digit runs compare
 * by value (ch2 < ch10, ２ < １０) and so do Chinese numerals after 第 (第二章 < 第七章 < 第十二章), which a
 * plain string comparison puts in code-point order (第一 第七 第三 第二 第五 …). Other text compares by code
 * point, as before, so unrelated titles keep a predictable order.
 */

const ZH_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const ZH_UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
const ZH_BIG: Record<string, number> = { 万: 1e4, 萬: 1e4 }
const ZH_NUMERAL_CHARS = '零〇一二两兩三四五六七八九十百千万萬'

/** Value of a Chinese numeral such as 十二, 一百零五, 三千五百 or 二〇二六 (null if malformed). */
export function chineseNumeralValue(s: string): number | null {
  if (!s) return null
  // Digit-by-digit numbers (二〇二六, 一二三) read positionally.
  if (/^[零〇一二两兩三四五六七八九]{2,}$/u.test(s)) return Number([...s].map((c) => ZH_DIGIT[c]).join(''))
  let total = 0
  let section = 0
  let digit: number | null = null
  for (const c of s) {
    if (c in ZH_DIGIT) {
      if (ZH_DIGIT[c] === 0) {
        // 零 marks a skipped place (一百零五); it never carries a value of its own.
        if (digit !== null) return null
        continue
      }
      if (digit !== null) return null
      digit = ZH_DIGIT[c]!
    } else if (c in ZH_UNIT) {
      section += (digit ?? 1) * ZH_UNIT[c]!
      digit = null
    } else if (c in ZH_BIG) {
      total += (section + (digit ?? 0)) * ZH_BIG[c]!
      section = 0
      digit = null
    } else {
      return null
    }
  }
  return total + section + (digit ?? 0)
}

type Part = string | number

const TOKEN = new RegExp(`([0-9]+|[０-９]+)|(?<=第)([${ZH_NUMERAL_CHARS}]+)`, 'gu')

function fullwidthToAscii(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
}

/** Split into alternating text and numeric parts. */
export function naturalParts(s: string): Part[] {
  const parts: Part[] = []
  let last = 0
  for (const m of s.matchAll(TOKEN)) {
    const value = m[1] !== undefined ? Number(fullwidthToAscii(m[1])) : chineseNumeralValue(m[2] ?? '')
    if (value === null || !Number.isFinite(value)) continue
    if (m.index > last) parts.push(s.slice(last, m.index))
    parts.push(value)
    last = m.index + m[0].length
  }
  if (last < s.length) parts.push(s.slice(last))
  return parts
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Comparator: numbers by value, numbers before text, text by code point. */
export function naturalCompare(a: string, b: string): number {
  const pa = naturalParts(a)
  const pb = naturalParts(b)
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]!
    const y = pb[i]!
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x - y
    } else if (typeof x === 'number') {
      return -1
    } else if (typeof y === 'number') {
      return 1
    } else {
      const c = compareText(x, y)
      if (c !== 0) return c
    }
  }
  if (pa.length !== pb.length) return pa.length - pb.length
  return compareText(a, b)
}
