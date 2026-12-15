// Pinyin parsing for dictionary queries (shared by the browser and the Worker).
//
// A query's Latin run ("nihao", "ni3 hao3", "nǐhǎo", "xi'an", "lv4", "lu:4") is
// normalised to bare letters plus tone information and split into syllables.
// Unseparated pinyin is ambiguous ("xian" = xian | xi·an, "fangan" = fang·an |
// fan·gan), so syllabify() returns every reading, fewest syllables first.

export type Tone = 1 | 2 | 3 | 4 | 5

export interface Syllable {
  /** Toneless syllable, lowercase, ü written as v ("lv", "nve"). */
  syl: string
  /** Tone the user gave (digit or mark), 5 = neutral; null = any tone. */
  tone: Tone | null
  /** True when this is an unfinished final syllable ("zhon" while typing "zhong"). */
  partial: boolean
  /** Offsets of the syllable in the original run (for highlighting). */
  from: number
  to: number
}

// Every toneless syllable that occurs in CC-CEDICT (derived from the data; the
// rare interjections and dialect readings are kept so they stay searchable).
const SYLLABLE_LIST = `a ai an ang ao ba bai ban bang bao bei ben beng bi bia bian biang biao bie bin bing biu bo bu
ca cai can cang cao ce cen ceng cha chai chan chang chao che chen cheng chi chong chou chu chua chuai chuan chuang
chui chun chuo ci cong cou cu cuan cui cun cuo da dai dan dang dao de dei den deng di dia dian diao die ding diu dong
dou du duan dui dun duo e ei en eng er fa fan fang fei fen feng fiao fo fou fu ga gai gan gang gao ge gei gen geng ging
gong gou gu gua guai guan guang gui gun guo ha hai han hang hao he hei hen heng hm hng hong hou hu hua huai huan huang
hui hun huo ji jia jian jiang jiao jie jin jing jiong jiu ju juan jue jun ka kai kan kang kao ke kei ken keng kong kou
ku kua kuai kuan kuang kui kun kuo la lai lan lang lao le lei leng li lia lian liang liao lie lin ling liu lo long lou
lu luan lun luo lv lve m ma mai man mang mao me mei men meng mi mian miao mie min ming miu mo mou mu na nai nan nang nao
ne nei nen neng ni nian niang niao nie nin ning niu nong nou nu nuan nun nuo nv nve o ou pa pai pan pang pao pei pen
peng pi pian piao pie pin ping po pou pu qi qia qian qiang qiao qie qin qing qiong qiu qu quan que qun r ran rang rao
re ren reng ri rong rou ru rua ruan rui run ruo sa sai san sang sao se sei sen seng sha shai shan shang shao she shei
shen sheng shi shou shu shua shuai shuan shuang shui shun shuo si song sou su suan sui sun suo ta tai tan tang tao te
tei teng ti tian tiao tie ting tong tou tu tuan tui tun tuo wa wai wan wang wei wen weng wo wu xi xia xian xiang xiao
xie xin xing xiong xiu xu xuan xue xun ya yan yang yao ye yi yin ying yo yong you yu yuan yue yun za zai zan zang zao
ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong zhou zhu zhua zhuai zhuan zhuang zhui zhun zhuo
zi zong zou zu zuan zui zun zuo`

export const SYLLABLES: ReadonlySet<string> = new Set(SYLLABLE_LIST.split(/\s+/))

// Syllables that would otherwise split ordinary pinyin (and English) into
// nonsense ("ran" → r·an, "water" → wa·te·r): only accepted when the user marks
// them off with a tone digit, space or apostrophe.
const EXPLICIT_ONLY = new Set(['r', 'm', 'hm', 'hng'])

const SYLLABLE_PREFIXES: ReadonlySet<string> = (() => {
  const s = new Set<string>()
  for (const syl of SYLLABLES) for (let i = 1; i < syl.length; i++) s.add(syl.slice(0, i))
  return s
})()

const MAX_SYLLABLE_LEN = 6

