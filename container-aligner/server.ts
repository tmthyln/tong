/**
 * The word aligner as an HTTP service (README.md; the Worker's side is server/containers/aligner.ts): the browser's
 * pipeline (src/aligner) on native ONNX Runtime, so drafts can be aligned with no page open.
 *
 *   GET  /health  -> 200 once the model is loaded (the port opens only then)
 *   POST /align   { src, tgt, srcLang?, tgtLang? } -> TextAlignment (src/aligner/protocol.ts)
 *
 * A passage is ~10 independent prompts. They run side by side in WORKERS threads, each with its own single-threaded
 * session: threads inside one session take more time and CPU for the same result (README.md), and CPU is what is billed.
 *
 * The model comes from MODEL_URL (the Worker answers from R2: the same versioned files the browser gets) or, without it,
 * from MODEL_DIR.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline as pipe } from 'node:stream/promises'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'
import * as ort from 'onnxruntime-node'
import type { AlignerConfig } from '../src/aligner/config'
import type { HeadRow } from '../src/aligner/decode'
import { createOrtBackend } from '../src/aligner/ort-backend'
import { alignText, type AlignerBackend } from '../src/aligner/pipeline'
import type { Prompt } from '../src/aligner/prompt'
import { loadTokenizer } from '../src/aligner/tokenizer'

const MODEL_DIR = process.env.MODEL_DIR ?? '/model'
const PORT = Number(process.env.PORT ?? 8080)
const WORKERS = Number(process.env.WORKERS ?? availableParallelism())
const MAX_BODY = 400_000

const MODEL_FILES = ['aligner.json', 'encoder.onnx', 'head.onnx', 'tokenizer.json', 'tokenizer_config.json', 'vocab_map.bin']

async function download(from: string) {
  mkdirSync(MODEL_DIR, { recursive: true })
  await Promise.all(MODEL_FILES.map(async (f) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(`${from}/${f}`)
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        await pipe(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(join(MODEL_DIR, f)))
        return
      } catch (e) {
        if (attempt === 4) throw new Error(`${from}/${f}: ${String(e)}`)
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt))
      }
    }
  }))
}

const started = performance.now()
if (isMainThread && process.env.MODEL_URL) await download(process.env.MODEL_URL)
const downloadMs = Math.round(performance.now() - started)

const read = (f: string) => readFileSync(join(MODEL_DIR, f))
const cfg = JSON.parse(read('aligner.json').toString('utf8')) as AlignerConfig

type Reply = { ready: true } | { id: number; rows: HeadRow[] } | { id: number; error: string }

/** A worker thread: encoder + head, one prompt at a time. */
async function runWorker() {
  const vocab = read('vocab_map.bin')
  const backend = await createOrtBackend(ort as unknown as Parameters<typeof createOrtBackend>[0], {
    encoder: join(MODEL_DIR, 'encoder.onnx'), head: join(MODEL_DIR, 'head.onnx'),
    vocabMap: new Int32Array(vocab.buffer.slice(vocab.byteOffset, vocab.byteOffset + vocab.byteLength)),
    config: cfg, tokenize: () => { throw new Error('prompts arrive tokenized') },
    executionProviders: ['cpu'], headExecutionProviders: ['cpu'], threads: Number(process.env.THREADS_PER_WORKER ?? 1),
  })
  const post = (m: Reply) => parentPort!.postMessage(m)
  parentPort!.on('message', ({ id, prompts }: { id: number; prompts: Prompt[] }) => {
    backend.run(prompts).then(
      // copies: the rows are views into ORT's output buffers
      (rows) => post({ id, rows: rows.map((r) => ({ ...r, pairLogits: r.pairLogits.slice(), spans: r.spans.slice(), valid: r.valid.slice(), nullLogits: r.nullLogits.slice() })) }),
      (e: unknown) => post({ id, error: String(e) }),
    )
  })
  post({ ready: true })
}

/** The pipeline's backend over a pool of worker threads. */
async function createPool(n: number): Promise<AlignerBackend> {
  const waiting = new Map<number, { resolve: (r: HeadRow[]) => void; reject: (e: Error) => void }>()
  const idle: Worker[] = [], queue: Array<{ id: number; prompts: Prompt[] }> = []
  const pump = () => {
    while (idle.length && queue.length) idle.pop()!.postMessage(queue.shift()!)
  }
  await Promise.all(Array.from({ length: n }, () => new Promise<void>((resolve) => {
    const w = new Worker(new URL(import.meta.url))
    // a lost worker would leave its prompt waiting for ever: stop, and let the platform start a fresh instance
    w.on('error', (e) => { console.error(e); process.exit(1) })
    w.on('message', (m: Reply) => {
      idle.push(w)
      if ('ready' in m) resolve()
      else {
        const p = waiting.get(m.id)!
        waiting.delete(m.id)
        if ('rows' in m) p.resolve(m.rows)
        else p.reject(new Error(m.error))
      }
      pump()
    })
  })))
  let nextId = 0
  return {
    concurrency: n,
    tokenize: loadTokenizer(read('tokenizer.json').toString('utf8'), read('tokenizer_config.json').toString('utf8')),
    run: (prompts) => new Promise((resolve, reject) => {
      const id = nextId++
      waiting.set(id, { resolve, reject })
      queue.push({ id, prompts })
      pump()
    }),
  }
}

async function serve() {
  const t0 = performance.now()
  const backend = await createPool(WORKERS)
  const loadMs = Math.round(performance.now() - t0)

  const body = async (req: IncomingMessage) => {
    const parts: Buffer[] = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > MAX_BODY) throw new RangeError('request too large')
      parts.push(c as Buffer)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as { src?: unknown; tgt?: unknown; srcLang?: string; tgtLang?: string }
  }
  const json = (res: ServerResponse, status: number, x: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x))
  }

  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn)
    queue = p.catch(() => {})
    return p
  }

  createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { model: `${cfg.model}-${cfg.variant}`, workers: WORKERS, downloadMs, loadMs, icu: process.versions.icu })
      if (req.method !== 'POST' || req.url !== '/align') return json(res, 404, { error: 'Not found' })
      let b
      try {
        b = await body(req)
      } catch (e) {
        return json(res, e instanceof RangeError ? 413 : 400, { error: 'Bad request' })
      }
      const { src, tgt, srcLang = 'zh', tgtLang = 'en' } = b
      if (typeof src !== 'string' || typeof tgt !== 'string') return json(res, 400, { error: 'src and tgt are required' })
      const t = performance.now()
      const cpu = process.cpuUsage()
      const r = await inTurn(() => alignText(cfg, backend, { src, tgt, srcLang, tgtLang }))
      const used = process.cpuUsage(cpu)
      json(res, 200, { ...r, device: 'cpu', ms: Math.round(performance.now() - t), cpuMs: Math.round((used.user + used.system) / 1000) })
    })().catch((e: unknown) => {
      console.error(e)
      if (!res.headersSent) json(res, 500, { error: String(e) })
    })
  }).listen(PORT, '0.0.0.0', () => console.log(`aligner ${cfg.model}-${cfg.variant} on ${PORT}: downloaded in ${downloadMs} ms, loaded in ${loadMs} ms, ${WORKERS} workers`))
}

await (isMainThread ? serve() : runWorker())
