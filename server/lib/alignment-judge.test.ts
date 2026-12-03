import { describe, expect, it } from 'vitest'
import { applyVerdicts, estimateUsd, judgeTargets, mapLimitUntil } from './alignment-judge'
import type { AlignmentClassification, Span } from '../../shared/alignment/types'

const src = '他去了杭州。', tgt = 'He went to Guangzhou.'
const srcWords: Span[] = [[0, 1], [1, 2], [2, 3], [3, 5], [5, 6]]
const tgtWords: Span[] = [[0, 2], [3, 7], [8, 10], [11, 20], [20, 21]]
const c: AlignmentClassification = {
  version: 1,
  groups: [
    { src: [0], tgt: [0], type: 'function', by: 'rule' },
    { src: [1], tgt: [1], type: 'equivalent', by: 'rule' },
    { src: [3], tgt: [3], type: 'equivalent', by: 'rule' },
    { src: [2], tgt: [], type: 'function', by: 'rule' },
  ],
  issues: [],
}

describe('alignment judge', () => {
  it('judges aligned content groups only, once', () => {
    expect(judgeTargets(c)).toEqual([1, 2])
    const judged = applyVerdicts(c, [{ k: 2, type: 'shifted', p: 0.8, pShift: 0.8 }], src, tgt, srcWords, tgtWords, 'now')
    expect(judgeTargets(judged)).toEqual([1])
  })

  it('merges verdicts: judged types, mistranslation issues, a judged stamp', () => {
    const out = applyVerdicts(c, [{ k: 1, type: 'equivalent', p: 0.97, pShift: 0.01 }, { k: 2, type: 'shifted', p: 0.8123, pShift: 0.8123 }],
      src, tgt, srcWords, tgtWords, '2026-12-02T00:00:00Z')
    expect(out.groups[2]).toEqual({ src: [3], tgt: [3], type: 'shifted', by: 'clef', p: 0.812, pShift: 0.812 })
    expect(out.issues).toEqual([{ kind: 'mistranslation', src: [3], tgt: [3], message: '“杭州” may be mistranslated as “Guangzhou” (judge 81%)' }])
    expect(out.judged).toEqual({ model: '@cf/cloudflare/clef', at: '2026-12-02T00:00:00Z', groups: 2 })
    // re-judging replaces, not duplicates, the group's mistranslation issue
    const again = applyVerdicts(out, [{ k: 2, type: 'equivalent', p: 0.9, pShift: 0.05 }], src, tgt, srcWords, tgtWords, 'later')
    expect(again.issues).toEqual([])
  })

  it('raises a mistranslation issue only at p(shifted) >= 0.6', () => {
    const low = applyVerdicts(c, [{ k: 2, type: 'shifted', p: 0.45, pShift: 0.45 }], src, tgt, srcWords, tgtWords, 'now')
    expect(low.groups[2]!.type).toBe('shifted')
    expect(low.issues).toEqual([])
  })

  it('does not repeat a deterministic issue as a mistranslation', () => {
    const withNumber: AlignmentClassification = { ...c, issues: [{ kind: 'entity', src: [3], tgt: [3], message: '杭州 is rendered as “Guangzhou”' }] }
    const out = applyVerdicts(withNumber, [{ k: 2, type: 'shifted', p: 0.9, pShift: 0.9 }], src, tgt, srcWords, tgtWords, 'now')
    expect(out.groups[2]!.type).toBe('shifted')
    expect(out.issues.map((i) => i.kind)).toEqual(['entity'])
  })

  it('estimates cost and stops issuing work once over budget', async () => {
    expect(estimateUsd(1000)).toBeCloseTo(0.1488, 4)
    let spent = 0
    const out = await mapLimitUntil([1, 2, 3, 4, 5, 6], 2, () => spent >= 3, async (x) => { spent++; return x })
    expect(out.length).toBeLessThan(6)
  })
})
