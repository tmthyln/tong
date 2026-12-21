/**
 * Agent suggestions as tracked changes: which proposal a passage shows inline, hunk decisions, and resolving the
 * suggestion with the agent once nothing is left to decide.
 */
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import type { Document } from '../types/document'
import type { Suggestion } from '../types/agent'

const agent = vi.hoisted(() => ({
  state: { value: null as { suggestions: Suggestion[] } | null },
  resolveSuggestion: vi.fn(async () => ({ ok: true })),
  discussSuggestion: vi.fn(async () => ({ ok: true, reply: 'ok' })),
}))
vi.mock('./useTranslationAgent', async () => {
  const { ref: vref } = await import('vue')
  const state = vref<{ suggestions: Suggestion[] } | null>(null)
  agent.state = state
  return { useTranslationAgent: () => ({ state, resolveSuggestion: agent.resolveSuggestion, discussSuggestion: agent.discussSuggestion }) }
})

import { EQUAL_WAIT_MS, useProposals } from './useProposals'

const DOC = { id: 1, chunks: [{ id: 7 }, { id: 8 }] } as unknown as Document

function suggestion(id: string, chunkId: number, translation: string, createdAt = '2026-12-20T00:00:00Z'): Suggestion {
  return {
    id, kind: 'translation', surface: 'inline', status: 'pending', documentId: 1, chunkId, entityId: null,
    payload: { kind: 'translation', documentId: 1, chunkId, translation }, originBranchId: null, createdAt,
  } as Suggestion
}

function setup(texts: Record<number, string>, suggestions: Suggestion[]) {
  agent.state.value = { suggestions }
  agent.resolveSuggestion.mockClear()
  const translations = ref(texts)
  const applyAsAgent = vi.fn(async (chunkId: number, _expect: string, text: string) => {
    translations.value = { ...translations.value, [chunkId]: text }
    return true
  })
  const p = useProposals({ document: ref(DOC), enabled: ref(true), translations, applyAsAgent })
  return { ...p, translations, applyAsAgent }
}

describe('useProposals', () => {
  it('shows the newest proposal of a passage inline, a cut-down one only in its card', () => {
    const p = setup(
      { 7: 'He scaled the cliff in one go, without stopping to rest.', 8: 'Wind.' },
      [suggestion('old', 7, 'He climbed the cliff in one go, without stopping to rest.', '2026-12-19'),
        suggestion('new', 7, 'He scaled the steep cliff in one go, without stopping to rest.', '2026-12-20'),
        suggestion('frag', 7, 'the steep cliff', '2026-12-21')],
    )
    const byId = Object.fromEntries(p.proposals.value.map((x) => [x.id, x]))
    expect(byId.frag!.replacesMost).toBe(true)
    expect(byId.frag!.inline).toBe(false)
    expect(byId.new!.inline).toBe(true)
    expect(byId.old!.inline).toBe(false)
    expect(p.editorProposals.value.map((x) => x.id)).toEqual(['new'])
    p.activeProposalId.value = 'old' // opening a card shows that one instead
    expect(p.editorProposals.value.map((x) => x.id)).toEqual(['old'])
  })

  it('accepts and rejects hunk by hunk, then resolves the suggestion as reviewed', async () => {
    const p = setup({ 7: 'one two three four five' }, [suggestion('s', 7, 'one 2 three four 5')])
    expect(p.proposals.value[0]!.hunks.map((h) => h.insert)).toEqual(['2', '5'])
    await p.acceptHunk('s', 0)
    expect(p.applyAsAgent).toHaveBeenCalledWith(7, 'one two three four five', 'one 2 three four five')
    expect(p.proposals.value[0]!.hunks.map((h) => h.insert)).toEqual(['5'])
    p.rejectHunk('s', 0)
    await nextTick()
    expect(agent.resolveSuggestion).toHaveBeenCalledWith('s', 'accept', { applied: { accepted: 1, rejected: 1 } })
  })

  it('reject all resolves with nothing accepted', async () => {
    const p = setup({ 7: 'one two three' }, [suggestion('s', 7, 'one 2 3')])
    p.rejectAllHunks('s')
    await nextTick()
    expect(agent.resolveSuggestion).toHaveBeenCalledWith('s', 'accept', { applied: { accepted: 0, rejected: 1 } })
  })

  it('shows nothing in another stream', () => {
    agent.state.value = { suggestions: [suggestion('s', 7, 'x y')] }
    const p = useProposals({ document: ref(DOC), enabled: ref(false), translations: ref({ 7: 'a b' }), applyAsAgent: async () => true })
    expect(p.proposals.value).toEqual([])
  })
})

