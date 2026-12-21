import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { mountComposable } from '../test/mountComposable'
import { useBackgroundWork, type DocumentChanges } from './useBackgroundWork'

const state = (over: Partial<DocumentChanges> = {}): DocumentChanges =>
  ({ drafts: { 1: '1@a', 2: '1@a' }, alignments: { 1: 'x' }, content: 'c1', runs: [], ...over })

let server: DocumentChanges
let asked: string[]
let listeners: Map<string, () => void>
let hidden: boolean
const unmounts: Array<() => void> = []

function open(id: number | null = 7, shown: Record<number, string> | null = { 1: '1@a', 2: '1@a' }) {
  const documentId = ref<number | null>(id)
  const page = { shown }
  const calls: Array<[string, unknown?]> = []
  const { result, unmount } = mountComposable(() => useBackgroundWork(documentId, {
    shownDrafts: () => page.shown,
    onDrafts: (ids) => { calls.push(['drafts', ids]) },
    onAlignments: (ids) => { calls.push(['alignments', ids]) },
    onContent: () => { calls.push(['content']) },
    onRuns: () => {},
  }))
  unmounts.push(unmount)
  return { documentId, page, calls, unmount, runs: result.runs }
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  server = state()
  asked = []
  listeners = new Map()
  hidden = false
  const on = { addEventListener: (e: string, fn: () => void) => listeners.set(e, fn), removeEventListener: (e: string) => listeners.delete(e) }
  vi.stubGlobal('window', { ...on, document: { ...on, get visibilityState() { return hidden ? 'hidden' : 'visible' } } })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => { asked.push(url); return Response.json(server) }))
})
afterEach(() => {
  for (const u of unmounts.splice(0)) u()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useBackgroundWork', () => {
  it('asks when a document opens, and brings nothing in when the page is up to date', async () => {
    const { calls } = open()
    await tick()
    expect(asked).toEqual(['/api/library/document/7/changes'])
    expect(calls).toEqual([])
  })

  it('brings in what changed, content first, and only what changed', async () => {
    const { calls } = open()
    await tick()
    server = state({ drafts: { 1: '1@a', 2: '2@b' }, alignments: { 1: 'x', 2: 'new' }, content: 'c2' })
    await tick(60_000)
    expect(calls).toEqual([['content'], ['drafts', [2]], ['alignments', [2]]])
  })

  it('notices a draft that landed between loading the document and the first answer', async () => {
    server = state({ drafts: { 1: '2@b', 2: '1@a' } })
    const { calls } = open()
    await tick()
    expect(calls).toEqual([['drafts', [1]]])
  })

  it('leaves drafts alone while another stream is shown', async () => {
    const { calls } = open(7, null)
    await tick()
    server = state({ drafts: { 1: '9@z', 2: '1@a' } })
    await tick(60_000)
    expect(calls).toEqual([])
  })

  it('asks often while something is running, rarely otherwise', async () => {
    server = state({ runs: [{ kind: 'alignment', status: 'in_progress' }] })
    open()
    await tick()
    await tick(24_000)
    expect(asked).toHaveLength(4)
    server = state({ runs: [{ kind: 'alignment', status: 'completed' }] })
    await tick(8_000)
    expect(asked).toHaveLength(5)
    await tick(50_000)
    expect(asked).toHaveLength(5)
  })

  it('is quiet while hidden, and looks at once when the page comes back', async () => {
    const { calls } = open()
    await tick()
    hidden = true
    listeners.get('visibilitychange')!()
    server = state({ alignments: { 1: 'judged' } })
    await tick(10 * 60_000)
    expect(asked).toHaveLength(1)
    hidden = false
    listeners.get('visibilitychange')!()
    listeners.get('focus')!() // browsers fire both
    await tick()
    expect(asked).toHaveLength(2)
    expect(calls).toEqual([['alignments', [1]]])
  })

  it('forgets the last document when another opens, and stops when the page goes', async () => {
    const { documentId, calls, unmount } = open()
    await tick()
    server = state({ content: 'other', alignments: { 1: 'other' } })
    documentId.value = 8
    await nextTick()
    await tick()
    expect(asked.at(-1)).toBe('/api/library/document/8/changes')
    expect(calls).toEqual([])
    unmount()
    await tick(120_000)
    expect(asked).toHaveLength(2)
  })

  it('stays stopped when the page goes while a request is out', async () => {
    let answer!: () => void
    vi.mocked(fetch).mockImplementationOnce(async (url) => {
      asked.push(String(url))
      await new Promise<void>((r) => { answer = r })
      return Response.json(server)
    })
    const { unmount } = open()
    unmount()
    answer()
    await tick(10 * 60_000)
    expect(asked).toHaveLength(1)
  })

  it('brings a change in again when that failed the first time', async () => {
    const { calls } = open()
    await tick()
    server = state({ alignments: { 1: 'new' } })
    const push = calls.push.bind(calls)
    calls.push = () => { calls.push = push; throw new Error('offline') }
    await tick(60_000)
    expect(calls).toHaveLength(0)
    await tick(60_000)
    expect([...calls]).toEqual([['alignments', [1]]])
  })

  it('carries on after a failed request', async () => {
    const { calls } = open()
    await tick()
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
    await tick(60_000)
    server = state({ alignments: { 1: 'new' } })
    await tick(60_000)
    expect(calls).toEqual([['alignments', [1]]])
  })
})
