/**
 * Draft-change notifications from `useTranslation` (what background alignment listens to): a draft the user saved, or
 * one written by accepting an agent suggestion — which the open document also shows, unless the user has unsaved edits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import type { AppliedDraft } from '@/types/agent'
import type { Document } from '../types/document'
import { mountComposable } from '../test/mountComposable'

const agent = vi.hoisted(() => ({ listeners: new Set<(d: AppliedDraft) => void>(), recordAction: vi.fn() }))
vi.mock('./useTranslationAgent', () => ({
  useTranslationAgent: () => ({
    recordAction: agent.recordAction,
    onDraftApplied: (fn: (d: AppliedDraft) => void) => {
      agent.listeners.add(fn)
      return () => agent.listeners.delete(fn)
    },
  }),
}))

const { useTranslation } = await import('./useTranslation')

function makeDoc(): Document {
  return {
    id: 1, entities: [],
    chunks: [7, 8].map((id, i) => ({ id, order: i, startIndex: 0, endIndex: 3, content: '我有书', charCount: 3, uniqueCharCount: 3,
      entities: [], translation: 'I have a book', translationDraftNumber: 1, translationTranslator: 'mt:google',
      translationDateLastModified: '2026-12-01T00:00:00Z', availableTranslationDrafts: [1] })),
  } as unknown as Document
}

function open(mode: 'reading' | 'translation' = 'translation') {
  const document = ref<Document | null>(null)
  const computeOverview = vi.fn()
  const { result, unmount } = mountComposable(() => useTranslation(document, computeOverview, ref(mode)))
  document.value = makeDoc() // arrives after setup, as in DocumentView (drafts are loaded for editing then)
  const changes: Array<[number, string]> = []
  result.onDraftChanged((id, content) => changes.push([id, content]))
  return { t: result, unmount, document, computeOverview, changes }
}

const applied = (over: Partial<AppliedDraft> = {}): AppliedDraft =>
  ({ documentId: 1, chunkId: 7, draftNumber: 2, content: 'I have books', translator: 'ai:agent', dateLastModified: '2026-12-17T00:00:00Z', ...over })
const accept = (d: AppliedDraft) => { for (const fn of agent.listeners) fn(d) }

beforeEach(() => {
  agent.listeners.clear()
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ draftNumber: 2, translator: 'user:tester', dateLastModified: '2026-12-17T00:00:00Z', created: true }))))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a draft written by accepting an agent suggestion', () => {
  it('is shown in the open document and reported as a draft change', async () => {
    const { t, document, computeOverview, changes } = open()
    await nextTick()
    expect(t.translations.value[7]).toBe('I have a book')

    accept(applied())
    const chunk = document.value!.chunks[0]!
    expect(chunk).toMatchObject({ translation: 'I have books', translationTranslator: 'ai:agent', availableTranslationDrafts: [1, 2] })
    expect(t.translations.value[7]).toBe('I have books')
    expect(t.currentDraftIndices.value[7]).toBe(2)
    expect(computeOverview).toHaveBeenCalled()
    expect(changes).toEqual([[7, 'I have books']])
  })

  it('keeps unsaved edits on screen, but still reports the new draft', async () => {
    const { t, changes } = open()
    await nextTick()
    t.translations.value[7] = 'I own a book'
    t.scheduleSave(7)

    accept(applied())
    expect(t.translations.value[7]).toBe('I own a book')
    expect(changes).toEqual([[7, 'I have books']])
  })

  it('is reported in reading mode too (no drafts loaded for editing)', async () => {
    const { t, document, changes } = open('reading')
    accept(applied())
    expect(t.translations.value[7]).toBeUndefined()
    expect(document.value!.chunks[0]!.translation).toBe('I have books')
    expect(changes).toEqual([[7, 'I have books']])
  })

  it('is ignored for another document, and after the view unmounts', async () => {
    const { changes, unmount } = open()
    accept(applied({ documentId: 2 }))
    expect(changes).toEqual([])
    unmount()
    expect(agent.listeners.size).toBe(0)
  })
})

describe('a draft the user saves', () => {
  it('is reported with the content that was saved', async () => {
    const { t, changes } = open()
    await nextTick()
    t.translations.value[7] = 'I have books'
    t.scheduleSave(7)
    await vi.advanceTimersByTimeAsync(3000)
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/library/chunk/7/translation', expect.objectContaining({ method: 'PUT' }))
    expect(changes).toEqual([[7, 'I have books']])
  })

  it('is not reported when the save fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 500 }))
    const { t, changes } = open()
    await nextTick()
    t.translations.value[7] = 'I have books'
    t.scheduleSave(7)
    await vi.advanceTimersByTimeAsync(3000)
    expect(t.saveStatus.value[7]).toBe('error')
    expect(changes).toEqual([])
    t.scheduleSave(7)
    await vi.advanceTimersByTimeAsync(3000)
    expect(changes).toEqual([[7, 'I have books']]) // the retry succeeded
  })
})
