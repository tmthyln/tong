import { describe, expect, it } from 'vitest'
import { FASTINO_URL, askFastino, estimateUsd, judgeClassification, judgeFor, mapLimitUntil, type AskFn } from './alignment-judge'
import { classifyAlignment, reclassify } from '../../shared/alignment/classify'
import { isMispaired, pendingCount, trustedLinks, validatedIssues } from '../../shared/alignment/judgement'
import type { ClefAnswers } from '../../shared/alignment/clef'
import type { ClassifyInput, Link, Span } from '../../shared/alignment/types'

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
