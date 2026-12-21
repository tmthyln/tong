import { describe, it, expect } from 'vitest'
import { shouldConsider, summarizeRecentActions, buildProactivePrompt, loadPassage, passagesFor, describePending } from './proactivity'
import { migratedDb, insertDocument, sqliteD1 } from '../test/sqlite-d1'
import { INITIAL_FOCUS, type ActionEvent } from './actions'

describe('shouldConsider', () => {
  it('ignores passive viewing alone', () => {
    const actions: ActionEvent[] = [
      { type: 'document_opened', documentId: 1, at: 't' },
      { type: 'chunk_seen', documentId: 1, chunkId: 2, at: 't' },
    ]
    expect(shouldConsider(actions)).toBe(false)
  })

  it('triggers on intent-bearing actions', () => {
    expect(shouldConsider([{ type: 'lookup', term: '鱼', documentId: 1, chunkId: 2, at: 't' }])).toBe(true)
    expect(
      shouldConsider([{ type: 'translation_saved', documentId: 1, chunkId: 2, draftNumber: 1, at: 't' }]),
    ).toBe(true)
  })

  it('is false for an empty batch', () => {
    expect(shouldConsider([])).toBe(false)
  })
})

describe('summarizeRecentActions', () => {
  it('renders a bullet summary', () => {
    const summary = summarizeRecentActions([
      { type: 'lookup', term: '鱼', documentId: 1, chunkId: 2, at: 't' },
      { type: 'term_failed', term: '难', at: 't' },
    ])
    expect(summary).toBe('- looked up "鱼"\n- marked "难" as not known')
  })
})

describe('buildProactivePrompt', () => {
  it('includes focus and the action summary', () => {
    const prompt = buildProactivePrompt({ documentId: 7, chunkId: 3, updatedAt: 't' }, '- looked up "鱼"')
    expect(prompt).toContain('document 7, chunk 3')
    expect(prompt).toContain('- looked up "鱼"')
    expect(prompt).toContain('investigate(goal)')
  })

  it('handles no focus', () => {
    expect(buildProactivePrompt(INITIAL_FOCUS, '(no recent actions)')).toContain('no document focused')
  })
})

describe('buildProactivePrompt: what is already waiting', () => {
  it('lists pending suggestions so the model does not repeat them, and forbids asking whether to help', () => {
    const prompt = buildProactivePrompt(INITIAL_FOCUS, '- looked up "鱼"', ['question: Which sense of 打?'])
    expect(prompt).toContain('do not repeat or rephrase')
    expect(prompt).toContain('- question: Which sense of 打?')
    expect(prompt).toContain('Never ask whether the user wants or needs help')
  })

  it('treats an answered question as intent, a dismissed one not', () => {
    expect(shouldConsider([{ type: 'question_answered', question: 'q', answer: 'yes', at: 't' }])).toBe(true)
    expect(shouldConsider([{ type: 'question_answered', question: 'q', answer: null, at: 't' }])).toBe(false)
  })
})

describe('passages', () => {
  it('loads a chunk\'s source with its latest draft and translator, null for another document', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [a, b] } = insertDocument(db, ['他今年二十九岁。', '唐三笑了。'])
    const ins = db.prepare(`INSERT INTO translation_chunk (text_chunk_id, draft_number, content, translator, date_created) VALUES (?, ?, ?, ?, '2026-12-20')`)
    ins.run(a, 1, 'He is 29.', 'ai:gemma4')
    ins.run(a, 2, 'He was twenty-nine.', 'user:1')
    // A draft in another stream (e.g. a human-only practice stream) is not the agent's.
    const { id: stream } = db.prepare(`INSERT INTO translation_stream (document_id, name, owner, kind, date_created) VALUES (?, 'practice', 'user:1', 'human', '2026-12-20') RETURNING id`).get(documentId) as { id: number }
    db.prepare(`INSERT INTO translation_chunk (text_chunk_id, draft_number, content, translator, date_created, stream_id) VALUES (?, 3, 'Practice draft.', 'user:1', '2026-12-20', ?)`).run(a, stream)
    const d1 = sqliteD1(db)
    expect(await loadPassage(d1, documentId, a!)).toEqual({ documentId, chunkId: a, source: '他今年二十九岁。', draft: 'He was twenty-nine.', translator: 'user:1' })
    expect(await loadPassage(d1, documentId, b!)).toMatchObject({ draft: null, translator: null })
    expect(await loadPassage(d1, documentId + 1, a!)).toBeNull()
  })

  it('picks the chunks the actions name, newest first, then the focused chunk; passive viewing does not count', () => {
    const actions: ActionEvent[] = [
      { type: 'lookup', term: '鱼', documentId: 1, chunkId: 10, at: 't' },
      { type: 'chunk_seen', documentId: 1, chunkId: 30, at: 't' },
      { type: 'translation_saved', documentId: 1, chunkId: 11, draftNumber: 2, at: 't' },
      { type: 'lookup', term: '鸟', documentId: 1, chunkId: 10, at: 't' },
    ]
    expect(passagesFor(actions, { documentId: 1, chunkId: 12, updatedAt: 't' }, 3)).toEqual([
      { documentId: 1, chunkId: 10 }, { documentId: 1, chunkId: 11 }, { documentId: 1, chunkId: 12 },
    ])
    expect(passagesFor([{ type: 'term_failed', term: '难', at: 't' }], { documentId: 1, chunkId: 12, updatedAt: 't' })).toEqual([{ documentId: 1, chunkId: 12 }])
    expect(passagesFor([], INITIAL_FOCUS)).toEqual([])
  })

  it('shows each passage\'s source and draft, saying who wrote the draft', () => {
    const prompt = buildProactivePrompt({ documentId: 1, chunkId: 10, updatedAt: 't' }, '- saved a translation for chunk 10 (draft 2)', [], [
      { documentId: 1, chunkId: 10, source: '他今年二十九岁。', draft: 'He was thirty-nine.', translator: 'user:1' },
      { documentId: 1, chunkId: 11, source: '唐三笑了。', draft: null, translator: null },
    ])
    expect(prompt).toContain('[document 1, chunk 10]\nSource:\n他今年二十九岁。')
    expect(prompt).toContain('Current draft (written by the user):\nHe was thirty-nine.')
    expect(prompt).toContain('Current draft: (none yet)')
    expect(prompt).toContain('copy the current draft and change only what is wrong')
  })

  it('describes pending suggestions in a line', () => {
    expect(describePending({ payload: { kind: 'translation', documentId: 1, chunkId: 10, translation: 'x' } })).toBe('new translation for chunk 10')
    expect(describePending({ payload: { kind: 'question', question: 'Which 打?' } })).toBe('question: Which 打?')
  })
})
