import { describe, it, expect } from 'vitest'
import {
  makeSuggestion,
  addSuggestion,
  setSuggestionStatus,
  findPendingDuplicate,
  pruneResolved,
  supersedeTranslations,
  translationSuggestionProblem,
  findSuggestion,
  pendingSuggestions,
  DEFAULT_SURFACE,
} from './suggestions'

describe('makeSuggestion', () => {
  it('derives kind, surface, and anchors from a translation payload', () => {
    const s = makeSuggestion({
      id: 'a',
      createdAt: 't',
      payload: { kind: 'translation', documentId: 1, chunkId: 4, translation: 'hello' },
    })
    expect(s).toMatchObject({
      id: 'a',
      kind: 'translation',
      surface: 'inline',
      status: 'pending',
      documentId: 1,
      chunkId: 4,
      entityId: null,
      originBranchId: null,
    })
  })

  it('routes questions to the panel and entity-delete to the entityId anchor', () => {
    const q = makeSuggestion({ id: 'q', createdAt: 't', payload: { kind: 'question', question: 'Which sense?' } })
    expect(q.surface).toBe(DEFAULT_SURFACE.question)
    expect(q.surface).toBe('panel')

    const d = makeSuggestion({
      id: 'd',
      createdAt: 't',
      payload: { kind: 'entity-delete', documentId: 1, entityId: 99, label: 'X' },
    })
    expect(d).toMatchObject({ kind: 'entity-delete', surface: 'inline', entityId: 99, chunkId: null })
  })

  it('honors an explicit surface override and originBranchId', () => {
    const s = makeSuggestion({
      id: 'a',
      createdAt: 't',
      payload: { kind: 'translation', documentId: 1, chunkId: 4, translation: 'x' },
      surface: 'panel',
      originBranchId: 'branch-1',
    })
    expect(s.surface).toBe('panel')
    expect(s.originBranchId).toBe('branch-1')
  })
})

describe('suggestion reducers', () => {
  const base = makeSuggestion({ id: 'a', createdAt: 't', payload: { kind: 'question', question: 'q' } })

  it('adds, finds, sets status, and filters pending', () => {
    let list = addSuggestion([], base)
    list = addSuggestion(list, makeSuggestion({ id: 'b', createdAt: 't', payload: { kind: 'question', question: 'q2' } }))
    expect(findSuggestion(list, 'a')).toBe(base)
    expect(findSuggestion(list, 'zzz')).toBeNull()

    list = setSuggestionStatus(list, 'a', 'accepted')
    expect(findSuggestion(list, 'a')!.status).toBe('accepted')
    expect(pendingSuggestions(list).map((s) => s.id)).toEqual(['b'])
  })

  it('setSuggestionStatus does not mutate the input list', () => {
    const list = addSuggestion([], base)
    const next = setSuggestionStatus(list, 'a', 'dismissed')
    expect(list[0].status).toBe('pending')
    expect(next[0].status).toBe('dismissed')
  })
})

describe('findPendingDuplicate', () => {
  const q = (question: string, status: 'pending' | 'dismissed' = 'pending') =>
    ({ ...makeSuggestion({ id: question, createdAt: 't', payload: { kind: 'question', question } }), status })

  it('matches a pending question with the same wording, ignoring case and punctuation', () => {
    const list = [q('Should I help now?')]
    expect(findPendingDuplicate(list, { kind: 'question', question: 'should I help now' })?.id).toBe('Should I help now?')
    expect(findPendingDuplicate(list, { kind: 'question', question: 'Which sense of 打?' })).toBeNull()
  })

  it('ignores resolved suggestions', () => {
    expect(findPendingDuplicate([q('Should I help now?', 'dismissed')], { kind: 'question', question: 'Should I help now?' })).toBeNull()
  })
})

describe('pruneResolved', () => {
  it('keeps every pending suggestion and the newest resolved ones', () => {
    const mk = (id: string, status: 'pending' | 'accepted') =>
      ({ ...makeSuggestion({ id, createdAt: 't', payload: { kind: 'question', question: id } }), status })
    const list = [mk('a', 'accepted'), mk('b', 'pending'), mk('c', 'accepted'), mk('d', 'accepted')]
    expect(pruneResolved(list, 2).map((s) => s.id)).toEqual(['b', 'c', 'd'])
    expect(pruneResolved(list, 5)).toBe(list)
  })
})

describe('translationSuggestionProblem', () => {
  const source = '巴蜀，历来有天府之国的美誉，其中，最有名的门派莫过于唐门。唐门所在是一个神秘的地方。'
  const draft = 'Bashu has long been known as the Land of Abundance, and its most famous sect is the Tang Sect. The Tang Sect lies in a mysterious place.'

  it('rejects a phrase proposed as the whole chunk, telling the model the source and current draft', () => {
    const problem = translationSuggestionProblem('stone falling to the ground', { source, draft })
    expect(problem).toContain('WHOLE chunk')
    expect(problem).toContain(source)
    expect(problem).toContain(draft)
  })

  it('accepts a complete retranslation, and short chunks such as headings', () => {
    expect(translationSuggestionProblem(draft.replace('Tang Sect', 'Tangmen'), { source, draft })).toBeNull()
    expect(translationSuggestionProblem('Prologue', { source: '引子', draft: 'Introduction' })).toBeNull()
  })

  it('judges against the source when there is no draft yet', () => {
    expect(translationSuggestionProblem('the Tang Sect', { source, draft: null })).not.toBeNull()
    expect(translationSuggestionProblem(draft, { source, draft: null })).toBeNull()
  })

  it('rejects a chunk that is not in the document', () => {
    expect(translationSuggestionProblem(draft, null)).toContain('No such chunk')
  })
})

describe('supersedeTranslations', () => {
  it('dismisses pending translation suggestions for the chunk only', () => {
    const t = (id: string, chunkId: number) =>
      makeSuggestion({ id, createdAt: 't', payload: { kind: 'translation', documentId: 1, chunkId, translation: id } })
    const out = supersedeTranslations([t('a', 4), t('b', 5)], 4)
    expect(out.map((s) => [s.id, s.status])).toEqual([['a', 'dismissed'], ['b', 'pending']])
  })
})
