/**
 * Page-side client of the word-aligner worker (`src/aligner/worker.ts`): a singleton that starts the worker on first
 * use, queues requests one at a time (newest first, so the chunk the user is looking at wins), and memoizes results.
 */
import { ref, readonly } from 'vue'
import type { TextAlignment, WorkerReply } from '../aligner/protocol'

export type AlignerStatus = 'idle' | 'loading' | 'ready' | 'error'

const status = ref<AlignerStatus>('idle')
const progress = ref(0) // 0..1 while downloading the model
const device = ref<'webgpu' | 'wasm' | null>(null)
const error = ref<string | null>(null)

interface Pending {
  id: number
  key: string
  src: string; tgt: string; srcLang: string; tgtLang: string
  resolve: (a: TextAlignment) => void
  reject: (e: Error) => void
}

let worker: Worker | null = null
let nextId = 1
let running: Pending | null = null
const queue: Pending[] = []
const memo = new Map<string, Promise<TextAlignment>>()

function ensureWorker(): Worker {
  if (worker) return worker
  status.value = 'loading'
  worker = new Worker(new URL('../aligner/worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<WorkerReply>) => {
    const m = e.data
    if (m.type === 'progress') progress.value = Math.min(1, m.loaded / m.total)
    else if (m.type === 'ready') {
      status.value = 'ready'
      device.value = m.device
      progress.value = 1
    } else if (m.type === 'result' || (m.type === 'error' && m.id != null)) {
      const p = running
      running = null
      if (p && p.id === m.id) {
        if (m.type === 'result') p.resolve(m.result)
        else {
          memo.delete(p.key)
          p.reject(new Error(m.message))
        }
      }
      pump()
    } else if (m.type === 'error') {
      status.value = 'error'
      error.value = m.message
      for (const p of queue.splice(0)) {
        memo.delete(p.key)
        p.reject(new Error(m.message))
      }
    }
  }
  worker.postMessage({ type: 'init' })
  return worker
}

function pump() {
  if (running || !queue.length) return
  running = queue.pop()! // newest first
  const { id, src, tgt, srcLang, tgtLang } = running
  ensureWorker().postMessage({ type: 'align', id, src, tgt, srcLang, tgtLang })
}

/** Align a source/target text pair (memoized by content). */
function align(src: string, tgt: string, srcLang = 'zh', tgtLang = 'en'): Promise<TextAlignment> {
  const key = `${srcLang}\u0000${tgtLang}\u0000${src}\u0000${tgt}`
  let p = memo.get(key)
  if (!p) {
    p = new Promise<TextAlignment>((resolve, reject) => {
      queue.push({ id: nextId++, key, src, tgt, srcLang, tgtLang, resolve, reject })
    })
    memo.set(key, p)
    ensureWorker()
    pump()
  }
  return p
}

/** Seed the memo with a stored alignment so it is not recomputed. */
function prime(src: string, tgt: string, a: TextAlignment, srcLang = 'zh', tgtLang = 'en') {
  memo.set(`${srcLang}\u0000${tgtLang}\u0000${src}\u0000${tgt}`, Promise.resolve(a))
}

/** Drop queued (not yet started) requests, e.g. when leaving the document. */
function cancelPending() {
  for (const p of queue.splice(0)) {
    memo.delete(p.key)
    p.reject(new Error('cancelled'))
  }
}

export function useAligner() {
  return {
    status: readonly(status), progress: readonly(progress), device: readonly(device), error: readonly(error),
    align, prime, cancelPending,
  }
}
