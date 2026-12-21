/**
 * Background alignment in the document view (`useAlignmentView`): preloading the aligner when a document opens, the
 * align-on-open pass over chunks without an up-to-date stored alignment, and aligning drafts as they are saved —
 * against a fake aligner, a stubbed page (chunk source elements) and a stubbed API.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref, type Ref } from 'vue'
import type { Document } from '../types/document'
import type { TextAlignment } from '../aligner/protocol'
import { MODEL_ID } from '../aligner/config'
import { sha256Hex } from '../aligner/dom'
import { mountComposable } from '../test/mountComposable'
import { useUser } from './useUser'
import type { AlignmentClassification, AlignmentIssue } from '../../shared/alignment/types'

interface AlignCall { src: string; tgt: string; resolve: (a: TextAlignment) => void; reject: (e: Error) => void; settled: boolean }

const fake = vi.hoisted(() => ({
  calls: [] as AlignCall[],
  /** Resolve alignments at once (else the test resolves `calls` itself). */
  auto: true,
  preload: vi.fn(),
  cancelPending: vi.fn(),
  status: null as unknown as Ref<string>,
}))

/** Characters as source words, whitespace-separated tokens as target words, no links. */
function fakeAlignment(src: string, tgt: string): TextAlignment {
  const tgtWords: Array<[number, number]> = []
  for (const m of tgt.matchAll(/\S+/g)) tgtWords.push([m.index, m.index + m[0].length])
  return { model: MODEL_ID, srcWords: [...src].map((_, i) => [i, i + 1] as [number, number]), tgtWords, links: [] }
}

vi.mock('./useAligner', async () => {
  const { ref } = await import('vue')
  fake.status = ref('idle')
  return {
    useAligner: () => ({
      status: fake.status, progress: ref(0), device: ref(null), error: ref(null),
      preload: fake.preload, cancelPending: fake.cancelPending, prime: () => {},
      align: (src: string, tgt: string) => new Promise<TextAlignment>((resolve, reject) => {
        const call: AlignCall = { src, tgt, settled: false,
          resolve: (a) => { call.settled = true; resolve(a) }, reject: (e) => { call.settled = true; reject(e) } }
        fake.calls.push(call)
        if (fake.auto) call.resolve(fakeAlignment(src, tgt))
      }),
    }),
  }
})
vi.mock('../aligner/dom', async (orig) => ({ ...(await orig<object>()), setHighlight: () => {}, rangeFor: () => null }))

const { useAlignmentView } = await import('./useAlignmentView')

interface ChunkSpec { id: number; src: string; translation: string | null }
interface StoredRow {
  chunkId: number; model: string; sourceHash: string; targetHash: string; alignment: Omit<TextAlignment, 'model'>
  classification: AlignmentClassification | null
}
/** Classified, with nothing left to judge. */
const SETTLED: AlignmentClassification = { version: 1, groups: [], issues: [] }

let sources: Map<number, string>
let storedRows: StoredRow[]
let puts: Array<{ chunkId: number; sourceText: string; targetText: string }>
let idle: Array<() => void>
/** The server's reply to a stored alignment, and the documents it was asked to judge. */
let putReply: { classification: AlignmentClassification | null; judging: boolean }
let judgeRequests: string[]
let storage: Map<string, string>
const mounted: Array<() => void> = []

function makeDoc(chunks: ChunkSpec[]): Document {
  for (const c of chunks) sources.set(c.id, c.src)
  return {
    id: 1, entities: [],
    chunks: chunks.map((c, i) => ({ id: c.id, order: i, startIndex: 0, endIndex: c.src.length, content: c.src, charCount: c.src.length,
      uniqueCharCount: c.src.length, entities: [], translation: c.translation, translationDraftNumber: c.translation ? 1 : null,
      translationTranslator: null, translationDateLastModified: null, availableTranslationDrafts: c.translation ? [1] : [] })),
  } as unknown as Document
}

