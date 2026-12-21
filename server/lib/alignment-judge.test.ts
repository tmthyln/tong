import { describe, expect, it } from 'vitest'
import { FASTINO_URL, askFastino, estimateUsd, judgeClassification, judgeFor, mapLimitUntil, type AskFn } from './alignment-judge'
import { classifyAlignment, reclassify } from '../../shared/alignment/classify'
import { isMispaired, pendingCount, trustedLinks, validatedIssues } from '../../shared/alignment/judgement'
import type { ClefAnswers } from '../../shared/alignment/clef'
import type { AlignmentClassification, ClassifyInput, Link, Span } from '../../shared/alignment/types'

/** Words found in order in the text. */
function spans(text: string, words: string[]): Span[] {
  let pos = 0
  return words.map((w) => {
    const s = text.indexOf(w, pos)
    if (s < 0) throw new Error(`${w} not in ${text}`)
    pos = s + w.length
    return [s, pos] as const
  })
}
function input(srcText: string, src: string[], tgtText: string, tgt: string[], links: Array<[number, number]>, entities?: ClassifyInput['entities']): ClassifyInput {
  return { srcText, tgtText, srcLang: 'zh', tgtLang: 'en', srcWords: spans(srcText, src), tgtWords: spans(tgtText, tgt),
    links: links.map(([i, j]) => [i, j, 1] as Link), entities }
}

interface Script {
  /** Per marked pair "源|target": what the judge says of it. Unlisted pairs are equivalent. */
  shifted?: Record<string, { p?: number; mispaired: number }>
  /** Per marked span: p(expressed nowhere in the other text). */
  gaps?: Record<string, number>
  untranslated?: number
  /** Per unlinked span: the words picked as its counterpart. Unlisted spans have none. */
  counterparts?: Record<string, string>
}
const markedWords = (state: string, side: 'source' | 'translation') => new RegExp(`Marked ${side} words: "(.*)"`).exec(state)?.[1] ?? ''

/** A judge answering from a script; records what it was asked. */
function judgeWith(script: Script) {
  const asked: string[] = []
  const ask: AskFn = async (state, questions): Promise<{ answers: ClefAnswers; tokens: number }> => {
    const s = markedWords(state, 'source'), t = markedWords(state, 'translation')
    const q = Object.keys(questions)[0]!
    asked.push(`${q}:${s}|${t}`)
    const hit = script.shifted?.[`${s}|${t}`]
    if (q === 'rel') {
      const bad = hit ? (hit.p ?? 0.99) : 0.001
      return { tokens: 500, answers: { rel: { equivalent: 0.995 - bad, partial: 0.001, paraphrase: 0.001, mistranslated: bad, function: 0.001 }, back: !hit ? 0.98 : bad < 0.5 ? 0.6 : 0.02 } }
    }
    if (q === 'pair') return { tokens: 500, answers: { pair: { mispaired: hit!.mispaired, error: 1 - hit!.mispaired, fine: 0 } } }
    if (q === 'which') {
      const options = (questions[q] as { criteria: Record<string, string> }).criteria, pick = script.counterparts?.[s || t]
      const chosen = Object.keys(options).find((o) => pick && options[o]!.startsWith(`“${pick}”`)) ?? 'none'
      return { tokens: 400, answers: { which: Object.fromEntries(Object.keys(options).map((o) => [o, o === chosen ? 0.9 : 0.1 / Object.keys(options).length])) } }
    }
    if (q === 'info') return { tokens: 300, answers: { info: script.gaps?.[s || t] ?? 0.05 } }
    return { tokens: 300, answers: { left: { untranslated: script.untranslated ?? 0, gloss: 1 - (script.untranslated ?? 0) } } }
  }
  return { ask, asked }
}
const kinds = (c: Parameters<typeof validatedIssues>[0]) => validatedIssues(c).map((i) => i.kind)

const hangzhou = input('他昨天去了杭州。', ['他', '昨天', '去了', '杭州', '。'], 'He went to Guangzhou.', ['He', 'went', 'to', 'Guangzhou', '.'], [[0, 0], [2, 1], [3, 3], [4, 4]])

