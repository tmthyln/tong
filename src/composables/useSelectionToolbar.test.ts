/**
 * The selection / entity toolbar's actions (`useSelectionToolbar`): what it says about a clicked entity, the
 * confirmation before deleting one (it removes every mention), and the feedback for "Don't know".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { Document, Entity } from '../types/document'
import { mountComposable } from '../test/mountComposable'

vi.mock('./useTranslationAgent', () => ({ useTranslationAgent: () => ({ recordAction: vi.fn() }) }))
const { useSelectionToolbar } = await import('./useSelectionToolbar')

const parent = { id: 1, entityType: 'ORGANIZATION', label: '唐门', preferredTranslation: 'the Tang Sect', parentId: null } as unknown as Entity
const mention = (id: number, chunk: number) =>
  ({ id, entityType: 'ORGANIZATION', extractedText: '唐门', label: null, parentId: 1, startIndex: 0, endIndex: 2, chunkId: chunk }) as unknown as Entity

function open() {
  const doc = ref<Document | null>({
    id: 9, entities: [parent],
    chunks: [{ id: 10, entities: [mention(11, 10), mention(12, 10)] }, { id: 20, entities: [mention(21, 20)] }],
  } as unknown as Document)
  const byId = computed(() => new Map<number, Entity>([[1, parent], [11, mention(11, 10)], [12, mention(12, 10)], [21, mention(21, 20)]]))
  const refetch = vi.fn(async () => {})
  const { result, unmount } = mountComposable(() => useSelectionToolbar(doc, byId, refetch))
  result.activeEntityId.value = 12
  result.toolbar.value.text = '唐门'
  result.toolbar.value.show = true
  return { t: result, unmount, refetch }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { document: { addEventListener() {}, removeEventListener() {}, querySelector: () => null }, addEventListener() {}, removeEventListener() {}, innerWidth: 1400, innerHeight: 900 })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a clicked entity', () => {
  it('is described by its document entity: type, name, preferred translation and mentions', () => {
    const { t } = open()
    expect(t.activeEntityInfo.value).toEqual({ type: 'ORGANIZATION', label: '唐门', preferredTranslation: 'the Tang Sect', mentions: 3, cascades: true })
  })

  it('is deleted only after a confirmation', async () => {
    const { t, refetch } = open()
    await t.deleteEntity()
    expect(t.toolbar.value.confirmDelete).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    await t.deleteEntity()
    expect(fetch).toHaveBeenCalledWith('/api/knowledge/entity/12', { method: 'DELETE' })
    expect(refetch).toHaveBeenCalled()
  })
})

describe("Don't know", () => {
  it('confirms in the toolbar, then closes it', async () => {
    const { t } = open()
    await t.markFailed()
    expect(t.toolbar.value.notice).toContain('唐门')
    expect(t.toolbar.value.show).toBe(true)
    await vi.advanceTimersByTimeAsync(1600)
    expect(t.toolbar.value.show).toBe(false)
  })

  it('shows a failure instead of closing silently', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 500 }))
    const { t } = open()
    await t.markFailed()
    expect(t.toolbar.value.error).toBe('HTTP 500')
    expect(t.toolbar.value.show).toBe(true)
  })
})