const TONE_MARKS: Record<string, [string, Tone]> = {
  ā: ['a', 1], á: ['a', 2], ǎ: ['a', 3], à: ['a', 4],
  ē: ['e', 1], é: ['e', 2], ě: ['e', 3], è: ['e', 4],
  ī: ['i', 1], í: ['i', 2], ǐ: ['i', 3], ì: ['i', 4],
  ō: ['o', 1], ó: ['o', 2], ǒ: ['o', 3], ò: ['o', 4],
  ū: ['u', 1], ú: ['u', 2], ǔ: ['u', 3], ù: ['u', 4],
  ǖ: ['v', 1], ǘ: ['v', 2], ǚ: ['v', 3], ǜ: ['v', 4], ü: ['v', 5],
  ń: ['n', 2], ň: ['n', 3], ǹ: ['n', 4], ḿ: ['m', 2],
}

/** Characters that may appear inside a pinyin run (letters, tone marks/digits, ', u:). */
export function isPinyinRunChar(ch: string): boolean {
  return /[a-zA-Z0-5':’]/.test(ch) || ch.toLowerCase() in TONE_MARKS
}

interface NormalizedRun {
  letters: string
  /** Original offset of each letter. */
  offsets: number[]
  /** Tone mark seen on letter i (0 = none). */
  markTone: number[]
  /** Letter indices where a syllable must end (exclusive end index). */
  cuts: Set<number>
  /** Tone given by a digit for the syllable ending at index i. */
  digitTone: Map<number, Tone>
  /** Original offset just past the run's last letter/digit. */
  end: number
}

function normalizeRun(run: string, base: number): NormalizedRun | null {
  let letters = ''
  const offsets: number[] = []
  const markTone: number[] = []
  const cuts = new Set<number>()
  const digitTone = new Map<number, Tone>()
  let end = base
  const chars = [...run]
  let off = base
  for (let k = 0; k < chars.length; k++) {
    const raw = chars[k]!
    const lower = raw.toLowerCase()
    const pos = off
    off += raw.length
    if (lower === ':' ) {
      // "u:" → ü
      if (letters.endsWith('u')) {
        letters = letters.slice(0, -1) + 'v'
        continue
      }
      return null
    }
    if (lower === "'" || lower === '’') {
      if (letters.length) cuts.add(letters.length)
      continue
    }
    if (/[0-5]/.test(lower)) {
      if (!letters.length || digitTone.has(letters.length)) return null // digit not after a letter
      digitTone.set(letters.length, (lower === '0' ? 5 : Number(lower)) as Tone)
      cuts.add(letters.length)
      end = pos + 1
      continue
    }
    const mark = TONE_MARKS[lower]
    if (mark) {
      letters += mark[0]
      offsets.push(pos)
      markTone.push(mark[1] === 5 ? 0 : mark[1])
      end = pos + raw.length
      continue
    }
    if (/[a-z]/.test(lower)) {
      letters += lower
      offsets.push(pos)
      markTone.push(0)
      end = pos + raw.length
      continue
    }
    return null
  }
  if (!letters) return null
  cuts.add(letters.length)
  return { letters, offsets, markTone, cuts, digitTone, end }
}

/**
 * Split a Latin run into pinyin syllables. Returns every reading (up to `cap`),
 * fewest syllables first; [] when the run is not pinyin. With `allowPartial`,
 * a run that only parses with an unfinished last syllable ("zhon", "nihaom")
 * is returned with that syllable marked partial.
 */
export function syllabify(run: string, opts: { allowPartial?: boolean; cap?: number; base?: number } = {}): Syllable[][] {
  const cap = opts.cap ?? 8
  const norm = normalizeRun(run, opts.base ?? 0)
  if (!norm) return []
  const full = enumerate(norm, false, cap)
  if (full.length || !opts.allowPartial) return full
  return enumerate(norm, true, cap)
}

function enumerate(norm: NormalizedRun, partialTail: boolean, cap: number): Syllable[][] {
  const { letters, cuts } = norm
  const n = letters.length
  const out: Syllable[][] = []
  // canFinish[i]: a valid parse exists from i to the end (prunes the DFS).
  const canFinish: boolean[] = new Array(n + 1).fill(false)
  canFinish[n] = true
  // ok(i, j): letters i..j can be one syllable. Exact (tone conflicts included), so
  // canFinish is exact and the DFS below never explores a dead end.
  const ok = (i: number, j: number): boolean => {
    for (let c = i + 1; c < j; c++) if (cuts.has(c)) return false // would swallow a forced cut
    let tone = norm.digitTone.get(j) ?? 0
    for (let c = i; c < j; c++) {
      const m = norm.markTone[c]!
      if (m && tone && m !== tone) return false // two different tones in one syllable
      if (m) tone = m
    }
    const s = letters.slice(i, j)
    const partial = partialTail && j === n && SYLLABLE_PREFIXES.has(s)
    if (SYLLABLES.has(s)) {
      // r / m / hm / hng must be marked off on both sides ("yi1dian3r5", "dian r"):
      // an implicit erhua reading would turn English like "water" into wa·te·r.
      // Unmarked at the end while typing, m is still a prefix ("wom" → women); r is
      // not, or "water" would read as wa·te·r(an).
      if (EXPLICIT_ONLY.has(s) && !(cuts.has(j) && (i === 0 || cuts.has(i)))) return partial && s !== 'r'
      return true
    }
    return partial
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = Math.min(n, i + MAX_SYLLABLE_LEN); j > i; j--) {
      if (canFinish[j] && ok(i, j)) { canFinish[i] = true; break }
    }
  }
  if (!canFinish[0]) return []

  const path: Array<[number, number]> = []
  let visits = 0
  const dfs = (i: number): void => {
    if (out.length >= cap * 4 || ++visits > 5000) return
    if (i === n) {
      const sylls = toSyllables(norm, path, partialTail)
      if (sylls) out.push(sylls)
      return
    }
    for (let j = Math.min(n, i + MAX_SYLLABLE_LEN); j > i; j--) {
      if (!canFinish[j] || !ok(i, j)) continue
      path.push([i, j])
      dfs(j)
      path.pop()
    }
  }
  dfs(0)
  // Fewest vowel-initial splits first ("nihao" → ni·hao before ni·ha·o; "xian" →
  // xian before xi·an), then fewest syllables. Such splits stay as alternatives
  // because unseparated input like "woaini" needs them.
  const vowelSplits = (alt: Syllable[]) => alt.filter((x, k) => k > 0 && /^[aeo]/.test(x.syl) && !cuts.has(norm.offsets.indexOf(x.from))).length
  out.sort((a, b) => vowelSplits(a) - vowelSplits(b) || a.length - b.length)
  return out.slice(0, cap)
}