describe('the gate: nothing is an issue until the judge confirms it', () => {
  it('raises nothing by itself, and says what is to be judged', () => {
    const c = classifyAlignment(hangzhou)
    expect(c.groups.find((g) => g.type === 'omission')?.src).toEqual([1]) // 昨天: unlinked
    expect(validatedIssues(c)).toEqual([])
    expect(pendingCount(c)).toBe(3) // 去了–went, 杭州–Guangzhou, 昨天
  })

  it('confirms a mistranslation and an omission', async () => {
    const { ask } = judgeWith({ shifted: { '杭州|Guangzhou': { mispaired: 0.02 } }, gaps: { 昨天: 0.95 } })
    const r = await judgeClassification(ask, 'glide', hangzhou, classifyAlignment(hangzhou), 1)
    expect(validatedIssues(r.classification).map((i) => [i.kind, i.src, i.tgt, i.message])).toEqual([
      ['mistranslation', [3], [3], '“杭州” is mistranslated as “Guangzhou”'],
      ['omission', [1], [], '“昨天” is missing from the translation'],
    ])
    expect(r).toMatchObject({ judged: 3, remaining: 0, kickedBack: 0, truncated: false })
    expect(pendingCount(r.classification)).toBe(0)
    expect(r.classification.judged).toMatchObject({ model: 'fastino/GLiDE', groups: 3 })
  })

  it('suppresses what the judge rejects: a missed link is not an omission, an unsure verdict not a mistranslation', async () => {
    const { ask, asked } = judgeWith({ shifted: { '杭州|Guangzhou': { p: 0.2, mispaired: 0 } }, gaps: { 昨天: 0.3 } })
    const r = await judgeClassification(ask, 'glide', hangzhou, classifyAlignment(hangzhou), 1)
    expect(validatedIssues(r.classification)).toEqual([])
    expect(pendingCount(r.classification)).toBe(0) // answered, so not asked again
    expect(asked.filter((q) => q.startsWith('pair'))).toEqual([])
    expect(asked).toContain('which:昨天|') // the missed link is looked for
  })

  it('kicks a wrong pair back to alignment: no issue, no counterpart, and its words are checked as unlinked', async () => {
    const { ask, asked } = judgeWith({ shifted: { '杭州|Guangzhou': { mispaired: 0.97 } } })
    const r = await judgeClassification(ask, 'glide', hangzhou, classifyAlignment(hangzhou), 1)
    expect(r.kickedBack).toBe(1)
    expect(validatedIssues(r.classification)).toEqual([])
    expect(r.classification.groups.filter(isMispaired).map((g) => g.src)).toEqual([[3]])
    expect(trustedLinks(r.classification, hangzhou.links).map(([i, j]) => [i, j])).toEqual([[0, 0], [2, 1], [4, 4]])
    expect(asked).toEqual(expect.arrayContaining(['pair:杭州|Guangzhou', 'info:杭州|', 'info:|Guangzhou']))
    expect(pendingCount(r.classification)).toBe(0)

    // the aligner hid a real omission behind the wrong pair
    const { ask: ask2 } = judgeWith({ shifted: { '杭州|Guangzhou': { mispaired: 0.97 } }, gaps: { 杭州: 0.9 } })
    const r2 = await judgeClassification(ask2, 'glide', hangzhou, classifyAlignment(hangzhou), 1)
    expect(kinds(r2.classification)).toEqual(['omission'])
  })

  it('judges the deterministic checks too, sharing the question with the word group, and says a confirmed one once', async () => {
    const books = input('我有三本书。', ['我', '有', '三', '本', '书', '。'], 'I have two books.', ['I', 'have', 'two', 'books', '.'], [[0, 0], [1, 1], [2, 2], [4, 3], [5, 4]])
    const c = classifyAlignment(books)
    expect(c.issues.map((i) => i.kind)).toEqual(['number'])
    const yes = judgeWith({ shifted: { '三|two': { mispaired: 0.01 } } })
    const real = await judgeClassification(yes.ask, 'glide', books, c, 1)
    expect(kinds(real.classification)).toEqual(['number'])
    expect(yes.asked.filter((q) => q === 'rel:三|two')).toHaveLength(1)

    const rejected = await judgeClassification(judgeWith({}).ask, 'glide', books, c, 1)
    expect(validatedIssues(rejected.classification)).toEqual([])
    expect(rejected.classification.issues[0]!.verdict).toMatchObject({ real: false, by: 'glide' }) // kept, not shown
  })

  it('tells Chinese left behind from a term quoted on purpose', async () => {
    const lake = input('西湖很美。', ['西湖', '很', '美', '。'], 'The 西湖 is beautiful.', ['The', '西湖', 'is', 'beautiful', '.'], [[0, 1], [2, 3], [3, 4]])
    const c = classifyAlignment(lake)
    expect(kinds((await judgeClassification(judgeWith({ untranslated: 0.95 }).ask, 'glide', lake, c, 1)).classification)).toEqual(['untranslated'])
    expect(kinds((await judgeClassification(judgeWith({ untranslated: 0.2 }).ask, 'glide', lake, c, 1)).classification)).toEqual([])
  })
})