describe('merging another stream', () => {
  it('offers its differing passages ahead of the agent’s, applies them as merges, and drops passages left equal', async () => {
    agent.state.value = { suggestions: [suggestion('s', 7, 'one two three four FIVE')] }
    const translations = ref<Record<number, string>>({ 7: 'one two three four five', 8: 'same' })
    const applyMerge = vi.fn(async (chunkId: number, _e: string, text: string) => {
      translations.value = { ...translations.value, [chunkId]: text }
      return true
    })
    const merge = ref([
      { chunkId: 7, text: 'one 2 three four five', draftId: 50, label: 'From Main' },
      { chunkId: 8, text: 'same', draftId: 51, label: 'From Main' },
    ])
    const p = useProposals({ document: ref(DOC), enabled: ref(true), translations, applyAsAgent: async () => true, merge, applyMerge })
    const m = p.proposals.value.find((x) => x.source === 'merge')!
    expect(p.proposals.value.filter((x) => x.source === 'merge').map((x) => x.chunkId)).toEqual([7]) // passage 8 is equal
    expect(m.inline).toBe(true) // the merge is drawn, the agent's suggestion for the passage waits
    await p.acceptAllHunks(m.id)
    expect(applyMerge).toHaveBeenCalledWith(7, 'one two three four five', 'one 2 three four five', 50)
    expect(p.proposals.value.some((x) => x.source === 'merge')).toBe(false)
    expect(agent.resolveSuggestion).not.toHaveBeenCalledWith(m.id, expect.anything(), expect.anything())
  })
})

describe('resolving a suggestion', () => {
  it('happens once when its hunks are accepted one after another', async () => {
    const p = setup({ 7: 'one two three four five' }, [suggestion('s', 7, 'one 2 three four 5')])
    await p.acceptHunk('s', 0)
    await p.acceptHunk('s', 0)
    await nextTick()
    expect(agent.resolveSuggestion).toHaveBeenCalledTimes(1)
    expect(agent.resolveSuggestion).toHaveBeenCalledWith('s', 'accept', { applied: { accepted: 2, rejected: 0 } })
  })

  it('is left to the tab that accepted it; text matching with no decision anywhere counts as accepted', async () => {
    vi.useFakeTimers()
    try {
      const p = setup({ 7: 'one two' }, [suggestion('s', 7, 'one 2')])
      p.translations.value = { 7: 'one 2' } // accepted in another tab, or typed by hand
      await nextTick()
      expect(agent.resolveSuggestion).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(EQUAL_WAIT_MS)
      expect(agent.resolveSuggestion).toHaveBeenCalledWith('s', 'accept', { applied: { accepted: 1, rejected: 0 } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a rejected change stays rejected when an identical one before it is accepted', async () => {
    const p = setup({ 7: 'a cat sat, then a cat ran, and a dog slept' }, [suggestion('s', 7, 'a fox sat, then a fox ran, and a dog slept')])
    expect(p.proposals.value[0]!.hunks).toHaveLength(2)
    p.rejectHunk('s', 1)
    await p.acceptHunk('s', 0)
    expect(p.proposals.value[0]!.hunks).toEqual([])
  })
})
