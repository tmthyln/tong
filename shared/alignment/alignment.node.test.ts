/**
 * Alignment classification vs the research repo's LLM benchmark (100 zh-en pairs with gold group types;
 * fixtures/classify-bench.json from ../cross-lingual-alignment scripts/web/export_tong_classify.py; its glide_samples
 * from scripts/web/export_tong_judge.py).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { entityIssues, numberIssues, untranslatedIssues } from './checks'
import { classifyAlignment } from './classify'
import { clefQuestions, clefState, readout, simplifyAnswers } from './clef'
import { buildGroups } from './groups'
import { enFacts, zhFacts, zhNumeral } from './numbers'
import { structuralType } from './structural'
import type { ClassifyInput, GroupType, Link, Span } from './types'

interface Rec {
  id: string; half: string; src_lang: string; tgt_lang: string; src: string[]; tgt: string[]
  groups: Array<{ s: number[]; t: number[]; type: GroupType }>
  links: Link[]
}
interface Sample {
  id: string; group: number; type: string; state: string; questions: Record<string, unknown>
  answers: Record<string, Record<string, number> | number>; cal: { type: string; p_shifted: number }
}
/** The same groups as clef_samples (same prompt), with GLiDE's answers (scripts/web/export_tong_judge.py). */
type JudgeSample = Omit<Sample, 'state' | 'questions'>
const fx = JSON.parse(readFileSync(new URL('./fixtures/classify-bench.json', import.meta.url), 'utf8')) as {
  records: Rec[]; clef_samples: Sample[]; glide_samples: JudgeSample[]
}

/** Tokens -> text + spans, joined as the research repo's `join_text` (zh without spaces, en with). */
function joined(toks: string[], lang: string): { text: string; spans: Span[] } {
  const sep = lang === 'zh' ? '' : ' '
  const spans: Span[] = []
  let pos = 0
  for (const t of toks) {
    spans.push([pos, pos + t.length])
    pos += t.length + sep.length
  }
  return { text: toks.join(sep), spans }
}

function f1(gold: string[], pred: string[], cls: string) {
  const tp = gold.filter((g, i) => g === cls && pred[i] === cls).length
  const p = tp / Math.max(1, pred.filter((x) => x === cls).length), r = tp / Math.max(1, gold.filter((x) => x === cls).length)
  return p + r ? (2 * p * r) / (p + r) : 0
}

describe('structural types on gold groups (benchmark, zh-en)', () => {
  const gold: string[] = [], pred: string[] = []
  for (const r of fx.records) for (const g of r.groups) {
    gold.push(g.type)
    pred.push(structuralType({ src: g.s, tgt: g.t }, r.src, r.tgt, r.src_lang, r.tgt_lang))
  }
  it('matches the research rule on the classes it can decide', () => {
    const scores = Object.fromEntries(['equivalent', 'function', 'omission', 'addition'].map((c) => [c, Number(f1(gold, pred, c).toFixed(3))]))
    process.stderr.write(`structural F1 on ${gold.length} gold groups: ${JSON.stringify(scores)}\n`)
    // research rule baseline (zh-en + en-zh slice, with LaBSE): equivalent .73, function .69, omission .79, addition .60
    expect(scores.function).toBeGreaterThan(0.65)
    expect(scores.omission).toBeGreaterThan(0.7)
    expect(scores.addition).toBeGreaterThan(0.55)
    expect(scores.equivalent).toBeGreaterThan(0.7)
  })
})

describe('groups from links', () => {
  it('forms connected components and unaligned spans, punctuation split off', () => {
    const src = ['我', '喜欢', '北京', '烤鸭', '，', '很', '好吃']
    const tgt = ['I', 'like', 'Peking', 'duck']
    const links: Link[] = [[0, 0, 1], [1, 1, 1], [2, 2, 1], [3, 3, 1], [2, 3, 0.9]]
    const g = buildGroups(src.length, tgt.length, links, src, tgt)
    expect(g).toEqual([
      { src: [0], tgt: [0] }, { src: [1], tgt: [1] }, { src: [2, 3], tgt: [2, 3] },
      { src: [4], tgt: [] }, { src: [5, 6], tgt: [] },
    ])
    expect(g.map((x) => structuralType(x, src, tgt, 'zh', 'en'))).toEqual(['function', 'equivalent', 'equivalent', 'function', 'omission'])
  })

  it('classifies the E52b alignments of the benchmark without throwing, flagging some omissions', () => {
    let omissions = 0
    for (const r of fx.records) {
      const s = joined(r.src, r.src_lang), t = joined(r.tgt, r.tgt_lang)
      const c = classifyAlignment({ srcText: s.text, tgtText: t.text, srcLang: r.src_lang, tgtLang: r.tgt_lang, srcWords: s.spans, tgtWords: t.spans, links: r.links })
      omissions += c.groups.filter((g) => g.type === 'omission').length
      const covered = new Set(c.groups.flatMap((g) => g.src))
      expect(covered.size).toBe(r.src.length) // every source word is in exactly one group
    }
    expect(omissions).toBeGreaterThan(0)
  })
})