describe('the second pass: counterparts of words left unlinked', () => {
  const pairs = (c: AlignmentClassification, inp: ClassifyInput) => {
    const before = new Set(inp.links.map(([i, j]) => `${i},${j}`))
    return trustedLinks(c, inp.links).filter(([i, j]) => !before.has(`${i},${j}`)).map(([i, j]) => [i, j])
  }
  // 天府之 and “of Abundance” were both left unlinked
  const bashu = input('巴蜀，历来有天府之国的美誉。', ['巴蜀', '，', '历来', '有', '天府', '之', '国', '的', '美誉', '。'],
    'Bashu has long held the reputation of being the Land of Abundance.', ['Bashu', 'has', 'long', 'held', 'the', 'reputation', 'of', 'being', 'the', 'Land', 'of', 'Abundance', '.'],
    [[0, 0], [2, 2], [3, 3], [6, 9], [8, 5], [9, 12]])

  it('links two unlinked spans that translate each other; neither is an omission or addition', async () => {
    const { ask, asked } = judgeWith({ counterparts: { 天府: 'Abundance', Abundance: '天府' }, gaps: { 天府之: 0.7, 'of Abundance': 0.7 } })
    const r = await judgeClassification(ask, 'glide', bashu, classifyAlignment(bashu), 1)
    expect(validatedIssues(r.classification)).toEqual([])
    expect(pairs(r.classification, bashu)).toEqual([[4, 11]])
    expect(r).toMatchObject({ recovered: 1, remaining: 0 })
    expect(asked.filter((q) => q === 'rel:天府|Abundance')).toHaveLength(1) // found from both sides, judged once
    expect(pendingCount(r.classification)).toBe(0)
  })

  it('joins a gap to its linked neighbour, but not when its meaning is missing from the other text', async () => {
    const land = input('天府之国很美。', ['天府', '之', '国', '很', '美', '。'], 'The Land is beautiful.', ['The', 'Land', 'is', 'beautiful', '.'], [[2, 1], [4, 3], [5, 4]])
    const joined = await judgeClassification(judgeWith({ counterparts: { 天府: 'Land' } }).ask, 'glide', land, classifyAlignment(land), 1)
    expect(pairs(joined.classification, land)).toEqual([[0, 1]])
    const missing = await judgeClassification(judgeWith({ counterparts: { 天府: 'Land' }, gaps: { 天府之: 0.9 } }).ask, 'glide', land, classifyAlignment(land), 1)
    expect(pairs(missing.classification, land)).toEqual([])
    expect(kinds(missing.classification)).toEqual(['omission'])
  })

  it('shows a wrong translation as one, in place of an omission and an addition', async () => {
    const wrong: Script = { counterparts: { 天府: 'Abundance', Abundance: '天府' }, shifted: { '天府|Abundance': { mispaired: 0.1 } } }
    const r = await judgeClassification(judgeWith({ ...wrong, gaps: { 天府之: 0.9, 'of Abundance': 0.9 } }).ask, 'glide', bashu, classifyAlignment(bashu), 1)
    expect(validatedIssues(r.classification).map((i) => [i.kind, i.src, i.tgt])).toEqual([['mistranslation', [4], [11]]])
    // both meanings are in the other text (a pronoun for a name): a counterpart, and no new issue
    const said = await judgeClassification(judgeWith(wrong).ask, 'glide', bashu, classifyAlignment(bashu), 1)
    expect(validatedIssues(said.classification)).toEqual([])
    expect(pairs(said.classification, bashu)).toEqual([[4, 11]])
  })

  it('drops a pair the judge calls wrong: the gaps keep their own verdicts', async () => {
    const { ask } = judgeWith({ counterparts: { 天府: 'Abundance' }, shifted: { '天府|Abundance': { mispaired: 0.9 } }, gaps: { 天府之: 0.9 } })
    const r = await judgeClassification(ask, 'glide', bashu, classifyAlignment(bashu), 1)
    expect(kinds(r.classification)).toEqual(['omission'])
    expect(pairs(r.classification, bashu)).toEqual([])
  })

  it('finds the right counterpart for the words of a kicked-back pair', async () => {
    const swapped = input('他去了杭州。', ['他', '去了', '杭州', '。'], 'He left for Hangzhou.', ['He', 'left', 'for', 'Hangzhou', '.'], [[0, 0], [2, 1], [3, 4]])
    const { ask } = judgeWith({ shifted: { '杭州|left': { mispaired: 0.95 } }, counterparts: { 杭州: 'Hangzhou', left: '去了' } })
    const r = await judgeClassification(ask, 'glide', swapped, classifyAlignment(swapped), 1)
    expect(trustedLinks(r.classification, swapped.links).map(([i, j]) => [i, j]).sort()).toEqual([[0, 0], [1, 1], [2, 3], [3, 4]])
    expect(validatedIssues(r.classification)).toEqual([])
  })

  it('offers only the corresponding sentences, and keeps its answers when others are edited', async () => {
    const src = '他累了。巴蜀有天府之国的美誉。', sw = ['他', '累了', '。', '巴蜀', '有', '天府', '之', '国', '的', '美誉', '。']
    const draft = (first: string[]) => {
      const n = first.length + 1, tail = ['Bashu', 'is', 'called', 'the', 'Land', 'of', 'Abundance', '.']
      return input(src, sw, `${first.join(' ')}. Bashu is called the Land of Abundance.`, [...first, '.', ...tail],
        [[0, 0], [1, first.length - 1], [2, n - 1], [3, n], [7, n + 4], [9, n + 2], [10, n + 7]])
    }
    const script: Script = { counterparts: { 天府: 'Abundance' } }
    const before = draft(['He', 'exhausted', 'tired']), asked: string[] = []
    const first = await judgeClassification(async (state, q) => {
      if ('which' in q) asked.push(state + JSON.stringify(q))
      return judgeWith(script).ask(state, q)
    }, 'glide', before, classifyAlignment(before), 1)
    expect(asked.find((q) => q.includes('[[天府]]'))).not.toMatch(/exhausted/)

    const after = draft(['He', 'was', 'very', 'very', 'tired'])
    const carried = reclassify(after, first.classification, before)
    expect(pairs(carried, after)).toEqual([[5, 12]]) // the same link, at the words' new positions
    const again = judgeWith(script)
    const second = await judgeClassification(again.ask, 'glide', after, carried, 1)
    expect(again.asked.filter((q) => q.startsWith('which'))).toEqual([])
    expect(pairs(second.classification, after)).toEqual([[5, 12]])
  })

  it('looks only once every verdict is in, and again for what failed', async () => {
    const good = judgeWith({ counterparts: { 天府: 'Abundance' } })
    const failing = (what: (state: string, q: string) => boolean): AskFn => async (state, q) => {
      if (what(state, Object.keys(q)[0]!)) throw new Error('fastino HTTP 503')
      return good.ask(state, q)
    }
    const early = await judgeClassification(failing((s, q) => q === 'rel' && s.includes('[[巴蜀]]')), 'glide', bashu, classifyAlignment(bashu), 1)
    expect(early.remaining).toBe(1)
    expect(good.asked.filter((q) => q.startsWith('which'))).toEqual([])
    const late = await judgeClassification(failing((s, q) => q === 'which' && s.includes('[[天府]]')), 'glide', bashu, early.classification, 1)
    expect(late).toMatchObject({ remaining: 1, error: 'fastino HTTP 503', truncated: false })
    expect(pendingCount(late.classification)).toBe(1)
    const retry = judgeWith({ counterparts: { 天府: 'Abundance' } })
    const done = await judgeClassification(retry.ask, 'glide', bashu, late.classification, 1)
    expect(retry.asked).toEqual(['which:天府|', 'rel:天府|Abundance'])
    expect(pairs(done.classification, bashu)).toEqual([[4, 11]])
  })
})

