import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppliedDraft, ResolveSuggestionResult } from '@/types/agent'

const agent = vi.hoisted(() => ({ result: null as unknown }))

vi.mock('agents/client', () => ({
  AgentClient: class {
    call = vi.fn(async () => {
      if (agent.result instanceof Error) throw agent.result
      return agent.result
    })
    addEventListener() {}
    close() {}
  },
}))

const { useTranslationAgent } = await import('./useTranslationAgent')

const draft: AppliedDraft = { documentId: 1, chunkId: 7, draftNumber: 3, content: 'I have books', translator: 'ai:agent', dateLastModified: '2026-12-17T00:00:00Z' }

describe('accepting a suggestion that writes a translation draft', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { host: 'localhost' } })
    useTranslationAgent().connect('user:tester')
  })
  afterEach(() => {
    useTranslationAgent().disconnect()
    vi.unstubAllGlobals()
  })

  it('tells draft listeners, and stops once unsubscribed', async () => {
    const { resolveSuggestion, onDraftApplied } = useTranslationAgent()
    const seen: AppliedDraft[] = []
    const off = onDraftApplied((d) => seen.push(d))
    agent.result = { ok: true, status: 'accepted', outcome: 'Wrote draft 3 for chunk 7.', draft } satisfies ResolveSuggestionResult

    await expect(resolveSuggestion('s1', 'accept')).resolves.toMatchObject({ ok: true, draft })
    expect(seen).toEqual([draft])

    off()
    await resolveSuggestion('s2', 'accept')
    expect(seen).toHaveLength(1)
  })

  it('stays quiet when no draft was written (dismissed, entity suggestions, failures)', async () => {
    const { resolveSuggestion, onDraftApplied } = useTranslationAgent()
    const listener = vi.fn()
    const off = onDraftApplied(listener)
    agent.result = { ok: true, status: 'dismissed' } satisfies ResolveSuggestionResult
    await resolveSuggestion('s1', 'dismiss')
    agent.result = { ok: false, error: 'stale suggestion' } satisfies ResolveSuggestionResult
    await resolveSuggestion('s2', 'accept')
    agent.result = new Error('socket closed')
    await expect(resolveSuggestion('s3', 'accept')).resolves.toBeNull()
    expect(listener).not.toHaveBeenCalled()
    off()
  })
})
