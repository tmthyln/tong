import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerReply } from '../aligner/protocol'

/** A stand-in for the aligner Web Worker: records what the page sends and lets the test reply. */
class FakeWorker {
  static instances: FakeWorker[] = []
  sent: unknown[] = []
  onmessage: ((e: { data: WorkerReply }) => void) | null = null
  onerror: ((e: { message?: string }) => void) | null = null
  constructor(readonly url: URL, readonly opts: unknown) {
    FakeWorker.instances.push(this)
  }
  postMessage(m: unknown) {
    this.sent.push(m)
  }
  reply(m: WorkerReply) {
    this.onmessage?.({ data: m })
  }
  terminate() {}
}

async function freshAligner() {
  vi.resetModules() // the aligner is a module-level singleton
  return (await import('./useAligner')).useAligner()
}

describe('useAligner().preload', () => {
  beforeEach(() => {
    FakeWorker.instances = []
    vi.stubGlobal('Worker', FakeWorker)
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('starts the worker (model download + sessions) once, before any alignment is asked for', async () => {
    const a = await freshAligner()
    expect(a.status.value).toBe('idle')
    a.preload()
    a.preload()
    expect(FakeWorker.instances).toHaveLength(1)
    expect(FakeWorker.instances[0]!.sent).toEqual([{ type: 'init', threads: undefined }])
    expect(a.status.value).toBe('loading')

    FakeWorker.instances[0]!.reply({ type: 'ready', device: 'wasm' })
    expect(a.status.value).toBe('ready')
    a.preload()
    expect(FakeWorker.instances).toHaveLength(1)
  })

  it('reuses the preloaded worker for alignments', async () => {
    const a = await freshAligner()
    a.preload()
    const w = FakeWorker.instances[0]!
    w.reply({ type: 'ready', device: 'wasm' })
    const p = a.align('你好', 'hello')
    expect(FakeWorker.instances).toHaveLength(1)
    const req = w.sent[1] as { type: string; id: number; src: string; tgt: string }
    expect(req).toMatchObject({ type: 'align', src: '你好', tgt: 'hello' })
    w.reply({ type: 'result', id: req.id, result: { model: 'e52b-q4e', srcWords: [[0, 2]], tgtWords: [[0, 5]], links: [[0, 0, 0.9]] } })
    await expect(p).resolves.toMatchObject({ model: 'e52b-q4e' })
  })

  it('does nothing when the browser asks to save data', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } })
    const a = await freshAligner()
    a.preload()
    expect(FakeWorker.instances).toHaveLength(0)
    expect(a.status.value).toBe('idle')
  })

  it('does not restart a worker that failed', async () => {
    const a = await freshAligner()
    a.preload()
    FakeWorker.instances[0]!.reply({ type: 'error', message: 'no WebGPU, no WASM' })
    expect(a.status.value).toBe('error')
    a.preload()
    expect(FakeWorker.instances).toHaveLength(1)
  })
})