describe('verdicts across edits and runs', () => {
  const src = '他去了杭州。她有三本书。', sw = ['他', '去了', '杭州', '。', '她', '有', '三', '本', '书', '。']
  const links: Array<[number, number]> = [[0, 0], [1, 1], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [8, 8], [9, 9]]
  const draft = (city: string, n: string) => input(src, sw, `He went to ${city}. She has ${n} books.`, ['He', 'went', 'to', city, '.', 'She', 'has', n, 'books', '.'], links)

  it('judges only the sentences an edit touched; a fixed error is gone, the other one stays', async () => {
    const before = draft('Guangzhou', 'two')
    const script: Script = { shifted: { '杭州|Guangzhou': { mispaired: 0 }, '三|two': { mispaired: 0 } } }
    const first = await judgeClassification(judgeWith(script).ask, 'glide', before, classifyAlignment(before), 1)
    expect(kinds(first.classification).sort()).toEqual(['mistranslation', 'number'])

    const after = draft('Hangzhou', 'two')
    const carried = reclassify(after, first.classification, before)
    expect(kinds(carried)).toEqual(['number']) // still there without asking again
    const again = judgeWith(script)
    const second = await judgeClassification(again.ask, 'glide', after, carried, 1)
    expect(again.asked.sort()).toEqual(['rel:去了|went', 'rel:杭州|Hangzhou'])
    expect(kinds(second.classification)).toEqual(['number'])
  })

  it('asks again about mistranslations judged before pairs were questioned', async () => {
    const inp = draft('Guangzhou', 'three')
    const c = classifyAlignment(inp)
    const old = { ...c, judged: { model: 'fastino/GLiDE', at: 'then', groups: 4 },
      groups: c.groups.map((g) => (g.type === 'function' ? g : { ...g, by: 'glide' as const, p: 0.95, pShift: 0.02, ...(g.src[0] === 2 ? { type: 'shifted' as const, pShift: 0.95 } : {}) })),
      issues: [{ kind: 'mistranslation' as const, src: [2], tgt: [3], message: 'old' }] }
    const now = reclassify(inp, old)
    expect(validatedIssues(now)).toEqual([])
    expect(pendingCount(now)).toBe(1 + now.groups.filter((g) => g.by === 'rule' && (g.type === 'omission' || g.type === 'addition')).length)
  })

  it('keeps what was answered when a request fails, and asks only for the rest next time', async () => {
    const inp = draft('Guangzhou', 'three')
    const good = judgeWith({})
    const r = await judgeClassification(async (state, q) => {
      if (state.includes('[[Guangzhou]]')) throw new Error('fastino HTTP 503')
      return good.ask(state, q)
    }, 'glide', inp, classifyAlignment(inp), 1)
    expect(r).toMatchObject({ remaining: 1, error: 'fastino HTTP 503', truncated: false })
    const retry = judgeWith({})
    const done = await judgeClassification(retry.ask, 'glide', inp, r.classification, 1)
    expect(retry.asked).toEqual(['rel:杭州|Guangzhou'])
    expect(pendingCount(done.classification)).toBe(0)
  })

  it('stops at the budget, and adds up what a chunk cost today', async () => {
    const inp = draft('Guangzhou', 'three')
    const none = await judgeClassification(judgeWith({}).ask, 'glide', inp, classifyAlignment(inp), 0)
    expect(none).toMatchObject({ judged: 0, truncated: true })
    const at = new Date('2026-12-20T10:00:00Z')
    const once = await judgeClassification(judgeWith({}).ask, 'glide', inp, classifyAlignment(inp), 1, at)
    expect(once.usd).toBeGreaterThan(0)
    expect(once.classification.judged!.spent).toEqual({ day: '2026-12-20', usd: once.usd })
    const edited = draft('Hangzhou', 'three')
    const twice = await judgeClassification(judgeWith({}).ask, 'glide', edited, reclassify(edited, once.classification, inp), 1, at)
    expect(twice.classification.judged!.spent!.usd).toBeCloseTo(once.usd + twice.usd, 10)
    const tomorrow = await judgeClassification(judgeWith({}).ask, 'glide', inp, reclassify(inp, twice.classification, edited), 1, new Date('2026-12-21T10:00:00Z'))
    expect(tomorrow.classification.judged!.spent).toEqual({ day: '2026-12-21', usd: tomorrow.usd })
  })
})