describe('numbers, dates, weekdays', () => {
  it('reads Chinese and English quantities', () => {
    expect(zhNumeral('三千五百')).toBe(3500)
    expect(zhNumeral('两万三千')).toBe(23000)
    expect(zhNumeral('二〇〇五')).toBe(2005)
    expect(zhFacts('1500万欧元')).toEqual(['n:15000000'])
    expect(zhFacts('4.6亿美元')).toEqual(['n:460000000'])
    expect(zhFacts('5月22日')).toEqual(['m:5', 'n:22'])
    expect(zhFacts('下周三')).toEqual(['w:3'])
    expect(zhFacts('一直')).toEqual([])
    expect(zhFacts('三个月')).toEqual(['n:3'])
    expect(enFacts('15 million euros')).toEqual(['n:15000000'])
    expect(enFacts('460 million US dollars')).toEqual(['n:460000000'])
    expect(enFacts('two hundred five')).toEqual(['n:205'])
    expect(enFacts('May 22')).toEqual(['m:5', 'n:22'])
    expect(enFacts('it may rain')).toEqual([])
    expect(enFacts('next Tuesday')).toEqual(['w:2'])
    expect(enFacts('one of them')).toEqual([])
  })

  it('flags mismatched numbers in an aligned group, not matching ones', () => {
    const mk = (src: string[], tgt: string[], links: Link[]): ClassifyInput => {
      const s = joined(src, 'zh'), t = joined(tgt, 'en')
      return { srcText: s.text, tgtText: t.text, srcLang: 'zh', tgtLang: 'en', srcWords: s.spans, tgtWords: t.spans, links }
    }
    const bad = mk(['下', '周三', '见'], ['see', 'you', 'next', 'Tuesday'], [[0, 2, 1], [1, 3, 1], [2, 0, 1]])
    const groups = buildGroups(3, 4, bad.links, ['下', '周三', '见'], ['see', 'you', 'next', 'Tuesday'])
    expect(numberIssues(bad, groups).map((i) => i.message)).toEqual(['“周三” is rendered as “Tuesday”: Wednesday in the source vs Tuesday in the translation'])
    // a numeral split by segmentation (二 | 十九岁 = 29) is read whole
    const split = mk(['今年', '二', '十九岁'], ['twenty-nine', 'years', 'old'], [[2, 0, 1], [2, 1, 1], [2, 2, 1]])
    expect(numberIssues(split, buildGroups(3, 3, split.links, ['今年', '二', '十九岁'], ['twenty-nine', 'years', 'old']))).toEqual([])
    // 旬 is ten days or a decade depending on context: no guess, no issue
    const xun = mk(['年', '过', '五旬'], ['in', 'his', 'fifties'], [[2, 2, 1]])
    expect(numberIssues(xun, buildGroups(3, 3, xun.links, ['年', '过', '五旬'], ['in', 'his', 'fifties']))).toEqual([])
    const ok = mk(['1500万', '欧元'], ['15', 'million', 'euros'], [[0, 0, 1], [0, 1, 1], [1, 2, 1]])
    expect(numberIssues(ok, buildGroups(2, 3, ok.links, ['1500万', '欧元'], ['15', 'million', 'euros']))).toEqual([])
  })
})

describe('entity and untranslated checks', () => {
  const src = '杭州的西湖很美。杭州人很热情。'
  const srcWords: Span[] = [[0, 2], [2, 3], [3, 5], [5, 6], [6, 7], [7, 8], [8, 10], [10, 11], [11, 12], [12, 14], [14, 15]]
  it('flags a known entity rendered against its preferred translation', () => {
    const tgt = 'West Lake in Guangzhou is beautiful. Hangzhou people are warm.'
    const tgtWords: Span[] = [...tgt.matchAll(/\w+|[^\s\w]/g)].map((m) => [m.index, m.index + m[0].length] as const)
    const inp: ClassifyInput = { srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en', srcWords, tgtWords,
      links: [[0, 3, 1], [2, 0, 1], [2, 1, 1], [6, 7, 1]], entities: [{ text: '杭州', preferred: 'Hangzhou' }] }
    const issues = entityIssues(inp)
    expect(issues).toHaveLength(1)
    expect(issues[0]!.message).toBe('杭州 is rendered as “Guangzhou”, but its preferred translation is “Hangzhou”')
    expect(issues[0]!.src).toEqual([0])
    // consistent everywhere: nothing to report
    const fixed = 'West Lake in Hangzhou is beautiful. Hangzhou people are warm.'
    expect(entityIssues({ ...inp, tgtText: fixed })).toEqual([])
  })

  it('flags Chinese left in the translation', () => {
    const tgt = 'The 西湖 is beautiful.'
    const tgtWords: Span[] = [[0, 3], [4, 6], [7, 9], [10, 19], [19, 20]]
    const issues = untranslatedIssues({ srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en', srcWords, tgtWords, links: [] })
    expect(issues.map((i) => i.tgt)).toEqual([[1]])
  })
})

describe('judge prompt + calibrated readouts (parity with the research repo)', () => {
  it('builds the exact single_gloss_back state and questions', () => {
    for (const s of fx.clef_samples) {
      const r = fx.records.find((x) => x.id === s.id)!
      const g = r.groups[s.group]!
      const src = joined(r.src, r.src_lang), tgt = joined(r.tgt, r.tgt_lang)
      expect(clefState(src.text, tgt.text, src.spans, tgt.spans, { src: g.s, tgt: g.t }, r.src_lang, r.tgt_lang, 'all')).toBe(s.state)
      expect(clefQuestions(r.src_lang)).toEqual(s.questions)
    }
  })

  it.each([
    ['clef', fx.clef_samples],
    ['glide', fx.glide_samples],
  ] as const)('reproduces the %s calibrated readout', (judge, samples: readonly JudgeSample[]) => {
    expect(samples.map((s) => `${s.id}:${s.group}`)).toEqual(fx.clef_samples.map((s) => `${s.id}:${s.group}`))
    let agree = 0
    for (const s of samples) {
      const out = readout(simplifyAnswers(s.answers), judge)
      expect(out.type).toBe(s.cal.type)
      expect(out.pShift).toBeCloseTo(s.cal.p_shifted, 6)
      if (out.type === s.type) agree++
    }
    expect(agree).toBeGreaterThan(samples.length / 2)
  })
})
