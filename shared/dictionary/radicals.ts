// The 214 Kangxi radicals and the variant forms they take inside characters.
//
// Canonical forms and simplified forms come from Unicode's CJKRadicals.txt
// (unified ideographs, not the U+2F00 compatibility block); stroke groups are the
// traditional Kangxi ordering (radical numbers rise with stroke count); positional
// forms (氵 for 水, 扌 for 手 …) are the ones cjkvi-ids actually uses as components.

const RADICAL_CHARS =
  '一丨丶丿乙亅二亠人儿入八冂冖冫几凵刀力勹匕匚匸十卜卩厂厶又口囗土士夂夊夕大女子宀寸小尢尸屮山巛工己巾干幺广廴廾弋弓彐彡彳' +
  '心戈戶手支攴文斗斤方无日曰月木欠止歹殳毋比毛氏气水火爪父爻爿片牙牛犬玄玉瓜瓦甘生用田疋疒癶白皮皿目矛矢石示禸禾穴立' +
  '竹米糸缶网羊羽老而耒耳聿肉臣自至臼舌舛舟艮色艸虍虫血行衣襾見角言谷豆豕豸貝赤走足身車辛辰辵邑酉釆里金長門阜隶隹雨靑非' +
  '面革韋韭音頁風飛食首香馬骨高髟鬥鬯鬲鬼魚鳥鹵鹿麥麻黃黍黑黹黽鼎鼓鼠鼻齊齒龍龜龠'

/** Radical number → other forms (simplified + positional), as unified ideographs. */
const VARIANT_FORMS: Record<number, string> = {
  9: '亻', 18: '刂', 26: '㔾', 47: '巜川', 61: '忄', 63: '户', 64: '扌龵', 66: '攵', 75: '朩', 78: '歺',
  85: '氵氺', 86: '灬', 87: '爫', 90: '丬', 93: '牜', 94: '犭', 96: '王', 113: '礻', 120: '糹纟', 122: '罒',
  125: '耂', 130: '⺼', 140: '艹', 145: '衤', 146: '覀西', 147: '见', 149: '訁讠', 154: '贝', 159: '车',
  162: '辶', 163: '阝', 167: '釒钅', 168: '长', 169: '门', 170: '阝', 174: '青', 178: '韦', 181: '页',
  182: '风', 183: '飞', 184: '飠𩙿饣', 187: '马', 195: '鱼', 196: '鸟', 197: '卤', 199: '麦', 201: '黄',
  205: '黾', 210: '齐', 211: '齿', 212: '龙', 213: '龟',
}

// First radical number of each stroke count (Kangxi ordering).
const STROKE_GROUPS: Array<[number, number]> = [
  [1, 1], [7, 2], [30, 3], [61, 4], [95, 5], [118, 6], [147, 7], [167, 8], [176, 9], [187, 10],
  [195, 11], [201, 12], [205, 13], [209, 14], [211, 15], [212, 16], [214, 17],
]

export interface Radical {
  number: number
  char: string
  strokes: number
  /** Other forms, e.g. 氵氺 for 水. */
  variants: string[]
}

export const RADICALS: Radical[] = [...RADICAL_CHARS].map((char, i) => {
  const number = i + 1
  let strokes = 0
  for (const [first, s] of STROKE_GROUPS) if (number >= first) strokes = s
  return { number, char, strokes, variants: [...(VARIANT_FORMS[number] ?? '')] }
})

const BY_FORM = new Map<string, number[]>()
for (const r of RADICALS) {
  for (const f of [r.char, ...r.variants]) {
    const list = BY_FORM.get(f) ?? []
    list.push(r.number)
    BY_FORM.set(f, list)
  }
}

/** Radical numbers named by user input: "85", "水", "氵" → [85]; "阝" → [163, 170]. */
export function radicalsFromInput(input: string): number[] {
  const s = input.trim()
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s)
    return n >= 1 && n <= 214 ? [n] : []
  }
  return BY_FORM.get(s) ?? []
}

/**
 * A radical's full form plus the forms it takes inside characters: 水 → 水氵氺,
 * 言 → 言訁讠. One-directional: 氵 or 王 stay as they are (王 → 玉 would drag in 国).
 */
export function componentVariants(ch: string): string[] {
  const r = RADICALS.find((x) => x.char === ch)
  return r ? [...new Set([ch, r.char, ...r.variants])] : [ch]
}