describe('the grouped first look at linked pairs', () => {
  // 去了–went, 杭州–Guangzhou, 朋友–friends, 书–books, 买–bought: enough pairs for one request about all of them
  const trip = (city: string, extra = '') => input('他去了杭州，见了朋友，买了书。', ['他', '去了', '杭州', '，', '见了', '朋友', '，', '买了', '书', '。'],
    `He went to ${city}, met friends and bought books${extra}.`, ['He', 'went', 'to', city, ',', 'met', 'friends', 'and', 'bought', 'books', '.'],
    [[0, 0], [1, 1], [2, 3], [4, 5], [5, 6], [7, 8], [8, 9], [9, 10]])
  /** Wraps a scripted judge: answers the grouped request from p(mistranslated) per pair, and records it. */
  function withFirstLook(script: Script, p: Record<string, number | null> = {}) {
    const one = judgeWith(script), grouped: string[][] = []
    const ask: AskFn = async (state, questions) => {
      if (!('r0' in questions)) return one.ask(state, questions)
      const pairs = Object.values(questions as Record<string, { instructions: string }>).map((q) => /^Pair \d+: "(.*)" -> "(.*)"\. How/.exec(q.instructions)!.slice(1).join('|'))
      grouped.push(pairs)
      return { tokens: 800, answers: Object.fromEntries(pairs.flatMap((pair, k) => {
        const bad = pair in p ? p[pair] : 0.001
        return bad == null ? [] : [[`r${k}`, { equivalent: 0.9 - bad, partial: 0.1, paraphrase: 0, mistranslated: bad, function: 0 }]]
      })) }
    }
    return { ask, asked: one.asked, grouped }
  }

  it('asks about all pairs in one request, and the full question only about the doubtful one', async () => {
    const inp = trip('Guangzhou')
    const j = withFirstLook({ shifted: { '杭州|Guangzhou': { mispaired: 0.02 } } }, { '杭州|Guangzhou': 0.4 })
    const r = await judgeClassification(j.ask, 'glide', inp, classifyAlignment(inp), 1)
    expect(j.grouped).toEqual([['去了|went', '杭州|Guangzhou', '见了|met', '朋友|friends', '买了|bought', '书|books']])
    expect(j.asked).toEqual(['rel:杭州|Guangzhou', 'pair:杭州|Guangzhou'])
    expect(kinds(r.classification)).toEqual(['mistranslation'])
    expect(r).toMatchObject({ judged: 6, remaining: 0, truncated: false })
    expect(pendingCount(r.classification)).toBe(0)
    expect(r.classification.groups.find((g) => g.src[0] === 1)).toMatchObject({ type: 'equivalent', by: 'glide', pShift: 0.001 })
    expect(r.usd).toBeCloseTo((800 + 500 + 500) * 0.04 / 1e6, 12)
  })

  it('never raises an issue from the first look alone', async () => {
    const inp = trip('Guangzhou')
    const j = withFirstLook({}, { '杭州|Guangzhou': 0.99 })
    const r = await judgeClassification(j.ask, 'glide', inp, classifyAlignment(inp), 1)
    expect(j.asked).toEqual(['rel:杭州|Guangzhou'])
    expect(validatedIssues(r.classification)).toEqual([])
  })

  it('asks the full question about a pair the first look did not answer', async () => {
    const inp = trip('Hangzhou')
    const j = withFirstLook({}, { '书|books': null })
    const r = await judgeClassification(j.ask, 'glide', inp, classifyAlignment(inp), 1)
    expect(j.asked).toEqual(['rel:书|books'])
    expect(pendingCount(r.classification)).toBe(0)
  })

  it('leaves the pairs pending when the grouped request fails, and does not ask them one by one', async () => {
    const inp = trip('Hangzhou')
    const j = withFirstLook({})
    const r = await judgeClassification(async (state, q) => {
      if ('r0' in q) throw new Error('fastino HTTP 503')
      return j.ask(state, q)
    }, 'glide', inp, classifyAlignment(inp), 1)
    expect(j.asked).toEqual([])
    expect(r).toMatchObject({ judged: 0, remaining: 6, error: 'fastino HTTP 503', truncated: false })
    const again = withFirstLook({})
    expect(pendingCount((await judgeClassification(again.ask, 'glide', inp, r.classification, 1)).classification)).toBe(0)
    expect(again.grouped).toHaveLength(1)
  })

  it('sends nothing without the budget for it', async () => {
    const inp = trip('Hangzhou')
    const j = withFirstLook({})
    const r = await judgeClassification(j.ask, 'glide', inp, classifyAlignment(inp), 0.0001)
    expect(j.grouped).toEqual([])
    expect(r).toMatchObject({ remaining: 6, truncated: true })
  })

  it('asks directly after a small edit, for a number check, and for a judge it was not measured on', async () => {
    const before = trip('Guangzhou'), after = trip('Hangzhou')
    const first = await judgeClassification(withFirstLook({}).ask, 'glide', before, classifyAlignment(before), 1)
    const only = (c: AlignmentClassification) => ({ ...c, groups: c.groups.map((g, k) => (k < 3 ? classifyAlignment(after).groups[k]! : g)) })
    const small = withFirstLook({})
    await judgeClassification(small.ask, 'glide', after, only(first.classification), 1)
    expect(small.grouped).toEqual([])
    expect(small.asked.length).toBeGreaterThan(0)

    const clef = withFirstLook({})
    await judgeClassification(clef.ask, 'clef', before, classifyAlignment(before), 1)
    expect(clef.grouped).toEqual([])
    expect(clef.asked.filter((q) => q.startsWith('rel'))).toHaveLength(6)

    const shop = input('我买了三本书和笔，送给朋友。', ['我', '买了', '三', '本', '书', '和', '笔', '，', '送给', '朋友', '。'], 'I bought two books and pens and gave them to friends.',
      ['I', 'bought', 'two', 'books', 'and', 'pens', 'and', 'gave', 'them', 'to', 'friends', '.'], [[0, 0], [1, 1], [2, 2], [4, 3], [5, 4], [6, 5], [8, 7], [9, 10], [10, 11]])
    const number = withFirstLook({ shifted: { '三|two': { mispaired: 0 } } })
    const r = await judgeClassification(number.ask, 'glide', shop, classifyAlignment(shop), 1)
    expect(number.grouped.flat()).not.toContain('三|two')
    expect(kinds(r.classification)).toEqual(['number'])
  })
})

