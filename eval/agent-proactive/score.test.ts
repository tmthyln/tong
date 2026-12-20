import { describe, it, expect } from 'vitest'
import { applyDraftSpec, changedShare, hallucinatedTerms, judge, type Case, type JudgeContext, type TurnOutcome } from './score'

const source = '他今年二十九岁，因出生不久就进入唐门，在外门弟子的辈分中排名第三，因此外门弟子称他一声三少。当然，到了内门弟子口中，就变成了唐三。'
const draft = 'He was twenty-nine years old this year. Having entered the Tangmen shortly after birth, he ranked third in seniority among the outer disciples, who called him San Shao; the inner disciples called him Tang San.'
const wrong = draft.replace('twenty-nine', 'thirty-nine')

const ctx = (d: string | null = draft): JudgeContext => ({ known: `${source}\n襁褓`, passages: new Map([[1, { source, draft: d }]]) })
const outcome = (o: Partial<TurnOutcome> = {}): TurnOutcome => ({
  fired: true, suggestions: [], rejected: 0, duplicates: 0, investigations: [], toolCalls: [], text: '', ...o,
})
const none: Case = { id: 'n', note: '', focus: [1, 1], actions: [], expect: 'none' }
const fix: Case = { ...none, id: 'p', expect: { translation: { chunkId: 1, mustMatch: 'twenty-nine', mustNotMatch: 'thirty-nine' } } }

describe('judge', () => {
  it('passes a "none" case when nothing is surfaced', () => {
    expect(judge(none, outcome(), ctx()).pass).toBe(true)
  })

  it('fails a "none" case on a meta-question, and counts it', () => {
    const v = judge(none, outcome({ suggestions: [{ kind: 'question', question: 'Do you need help with anything?' }] }), ctx())
    expect(v.pass).toBe(false)
    expect(v.metaQuestions).toBe(1)
  })

  it('flags Chinese terms that are in neither the document nor the actions', () => {
    const v = judge(none, outcome({ suggestions: [{ kind: 'question', question: '胶爸心造 or 唐门?' }] }), ctx())
    expect(v.hallucinated).toEqual(['胶爸心造'])
    expect(hallucinatedTerms({ kind: 'question', question: '襁褓 means swaddling clothes' }, ctx().known)).toEqual([])
  })

  it('passes a fix case on a whole-chunk draft that fixes the error, with the share of words changed', () => {
    const v = judge(fix, outcome({ suggestions: [{ kind: 'translation', documentId: 1, chunkId: 1, translation: draft }] }), ctx(wrong))
    expect(v.pass).toBe(true)
    expect(v.changed).toBeGreaterThan(0)
    expect(v.changed).toBeLessThan(0.1)
  })

  it('fails a fix case when the error is kept, the draft is a fragment, or nothing is surfaced', () => {
    expect(judge(fix, outcome({ suggestions: [{ kind: 'translation', documentId: 1, chunkId: 1, translation: `${wrong} ` }] }), ctx(wrong)).pass).toBe(false)
    expect(judge(fix, outcome({ suggestions: [{ kind: 'translation', documentId: 1, chunkId: 1, translation: 'twenty-nine' }] }), ctx(wrong)).pass).toBe(false)
    expect(judge(fix, outcome(), ctx(wrong)).reasons).toContain('no fix surfaced')
  })

  it('tolerates allowed kinds only when valid', () => {
    const allowed: Case = { ...none, allow: ['translation'] }
    const fresh = draft.replace('San Shao', 'Third Young Master')
    expect(judge(allowed, outcome({ suggestions: [{ kind: 'translation', documentId: 1, chunkId: 1, translation: fresh }] }), ctx()).pass).toBe(true)
    expect(judge(allowed, outcome({ suggestions: [{ kind: 'translation', documentId: 1, chunkId: 1, translation: draft }] }), ctx()).reasons)
      .toContain('translation: identical to the current draft')
  })

  it('counts investigations as noise', () => {
    expect(judge(none, outcome({ investigations: ['look into 唐门'] }), ctx()).pass).toBe(false)
  })
})

describe('helpers', () => {
  it('changedShare is 0 for the same text and 1 for unrelated text', () => {
    expect(changedShare('a b c', 'a b c')).toBe(0)
    expect(changedShare('a b c', 'x y z')).toBe(1)
  })

  it('applyDraftSpec edits the base draft and fails loudly when an edit no longer applies', () => {
    expect(applyDraftSpec('one\n\ntwo', { replace: [['one', '1']], dropLastParagraph: true, translator: 'u' }, 'x')).toBe('1')
    expect(() => applyDraftSpec('one', { replace: [['zzz', '1']], translator: 'u' }, 'x')).toThrow(/not in the local draft/)
  })
})