async function storedRow(chunkId: number, src: string, tgt: string, model = MODEL_ID): Promise<StoredRow> {
  const { srcWords, tgtWords, links } = fakeAlignment(src, tgt)
  return { chunkId, model, sourceHash: await sha256Hex(src), targetHash: await sha256Hex(tgt), alignment: { srcWords, tgtWords, links }, classification: SETTLED }
}

function open(doc: Document, opts: { translations?: Record<number, string>; active?: boolean; isLatestDraft?: (id: number) => boolean } = {}) {
  const document = ref<Document | null>(doc)
  const translations = ref<Record<number, string>>(opts.translations ?? {})
  const active = ref(opts.active ?? false)
  const { result, unmount } = mountComposable(() => useAlignmentView(document, translations, active, opts.isLatestDraft))
  mounted.push(unmount)
  return { view: result, unmount, document, translations, active }
}

const runIdle = () => { for (const f of idle.splice(0)) f() }
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)) }
const pending = () => fake.calls.filter((c) => !c.settled)

beforeEach(() => {
  sources = new Map()
  storedRows = []
  puts = []
  putReply = { classification: null, judging: false }
  judgeRequests = []
  idle = []
  storage = new Map()
  fake.calls = []
  fake.auto = true
  fake.preload.mockClear()
  fake.cancelPending.mockReset()
  fake.status.value = 'idle'
  useUser().userId.value = 'user:tester'
  vi.stubGlobal('window', {
    document: {
      querySelector(sel: string) {
        const m = /^\.translation-chunk-text\[data-chunk-id="(\d+)"\]$/.exec(sel)
        return m && sources.has(Number(m[1])) ? { textContent: sources.get(Number(m[1])) } : null
      },
      addEventListener() {}, removeEventListener() {},
    },
    getSelection: () => null,
    setTimeout, clearTimeout,
  })
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) })
  vi.stubGlobal('requestIdleCallback', (fn: () => void) => idle.push(fn))
  vi.stubGlobal('cancelIdleCallback', (h: number) => { idle[h - 1] = () => {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'Content-Type': 'application/json' } })
    if (init?.method === 'PUT') {
      const b = JSON.parse(init.body as string) as { sourceText: string; targetText: string }
      puts.push({ chunkId: Number(url.split('/').pop()), sourceText: b.sourceText, targetText: b.targetText })
      return json({ ok: true, ...putReply })
    }
    if (init?.method === 'POST' && url.endsWith('/judge')) {
      judgeRequests.push(url)
      return json({ runId: 1 })
    }
    if (/\/api\/aligner\/document\/\d+(\?chunks=[\d,]+)?$/.test(url)) return json(storedRows)
    if (url.endsWith('/judge')) return json({ judge: { name: 'glide', label: 'GLiDE' }, estimate: { chunks: 0, pendingChunks: 0, claims: 0, usd: 0 }, spentTodayUsd: 0, capUsd: 1, run: null })
    return new Response('', { status: 404 })
  }))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount() // views share the user state: leave none watching it
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('opening a document (signed in)', () => {
  it('preloads the aligner, then aligns and stores every chunk without an up-to-date stored alignment', async () => {
    const doc = makeDoc([
      { id: 11, src: '我有书', translation: 'I have books' }, // nothing stored
      { id: 12, src: '你好', translation: 'hello' }, // stored, up to date
      { id: 13, src: '谢谢', translation: null }, // no draft
      { id: 14, src: '再见', translation: 'bye' }, // stored by an older aligner model
      { id: 15, src: '好', translation: 'good' }, // unsaved edits on screen: the saved draft is stored
    ])
    storedRows = [await storedRow(12, '你好', 'hello'), await storedRow(14, '再见', 'bye', 'older-model')]
    open(doc, { translations: { 15: 'fine' } })

    expect(fake.preload).toHaveBeenCalledTimes(1)
    expect(fake.calls).toHaveLength(0) // deferred until the browser is idle
    runIdle()
    await vi.waitFor(() => expect(puts).toHaveLength(3))

    expect(fake.calls.map((c) => [c.src, c.tgt])).toEqual([['我有书', 'I have books'], ['再见', 'bye'], ['好', 'good']])
    expect(puts).toEqual([
      { chunkId: 11, sourceText: '我有书', targetText: 'I have books' },
      { chunkId: 14, sourceText: '再见', targetText: 'bye' },
      { chunkId: 15, sourceText: '好', targetText: 'good' },
    ])
  })

  it('aligns one chunk at a time', async () => {
    fake.auto = false
    open(makeDoc([{ id: 1, src: '一', translation: 'one' }, { id: 2, src: '二', translation: 'two' }]))
    runIdle()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    await settle()
    expect(fake.calls).toHaveLength(1)
    fake.calls[0]!.resolve(fakeAlignment('一', 'one'))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2))
    expect(fake.calls[1]!.tgt).toBe('two')
  })

  it('stops when the view unmounts', async () => {
    fake.auto = false
    const { unmount } = open(makeDoc([{ id: 1, src: '一', translation: 'one' }, { id: 2, src: '二', translation: 'two' }]))
    runIdle()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    unmount()
    expect(fake.cancelPending).toHaveBeenCalled()
    fake.calls[0]!.resolve(fakeAlignment('一', 'one'))
    await settle()
    expect(fake.calls).toHaveLength(1)
  })

  it('asks again for a chunk whose request was cancelled (the view was switched off)', async () => {
    fake.auto = false
    open(makeDoc([{ id: 1, src: '一', translation: 'one' }]))
    runIdle()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    fake.calls[0]!.reject(new Error('cancelled'))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2))
    fake.calls[1]!.resolve(fakeAlignment('一', 'one'))
    await vi.waitFor(() => expect(puts).toHaveLength(1))
  })

  it('moves on after a failed alignment without retrying it', async () => {
    fake.auto = false
    open(makeDoc([{ id: 1, src: '一', translation: 'one' }, { id: 2, src: '二', translation: 'two' }]))
    runIdle()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    fake.calls[0]!.reject(new Error('session failed'))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2))
    expect(fake.calls[1]!.tgt).toBe('two')
    fake.calls[1]!.resolve(fakeAlignment('二', 'two'))
    await vi.waitFor(() => expect(puts).toHaveLength(1))
    await settle()
    expect(fake.calls).toHaveLength(2)
  })

  it('does nothing once the aligner has failed', async () => {
    fake.status.value = 'error'
    open(makeDoc([{ id: 1, src: '一', translation: 'one' }]))
    runIdle()
    await settle()
    expect(fake.calls).toHaveLength(0)
  })

  it('runs when the user turns out to be signed in after the document opened', async () => {
    useUser().userId.value = 'public'
    open(makeDoc([{ id: 1, src: '一', translation: 'one' }]))
    runIdle()
    await settle()
    expect(fake.calls).toHaveLength(0)
    useUser().userId.value = 'user:tester'
    await nextTick()
    expect(fake.preload).toHaveBeenCalledTimes(1)
    runIdle()
    await vi.waitFor(() => expect(puts).toHaveLength(1))
  })
})

