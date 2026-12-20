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

describe('draft history', () => {
  /** Chunk 7 with drafts 1 (MT) and 2 (the user's own), draft 2 on screen. */
  async function withTwoDrafts() {
    const o = open()
    const chunk = o.document.value!.chunks[0]!
    chunk.availableTranslationDrafts = [1, 2]
    chunk.translationDrafts = [
      { draftNumber: 1, translator: 'mt:google', dateLastModified: '2026-12-01T00:00:00Z', preview: 'I have a book' },
      { draftNumber: 2, translator: 'user:tester', dateLastModified: '2026-12-02T00:00:00Z', preview: 'I own a book' },
    ]
    await nextTick()
    o.t.currentDraftIndices.value[7] = 2
    return { ...o, chunk }
  }
  const putBody = () => JSON.parse(String(vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body))

  it('saves with the draft the edit started from, so an older draft never overwrites the latest', async () => {
    const { t, chunk } = await withTwoDrafts()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ content: 'I have a book' })))
    await t.loadDraft(chunk, 1)
    expect(t.viewingOlderDraft(chunk)).toBe(true)
    expect(t.shownDraftMeta(chunk).translator).toBe('mt:google')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ draftNumber: 3, translator: 'user:tester', dateLastModified: '2026-12-17T00:00:00Z', created: true })))
    t.translations.value[7] = 'I have one book'
    t.scheduleSave(7)
    await vi.advanceTimersByTimeAsync(3000)
    expect(putBody()).toEqual({ content: 'I have one book', baseDraft: 1 })
    expect(chunk.availableTranslationDrafts).toEqual([1, 2, 3])
    expect(t.currentDraftIndices.value[7]).toBe(3)
    expect(t.viewingOlderDraft(chunk)).toBe(false)
    expect(chunk.translationDrafts!.at(-1)).toMatchObject({ draftNumber: 3, translator: 'user:tester', preview: 'I have one book' })
  })

  it('restores an older draft as a new latest draft', async () => {
    const { t, chunk } = await withTwoDrafts()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ content: 'I have a book' })))
    await t.loadDraft(chunk, 1)
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ draftNumber: 3, translator: 'user:tester', dateLastModified: '2026-12-17T00:00:00Z', created: true })))
    t.restoreDraft(chunk)
    await vi.advanceTimersByTimeAsync(0)
    expect(putBody()).toEqual({ content: 'I have a book', baseDraft: 1 })
    expect(t.currentDraftIndices.value[7]).toBe(3)
  })

  it('saves edits made in compare mode', async () => {
    const { t, chunk } = await withTwoDrafts()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ content: 'I have a book' })))
    await t.startCompare(chunk, 1)
    t.onDiffInput(7, { target: { textContent: 'I own one book' } } as unknown as Event)
    t.exitCompare(7)
    await vi.advanceTimersByTimeAsync(0)
    expect(putBody()).toEqual({ content: 'I own one book', baseDraft: 2 })
  })

  it('shows a retranslated draft when it lands, unless the user is editing that chunk', async () => {
    const { t, chunk } = await withTwoDrafts()
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ latest: null })))
    t.watchRetranslation([7, 8])
    t.focusedChunkId.value = 8
    expect(t.retranslating.value).toEqual(new Set([7, 8]))
    await vi.advanceTimersByTimeAsync(4000)
    expect(t.retranslating.value).toEqual(new Set([7, 8]))
    vi.mocked(fetch).mockImplementation(async (url) => new Response(JSON.stringify({
      latest: { draftNumber: 3, content: `retranslated ${String(url).includes('/7/') ? 7 : 8}`, translator: 'ai:gemma4', dateLastModified: '2026-12-17T00:00:00Z' },
    })))
    await vi.advanceTimersByTimeAsync(4000)
    expect(t.retranslating.value).toEqual(new Set())
    expect(t.translations.value[7]).toBe('retranslated 7')
    expect(t.currentDraftIndices.value[7]).toBe(3)
    expect(t.retranslated.value).toEqual({ 7: 2 }) // "compare with draft 2"
    expect(chunk.translationTranslator).toBe('ai:gemma4')
    expect(t.translations.value[8]).toBe('I have a book') // being edited: the new draft waits in the history
  })

  it('runs a chunk’s saves one after another, each building on the draft the previous one wrote', async () => {
    const { t, chunk } = await withTwoDrafts()
    chunk.translationDrafts![1]!.translator = 'mt:google' // latest is MT: the first save starts a new draft
    let release!: () => void
    const bodies: unknown[] = []
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init!.body)))
      if (bodies.length === 1) await new Promise<void>((r) => { release = r })
      return new Response(JSON.stringify({ draftNumber: 3, translator: 'user:tester', dateLastModified: 'x', created: bodies.length === 1 }))
    })
    t.translations.value[7] = 'one'
    t.scheduleSave(7); t.flushSave(7)
    await vi.advanceTimersByTimeAsync(0) // the first save is in flight
    t.translations.value[7] = 'two'
    t.scheduleSave(7); t.flushSave(7)
    await vi.advanceTimersByTimeAsync(0)
    expect(bodies).toEqual([{ content: 'one', baseDraft: 2 }]) // the second waits
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(bodies[1]).toEqual({ content: 'two', baseDraft: 3 })
  })

  it('leaves the draft on screen alone when a save answers after the user opened another draft', async () => {
    const { t, chunk } = await withTwoDrafts()
    let release!: () => void
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).includes('?draft=')) return new Response(JSON.stringify({ content: 'I have a book' }))
      await new Promise<void>((r) => { release = r })
      return new Response(JSON.stringify({ draftNumber: 2, translator: 'user:tester', dateLastModified: 'x', created: false }))
    })
    t.translations.value[7] = 'I own one book'
    t.scheduleSave(7); t.flushSave(7)
    await vi.advanceTimersByTimeAsync(0)
    const loading = t.loadDraft(chunk, 1) // waits for the save in flight
    release()
    await loading
    expect(t.currentDraftIndices.value[7]).toBe(1)
    expect(t.translations.value[7]).toBe('I have a book')
  })

  it('does not take a draft the user saved for the retranslation it waits for', async () => {
    const { t } = await withTwoDrafts()
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({
      latest: { draftNumber: 3, content: 'mine', translator: 'user:tester', dateLastModified: 'x' },
    })))
    t.watchRetranslation([7])
    await vi.advanceTimersByTimeAsync(4000)
    expect(t.retranslating.value).toEqual(new Set([7]))
  })
})

