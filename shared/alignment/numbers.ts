/**
 * Numeric facts in a short phrase (an aligned group's text), normalized so the two sides can be compared:
 * cardinal values (2005, 1500万 = 15000000, 4.6亿 = 460000000, "15 million", "two hundred"), months (5月 / May) and
 * weekdays (周三 / 星期三 / Wednesday). The research benchmark's hardest mistranslations are exactly these near misses
 * (下周三 -> next Tuesday, 1989 -> 1998) — a dual encoder or the aligner rates them as perfect matches.
 *
 * Precision over recall: a bare 一 / "one" (also "a", "always" in 一直, a pronoun) yields nothing, nor do vague
 * quantities (几, 数十 / "scores of").
 */

export type NumFact = `n:${number}` | `m:${number}` | `w:${number}`

const ZH_DIGIT: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const ZH_UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
const ZH_BIG: Record<string, number> = { 万: 1e4, 亿: 1e8 }

/** Value of a Chinese numeral like 三千五百, 十二, 两万三千 (null if malformed). */
export function zhNumeral(s: string): number | null {
  let total = 0, section = 0, digit: number | null = null
  for (const c of s) {
    if (c in ZH_DIGIT) {
      if (digit != null) {
        // digit sequences like 二〇〇五 (years): read positionally
        if (/^[零〇一二三四五六七八九]+$/.test(s)) return Number([...s].map((x) => ZH_DIGIT[x]).join(''))
        return null
      }
      digit = ZH_DIGIT[c]!
    } else if (c in ZH_UNIT) {
      section += (digit ?? 1) * ZH_UNIT[c]!
      digit = null
    } else if (c in ZH_BIG) {
      total += (section + (digit ?? 0)) * ZH_BIG[c]!
      section = 0
      digit = null
    } else return null
  }
  return total + section + (digit ?? 0)
}

const ZH_WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

export function zhFacts(text: string): NumFact[] {
  const out: NumFact[] = []
  let rest = text
  // weekdays: 星期三 / 周三 / 礼拜三
  rest = rest.replace(/(?:星期|礼拜|周)([一二三四五六日天])/g, (_, d: string) => {
    out.push(`w:${ZH_WEEKDAY[d]!}`)
    return ' '
  })
  // months: 5月 / 十二月 (not 个月 = "months" as a duration)
  rest = rest.replace(/(\d{1,2}|[一二三四五六七八九十]{1,3})月/g, (m, n: string, off: number) => {
    if (rest[off - 1] === '个') return m
    const v = /\d/.test(n) ? Number(n) : zhNumeral(n)
    if (v != null && v >= 1 && v <= 12) {
      out.push(`m:${v}`)
      return ' '
    }
    return m
  })
  // arabic numbers with an optional 万/亿 scale: 2005, 1,500, 4.6亿, 1500万
  rest = rest.replace(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*([万亿])?/g, (_, n: string, big?: string) => {
    out.push(`n:${round(Number(n.replace(/,/g, '')) * (big ? ZH_BIG[big]! : 1))}`)
    return ' '
  })
  // Chinese numerals (two or more characters, or one that is not 一): 三千, 十二, 两
  for (const m of rest.matchAll(/[零〇一二两三四五六七八九十百千万亿]+/g)) {
    const s = m[0]
    if (s === '一' || /^一(直|些|般|起|定|样|切|旦|致|同|向|边|会儿?)/.test(rest.slice(m.index))) continue
    if (s === '万一' || s === '千万') continue // "in case", "by all means"
    const v = zhNumeral(s)
    if (v != null && v !== 1) out.push(`n:${v}`)
  }
  return out
}

const EN_SMALL: Record<string, number> = {
  zero: 0, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
}
const EN_ORD: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  eleventh: 11, twelfth: 12, twentieth: 20, thirtieth: 30,
}
const EN_SCALE: Record<string, number> = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 }
const EN_MONTH = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const EN_WEEKDAY = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

export function enFacts(text: string): NumFact[] {
  const out: NumFact[] = []
  const toks = text.toLowerCase().match(/\d+(?:,\d{3})*(?:\.\d+)?(?:st|nd|rd|th)?|[a-z]+(?:-[a-z]+)?/g) ?? []
  let cur: number | null = null // number being built from words / digits + scale words
  const flush = () => {
    if (cur != null) out.push(`n:${round(cur)}`)
    cur = null
  }
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!
    const num = /^\d/.test(t) ? Number(t.replace(/,|st|nd|rd|th/g, '')) : null
    if (num != null) {
      flush()
      cur = num
      continue
    }
    if (t in EN_SCALE) {
      if (cur == null && (toks[k - 1] === 'a' || toks[k - 1] === 'one')) cur = 1
      if (cur != null) {
        cur *= EN_SCALE[t]!
        continue
      }
      continue
    }
    const parts = t.split('-') // twenty-five
    if (parts.every((p) => p in EN_SMALL)) {
      const v = parts.reduce((s, p) => s + EN_SMALL[p]!, 0)
      if (cur != null && cur >= 100 && v < 100) cur += v // two hundred five
      else {
        flush()
        cur = v
      }
      continue
    }
    flush()
    if (t in EN_ORD && EN_ORD[t] !== 1 && t !== 'second') out.push(`n:${EN_ORD[t]!}`) // "first"/"second" are rarely numeric
    const mi = EN_MONTH.indexOf(t)
    // "may" as a month only when it looks like a date (May 22 / 22 May / in May 2005)
    if (mi >= 0 && (t !== 'may' || /^\d/.test(toks[k + 1] ?? '') || /^\d/.test(toks[k - 1] ?? ''))) out.push(`m:${mi + 1}`)
    const wi = EN_WEEKDAY.indexOf(t)
    if (wi >= 0) out.push(`w:${wi + 1}`)
  }
  flush()
  return out
}

/**
 * Units whose value depends on context, where the check abstains rather than guess (the clef judge, which reads the
 * sentence, covers those groups): 旬 is ten days (上旬, 中旬) or a decade of age (年过五旬).
 */
const ZH_AMBIGUOUS = /旬/

export function ambiguousNumber(text: string, lang: string): boolean {
  return lang === 'zh' && ZH_AMBIGUOUS.test(text)
}

export function facts(text: string, lang: string): NumFact[] {
  return lang === 'zh' ? zhFacts(text) : enFacts(text)
}

const round = (x: number) => Math.round(x * 1e6) / 1e6

/** Facts on one side missing from the other (as sets); empty when either side has none (nothing to compare). */
export function factMismatch(a: readonly NumFact[], b: readonly NumFact[]): { onlyA: NumFact[]; onlyB: NumFact[] } {
  if (!a.length || !b.length) return { onlyA: [], onlyB: [] }
  const A = new Set(a), B = new Set(b)
  return { onlyA: [...A].filter((x) => !B.has(x)), onlyB: [...B].filter((x) => !A.has(x)) }
}

export function describeFact(f: NumFact): string {
  const [k, v] = [f[0], Number(f.slice(2))]
  if (k === 'm') return EN_MONTH[v - 1]![0]!.toUpperCase() + EN_MONTH[v - 1]!.slice(1)
  if (k === 'w') return EN_WEEKDAY[v - 1]![0]!.toUpperCase() + EN_WEEKDAY[v - 1]!.slice(1)
  return Number.isInteger(v) && v < 10000 ? String(v) : v.toLocaleString('en-US') // years read as 2005, not 2,005
}
