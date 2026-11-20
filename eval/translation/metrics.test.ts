import { describe, expect, it } from 'vitest'
import { addStats, bootstrap, chrfScore, chrfStats, chrfWords, EMPTY_STATS, pairedBootstrap, pooledChrf } from './metrics'

// Expected values from sacrebleu 2.6.0: CHRF(word_order=2).sentence_score / corpus_score.
const PAIRS: Array<[string, string, number]> = [
  ['The cat sat on the mat.', 'The cat is sitting on the mat.', 54.2552],
  ['State-owned enterprises entered the old revolutionary base area of southern Jiangxi.', 'State-owned enterprises and advantageous private enterprises entered the revolutionary base area of south Jiangxi.', 65.0882],
  ['Hello world', 'hello world!', 62.5089],
  ['', 'Something here.', 0],
]

describe('chrF++', () => {
  it('matches sacrebleu sentence scores', () => {
    for (const [hyp, ref, expected] of PAIRS) expect(chrfScore(chrfStats(hyp, ref))).toBeCloseTo(expected, 3)
  })

  it('matches sacrebleu corpus score when statistics are pooled', () => {
    const pooled = PAIRS.map(([h, r]) => chrfStats(h, r)).reduce(addStats, EMPTY_STATS)
    expect(chrfScore(pooled)).toBeCloseTo(58.5194, 3)
  })

  it('splits punctuation like sacrebleu', () => {
    expect(chrfWords('Hello, (world) !')).toEqual(['Hello', ',', '(world', ')', '!'])
  })

  it('ignores whitespace in character n-grams', () => {
    const spaced = chrfStats('ab cd', 'abcd')
    const joined = chrfStats('abcd', 'abcd')
    expect(spaced.match.slice(0, 6)).toEqual(joined.match.slice(0, 6))
    expect(spaced.hyp.slice(0, 6)).toEqual(joined.hyp.slice(0, 6))
  })
})

describe('bootstrap', () => {
  const xs = PAIRS.map(([h, r]) => chrfStats(h, r))
  it('brackets the point estimate', () => {
    const ci = bootstrap(xs.length, (idx) => pooledChrf(xs, idx), 300)
    const point = pooledChrf(xs, xs.map((_, i) => i))
    expect(ci.lo).toBeLessThanOrEqual(point)
    expect(ci.hi).toBeGreaterThanOrEqual(point)
  })
  it('paired delta of a cell against itself is zero', () => {
    const d = pairedBootstrap(xs.length, (idx) => pooledChrf(xs, idx), (idx) => pooledChrf(xs, idx), 200)
    expect(d.delta).toBe(0)
    expect(d.pBetter).toBe(0)
  })
})