describe('opening a document (public user)', () => {
  it('neither preloads nor aligns (nothing can be stored) until the alignment view is switched on', async () => {
    useUser().userId.value = 'public'
    const { view } = open(makeDoc([{ id: 1, src: '一', translation: 'one' }]), { active: true })
    runIdle()
    await settle()
    expect(fake.preload).not.toHaveBeenCalled()
    expect(fake.calls).toHaveLength(0)
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u) === '/api/aligner/document/1')).toBe(false)

    view.toggleAlignment()
    await nextTick()
    expect(fake.preload).toHaveBeenCalledTimes(1)
    runIdle()
    await settle()
    expect(puts).toHaveLength(0)
  })
})

describe('drafts saved while the chunk is being aligned', () => {
  it('stores only the newest draft', async () => {
    fake.auto = false
    const { view } = open(makeDoc([{ id: 1, src: '我有书', translation: null }]))
    void view.alignInBackground(1, 'I have a book')
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    void view.alignInBackground(1, 'I have books')
    await settle()
    expect(fake.calls).toHaveLength(1) // one alignment per chunk at a time

    fake.calls[0]!.resolve(fakeAlignment('我有书', 'I have a book'))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2))
    expect(fake.calls[1]!.tgt).toBe('I have books')
    fake.calls[1]!.resolve(fakeAlignment('我有书', 'I have books'))
    await vi.waitFor(() => expect(puts).toHaveLength(1))
    await settle()
    expect(puts.map((p) => p.targetText)).toEqual(['I have books'])
  })

  it('aligns a draft saved while the align-on-open pass works on that chunk', async () => {
    fake.auto = false
    const { view } = open(makeDoc([{ id: 1, src: '我有书', translation: 'I have a book' }]))
    runIdle()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    void view.alignInBackground(1, 'I have books')
    fake.calls[0]!.resolve(fakeAlignment('我有书', 'I have a book'))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2))
    fake.calls[1]!.resolve(fakeAlignment('我有书', 'I have books'))
    await vi.waitFor(() => expect(puts).toHaveLength(1))
    await settle()
    expect(puts.map((p) => p.targetText)).toEqual(['I have books'])
    expect(pending()).toHaveLength(0)
  })

  it('does not re-align a draft whose stored alignment is up to date', async () => {
    storedRows = [await storedRow(1, '我有书', 'I have books')]
    const { view } = open(makeDoc([{ id: 1, src: '我有书', translation: null }]))
    await view.alignInBackground(1, 'I have books')
    await settle()
    expect(fake.calls).toHaveLength(0)
    expect(puts).toHaveLength(0)
  })
})