describe('running the judge', () => {
  it('estimates cost and stops issuing work once over budget', async () => {
    expect(estimateUsd(1000, 'clef')).toBeCloseTo(0.1488, 4)
    expect(estimateUsd(1000, 'glide')).toBeCloseTo(0.0232, 4)
    let spent = 0
    const out = await mapLimitUntil([1, 2, 3, 4, 5, 6], 2, () => spent >= 3, async (x) => { spent++; return x })
    expect(out.length).toBeLessThan(6)
  })

  it('runs GLiDE only when the Fastino key is set', () => {
    const AI = {} as Ai
    expect(judgeFor({ AI })).toBe('clef')
    expect(judgeFor({ AI, FASTINO_API_KEY: '' })).toBe('clef')
    expect(judgeFor({ AI, FASTINO_API_KEY: 'k' })).toBe('glide')
  })
})

describe('askFastino', () => {
  const answers = { rel: { type: 'choice', probabilities: { equivalent: 0.9 } }, back: { type: 'noul', noul: 0.8 } }
  const ok = () => new Response(JSON.stringify({ answers, usage: { input_tokens: 512 } }), { status: 200 })

  it('sends a SystemOne request with the key, store: false', async () => {
    const calls: Array<[string, RequestInit]> = []
    const res = await askFastino('secret', 'STATE', { rel: { type: 'choice' } }, async (url, init) => {
      calls.push([String(url), init!]); return ok()
    })
    expect(res).toEqual({ answers, usage: { input_tokens: 512 } })
    expect(calls).toHaveLength(1)
    const [url, init] = calls[0]!
    expect(url).toBe(FASTINO_URL)
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('secret')
    expect(JSON.parse(init.body as string)).toEqual({ model: 'fastino/GLiDE', state: 'STATE', questions: { rel: { type: 'choice' } }, store: false })
  })

  it('retries rate limits and 5xx (honouring Retry-After), not client errors', async () => {
    let n = 0
    const res = await askFastino('k', 's', {}, async () => (++n < 3
      ? new Response('busy', { status: n === 1 ? 429 : 503, headers: { 'retry-after': '0.001' } })
      : ok()))
    expect(n).toBe(3)
    expect(res.usage?.input_tokens).toBe(512)
    let m = 0
    await expect(askFastino('bad', 's', {}, async () => { m++; return new Response('no key', { status: 401 }) }))
      .rejects.toThrow('fastino HTTP 401: no key')
    expect(m).toBe(1)
  })
})
