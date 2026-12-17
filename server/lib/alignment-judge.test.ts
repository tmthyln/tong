import { describe, expect, it } from 'vitest'
import { FASTINO_URL, applyVerdicts, askFastino, estimateUsd, judgeFor, judgeTargets, mapLimitUntil } from './alignment-judge'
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
    const judged = applyVerdicts(c, [{ k: 2, type: 'shifted', p: 0.8, pShift: 0.8 }], src, tgt, srcWords, tgtWords, 'now', 'clef')
    expect(judgeTargets(judged)).toEqual([1])
  })

  it('merges verdicts: judged types, mistranslation issues, a judged stamp', () => {
    const out = applyVerdicts(c, [{ k: 1, type: 'equivalent', p: 0.97, pShift: 0.01 }, { k: 2, type: 'shifted', p: 0.8123, pShift: 0.8123 }],
      src, tgt, srcWords, tgtWords, '2026-12-02T00:00:00Z', 'clef')
    expect(out.groups[2]).toEqual({ src: [3], tgt: [3], type: 'shifted', by: 'clef', p: 0.812, pShift: 0.812 })
    expect(out.issues).toEqual([{ kind: 'mistranslation', src: [3], tgt: [3], message: '“杭州” may be mistranslated as “Guangzhou” (judge 81%)' }])
    expect(out.judged).toEqual({ model: '@cf/cloudflare/clef', at: '2026-12-02T00:00:00Z', groups: 2 })
    // re-judging replaces, not duplicates, the group's mistranslation issue
    const again = applyVerdicts(out, [{ k: 2, type: 'equivalent', p: 0.9, pShift: 0.05 }], src, tgt, srcWords, tgtWords, 'later', 'clef')
    expect(again.issues).toEqual([])
  })

  it('raises a mistranslation issue only at p(shifted) >= 0.6', () => {
    const low = applyVerdicts(c, [{ k: 2, type: 'shifted', p: 0.45, pShift: 0.45 }], src, tgt, srcWords, tgtWords, 'now', 'clef')
    expect(low.groups[2]!.type).toBe('shifted')
    expect(low.issues).toEqual([])
  })

  it('does not repeat a deterministic issue as a mistranslation', () => {
    const withNumber: AlignmentClassification = { ...c, issues: [{ kind: 'entity', src: [3], tgt: [3], message: '杭州 is rendered as “Guangzhou”' }] }
    const out = applyVerdicts(withNumber, [{ k: 2, type: 'shifted', p: 0.9, pShift: 0.9 }], src, tgt, srcWords, tgtWords, 'now', 'clef')
    expect(out.groups[2]!.type).toBe('shifted')
    expect(out.issues.map((i) => i.kind)).toEqual(['entity'])
  })

  it('estimates cost and stops issuing work once over budget', async () => {
    expect(estimateUsd(1000, 'clef')).toBeCloseTo(0.1488, 4)
    expect(estimateUsd(1000, 'glide')).toBeCloseTo(0.0232, 4)
    let spent = 0
    const out = await mapLimitUntil([1, 2, 3, 4, 5, 6], 2, () => spent >= 3, async (x) => { spent++; return x })
    expect(out.length).toBeLessThan(6)
  })

  it('stamps groups with the judge that decided them', () => {
    const out = applyVerdicts(c, [{ k: 2, type: 'shifted', p: 0.9, pShift: 0.9 }], src, tgt, srcWords, tgtWords, 'now', 'glide')
    expect(out.groups[2]!.by).toBe('glide')
    expect(out.judged).toEqual({ model: 'fastino/GLiDE', at: 'now', groups: 1 })
    expect(judgeTargets(out)).toEqual([1])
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