describe('unsaved edits on screen', () => {
  it('are not what the align-on-open pass stores: the saved draft is', async () => {
    open(makeDoc([{ id: 1, src: '我有书', translation: 'I have books' }]), {
      translations: { 1: 'I have a book' },
    })
    runIdle()
    await settle()
    expect(puts).toEqual([{ chunkId: 1, sourceText: '我有书', targetText: 'I have books' }])
  })
})

describe("the document's issue list", () => {
  it('includes confirmed stored issues of chunks not aligned here, when their draft is unchanged', async () => {
    storage.set('tong.alignmentView', '1')
    const issue: AlignmentIssue = { kind: 'number', src: [0], tgt: [0], message: '“三” rendered as “two”', verdict: { real: true, p: 0.98, by: 'glide' } }
    const rejected: AlignmentIssue = { ...issue, message: 'not an error', verdict: { real: false, p: 0.02, by: 'glide' } }
    const unjudged: AlignmentIssue = { kind: 'number', src: [1], tgt: [1], message: 'not judged yet' }
    const classification: AlignmentClassification = { version: 1, groups: [], issues: [issue, rejected, unjudged] }
    storedRows = [
      { ...(await storedRow(1, '三本书', 'two books')), classification },
      { ...(await storedRow(2, '三本书', 'two books')), classification }, // stored for an older draft
    ]
    const { view } = open(makeDoc([
      { id: 1, src: '三本书', translation: 'two books' },
      { id: 2, src: '三本书', translation: 'three books' },
    ]), { translations: { 1: 'two books', 2: 'three books' }, active: true })
    await vi.waitFor(() => expect(view.documentIssues.value).toHaveLength(1), { timeout: 3000 })
    expect(view.documentIssues.value[0]).toEqual({ chunkId: 1, issue })
  })
})

