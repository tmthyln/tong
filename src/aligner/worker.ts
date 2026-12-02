/**
 * Word-aligner Web Worker: downloads the model bundle once (Cache Storage), runs encoder + head on onnxruntime-web
 * (WebGPU when an adapter exists, else multi-threaded WASM when cross-origin isolated), and aligns text pairs on request.
 */
import { MODEL_PATH, ORT_PATH, type AlignerConfig } from './config'
import { createOrtBackend, type OrtBackend } from './ort-backend'
import { alignWords } from './pipeline'
import { loadTokenizer } from './tokenizer'
import type { AlignRequest, WorkerMessage, WorkerReply } from './protocol'
import { segmentWords } from './words'

const ctx = self as unknown as { postMessage(m: WorkerReply): void; onmessage: ((e: MessageEvent<WorkerMessage>) => void) | null }
const FILES = `/api/aligner/files/${MODEL_PATH}`
const CACHE = 'tong-aligner'

let ready: Promise<{ cfg: AlignerConfig; backend: OrtBackend; device: 'webgpu' | 'wasm'; batch: number }> | null = null

/** Fetch through Cache Storage (the encoder is 170 MB; the HTTP cache may evict or skip it), reporting bytes. */
async function fetchCached(url: string, onBytes: (n: number) => void): Promise<ArrayBuffer> {
  const cache = await caches.open(CACHE).catch(() => null)
  const hit = await cache?.match(url)
  if (hit) {
    const buf = await hit.arrayBuffer()
    onBytes(buf.byteLength)
    return buf
  }
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`)
  const chunks: Uint8Array[] = []
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    onBytes(value.length)
  }
  const buf = await new Blob(chunks as BlobPart[]).arrayBuffer()
  await cache?.put(url, new Response(buf, { headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/octet-stream' } })).catch(() => {})
  return buf
}

async function hasWebGpu(): Promise<boolean> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu
  if (!gpu) return false
  try {
    return (await gpu.requestAdapter()) != null
  } catch {
    return false
  }
}

/**
 * Threads need SharedArrayBuffer, i.e. a cross-origin-isolated page (public/_headers, vite.config.ts). Some embedded
 * browsers never start WASM threads inside a worker (session creation hangs); the page then restarts this worker with
 * `threads: 1` (useAligner's watchdog).
 */
function init(requestedThreads?: number) {
  const threads = requestedThreads ?? (self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1)
  ready ??= (async () => {
    // Sizes are only known per response; the encoder dominates, so report against a fixed estimate refined as we go.
    let loaded = 0
    const expected = 195e6
    const progress = (n: number) => {
      loaded += n
      ctx.postMessage({ type: 'progress', loaded, total: Math.max(expected, loaded) })
    }
    const text = async (f: string) => new TextDecoder().decode(await fetchCached(`${FILES}/${f}`, progress))
    const cfg = JSON.parse(await text('aligner.json')) as AlignerConfig
    const [tokJson, tokCfg, vocab, head, encoder] = await Promise.all([
      text('tokenizer.json'), text('tokenizer_config.json'),
      fetchCached(`${FILES}/vocab_map.bin`, progress), fetchCached(`${FILES}/head.onnx`, progress),
      fetchCached(`${FILES}/encoder.onnx`, progress),
    ])
    ctx.postMessage({ type: 'loaded', threads })
    const device = (await hasWebGpu()) ? 'webgpu' : 'wasm'
    // The WebGPU build's CPU kernels lack GatherBlockQuantized (the q4e embedding); the plain WASM build has it.
    const ort = device === 'webgpu' ? await import('onnxruntime-web/webgpu') : await import('onnxruntime-web/wasm')
    ort.env.wasm.wasmPaths = `${self.location.origin}/api/aligner/files/${ORT_PATH}/`
    ort.env.wasm.numThreads = threads
    const tokenize = loadTokenizer(tokJson, tokCfg)
    const backend = await createOrtBackend(ort, {
      encoder: new Uint8Array(encoder), head: new Uint8Array(head), vocabMap: new Int32Array(vocab),
      config: cfg, tokenize, executionProviders: [device],
    })
    // Batching only pays off on the GPU; on WASM padding is wasted work.
    return { cfg, backend, device, batch: device === 'webgpu' ? 4 : 1 }
  })()
  return ready
}

async function align(req: AlignRequest) {
  const { cfg, backend, device, batch } = await init()
  const t0 = performance.now()
  const src = segmentWords(req.src, req.srcLang)
  const tgt = segmentWords(req.tgt, req.tgtLang)
  const r = await alignWords(cfg, backend, src.map((w) => w.text), tgt.map((w) => w.text), batch)
  const nT = tgt.length
  ctx.postMessage({
    type: 'result', id: req.id,
    result: {
      model: `${cfg.model}-${cfg.variant}`,
      srcWords: src.map((w) => [w.start, w.end]),
      tgtWords: tgt.map((w) => [w.start, w.end]),
      links: r.links.map(([i, j]) => [i, j, Math.round(Math.max(r.F[i * nT + j]!, r.B[i * nT + j]!) * 1000) / 1000]),
      device, prompts: r.prompts, ms: Math.round(performance.now() - t0),
    },
  })
}

ctx.onmessage = (e) => {
  const m = e.data
  if (m.type === 'init') {
    init(m.threads).then(
      ({ device }) => ctx.postMessage({ type: 'ready', device }),
      (err: unknown) => ctx.postMessage({ type: 'error', message: String(err) }),
    )
  } else if (m.type === 'align') {
    align(m).catch((err: unknown) => ctx.postMessage({ type: 'error', id: m.id, message: String(err) }))
  }
}