function toSyllables(norm: NormalizedRun, path: Array<[number, number]>, partialTail: boolean): Syllable[] | null {
  const res: Syllable[] = []
  for (let k = 0; k < path.length; k++) {
    const [i, j] = path[k]!
    let tone: Tone | null = norm.digitTone.get(j) ?? null
    for (let c = i; c < j; c++) {
      const m = norm.markTone[c]!
      if (!m) continue
      if (tone !== null && tone !== m) return null
      tone = m as Tone
    }
    const syl = norm.letters.slice(i, j)
    const marked = norm.cuts.has(j) && (i === 0 || norm.cuts.has(i))
    const partial = partialTail && k === path.length - 1 && (!SYLLABLES.has(syl) || (EXPLICIT_ONLY.has(syl) && !marked))
    const from = norm.offsets[i]!
    const to = j < norm.letters.length ? norm.offsets[j]! : norm.end
    res.push({ syl, tone, partial, from, to })
  }
  return res
}

/** Parse one CEDICT pinyin token ("hao3", "Nu:3", "r5", "xx5") into syllable + tone. */
export function parseCedictSyllable(token: string): { syl: string; tone: Tone | null } | null {
  const m = /^([a-z]+)([1-5])?$/.exec(token.toLowerCase().replace(/u:/g, 'v').replace(/ü/g, 'v'))
  if (!m) return null
  return { syl: m[1]!, tone: m[2] ? (Number(m[2]) as Tone) : null }
}

/** Toneless, separator-free pinyin as stored in dictionary_entry.pinyin_plain ("Ni3 hao3" → "nihao"). */
export function plainPinyin(cedictPinyin: string): string {
  return cedictPinyin.toLowerCase().replace(/u:/g, 'v').replace(/[\s1-5,·\-]/g, '')
}