describe('verdicts', () => {
  const claim: AlignmentIssue = { kind: 'number', src: [0], tgt: [0], message: '“三” rendered as “two”' }
  const withClaim = (verdict?: AlignmentIssue['verdict']): AlignmentClassification => ({ version: 1, groups: [], issues: [{ ...claim, ...(verdict ? { verdict } : {}) }] })

  it('are waited for after an alignment is stored; the issue shows only once confirmed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      storage.set('tong.alignmentView', '1')
      putReply = { classification: withClaim(), judging: true }
      const { view } = open(makeDoc([{ id: 1, src: '三本书', translation: 'two books' }]), { translations: { 1: 'two books' }, active: true })
      runIdle()
      await vi.waitFor(() => expect([...view.judgingChunks.value]).toEqual([1]))
      await vi.advanceTimersByTimeAsync(1000)
      expect(view.documentIssues.value).toEqual([])

      storedRows = [{ ...(await storedRow(1, '三本书', 'two books')), classification: withClaim() }] // still being judged
      await vi.advanceTimersByTimeAsync(3000)
      expect([...view.judgingChunks.value]).toEqual([1])

      storedRows = [{ ...storedRows[0]!, classification: withClaim({ real: true, p: 0.98, by: 'glide' }) }]
      await vi.advanceTimersByTimeAsync(4000)
      await vi.waitFor(() => expect(view.documentIssues.value.map((d) => d.issue.message)).toEqual([claim.message]))
      expect(view.judgingChunks.value.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('of stored alignments not judged yet are asked for when the document opens', async () => {
    storedRows = [
      { ...(await storedRow(1, '三本书', 'two books')), classification: withClaim() },
      { ...(await storedRow(2, '你好', 'hello')) },
    ]
    const { view } = open(makeDoc([{ id: 1, src: '三本书', translation: 'two books' }, { id: 2, src: '你好', translation: 'hello' }]))
    runIdle()
    await vi.waitFor(() => expect([...view.judgingChunks.value]).toEqual([1]))
    expect(judgeRequests).toEqual(['/api/aligner/document/1/judge'])
    expect(fake.calls).toHaveLength(0) // nothing to align again
  })

  it('are not asked for when all is judged, or by the public user', async () => {
    storedRows = [await storedRow(1, '你好', 'hello')]
    open(makeDoc([{ id: 1, src: '你好', translation: 'hello' }]))
    runIdle()
    await settle()
    expect(judgeRequests).toEqual([])

    useUser().userId.value = 'public'
    storedRows = [{ ...(await storedRow(1, '三本书', 'two books')), classification: withClaim() }]
    storage.set('tong.alignmentView', '1')
    open(makeDoc([{ id: 1, src: '三本书', translation: 'two books' }]), { active: true })
    runIdle()
    await settle()
    expect(judgeRequests).toEqual([])
  })
})

describe('work done on the server', () => {
  const issue: AlignmentIssue = { kind: 'number', src: [0], tgt: [0], message: '“三” rendered as “two”', verdict: { real: true, p: 0.98, by: 'glide' } }
  const confirmed: AlignmentClassification = { version: 1, groups: [], issues: [issue] }

  it('leaves unaligned drafts to the server while it is at work, and catches up when asked afterwards', async () => {
    let busy = true
    const document = ref<Document | null>(makeDoc([{ id: 1, src: '一', translation: 'one' }]))
    const { result: view, unmount } = mountComposable(() => useAlignmentView(document, ref({}), ref(false), undefined, () => busy))
    mounted.push(unmount)
    runIdle()
    await settle()
    expect(fake.calls).toHaveLength(0)
    busy = false
    await view.alignDocument()
    expect(fake.calls).toHaveLength(1)
  })

  it('brings in alignments stored without the page, and has unhandled issues given to this user\'s agent', async () => {
    storage.set('tong.alignmentView', '1')
    const { view } = open(makeDoc([{ id: 1, src: '三本书', translation: 'two books' }]), { translations: { 1: 'two books' }, active: true })
    await settle()
    expect(view.documentIssues.value).toEqual([])
    storedRows = [{ ...(await storedRow(1, '三本书', 'two books')), classification: confirmed, unhandled: 1 } as StoredRow]
    await view.refreshStoredAlignments([1])
    await vi.waitFor(() => expect(view.documentIssues.value.map((d) => d.issue.message)).toEqual([issue.message]), { timeout: 3000 })
    await vi.waitFor(() => expect(judgeRequests).toHaveLength(1))
  })
})

describe('alignment marks', () => {
  it('show issues and gaps by default, and remember what the user turns off', () => {
    const { view } = open(makeDoc([]))
    expect(view.alignmentMarks.value).toEqual({ issues: true, gaps: true, partial: false })
    view.setAlignmentMark('gaps', false)
    expect(JSON.parse(storage.get('tong.alignmentMarks')!)).toEqual({ issues: true, gaps: false, partial: false })
  })
})
