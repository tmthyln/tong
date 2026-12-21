/**
 * Encoder + head on onnxruntime-web. Prompts in a batch are right-padded (pad id, mask 0); the head ignores padded words
 * and queries (checked in the research repo's export_head.py).
 */
import type * as OrtNs from 'onnxruntime-web'
import type { AlignerConfig } from './config'
import type { HeadRow } from './decode'
import type { AlignerBackend } from './pipeline'
import type { Prompt, TokenizeFn } from './prompt'

type Ort = Pick<typeof OrtNs, 'InferenceSession' | 'Tensor'>

export interface OrtBackendOptions {
  encoder: Uint8Array | string   // model bytes or URL
  head: Uint8Array | string
  vocabMap: Int32Array           // original id -> pruned id
  config: AlignerConfig
  tokenize: TokenizeFn
  executionProviders: string[]   // e.g. ['webgpu'] or ['wasm']; ['cpu'] on onnxruntime-node
  headExecutionProviders?: string[]
  threads?: number               // onnxruntime-node only (the web builds take theirs from ort.env)
}

export interface OrtBackend extends AlignerBackend {
  release(): Promise<void>
}

export async function createOrtBackend(ort: Ort, o: OrtBackendOptions): Promise<OrtBackend> {
  const opts = { executionProviders: o.executionProviders, graphOptimizationLevel: 'all' as const, ...(o.threads ? { intraOpNumThreads: o.threads } : {}) }
  const create = (m: Uint8Array | string) =>
    typeof m === 'string' ? ort.InferenceSession.create(m, opts) : ort.InferenceSession.create(m, opts)
  const encoder = await create(o.encoder)
  // The head is small, top-k/scatter heavy: CPU (WASM) everywhere avoids GPU round trips per op.
  const head = await ort.InferenceSession.create(o.head as Uint8Array, { ...opts, executionProviders: o.headExecutionProviders ?? ['wasm'] })
  const { pad_id: padId, unk_id: unkId } = o.config
  const remap = (id: number) => (id >= 0 && id < o.vocabMap.length ? o.vocabMap[id]! : unkId)

  async function run(prompts: Prompt[]): Promise<HeadRow[]> {
    const b = prompts.length
    const t = Math.max(...prompts.map((p) => p.ids.length))
    const l = Math.max(1, ...prompts.map((p) => p.wordIdx.length))
    const q = Math.max(1, ...prompts.map((p) => p.queryIdx.length))
    const ids = new BigInt64Array(b * t).fill(BigInt(padId))
    const mask = new BigInt64Array(b * t)
    const wIdx = new BigInt64Array(b * l), wMask = new BigInt64Array(b * l)
    const qIdx = new BigInt64Array(b * q), qMask = new BigInt64Array(b * q)
    prompts.forEach((p, r) => {
      p.ids.forEach((id, i) => { ids[r * t + i] = BigInt(remap(id)); mask[r * t + i] = 1n })
      p.wordIdx.forEach((x, i) => { wIdx[r * l + i] = BigInt(x); wMask[r * l + i] = 1n })
      p.queryIdx.forEach((x, i) => { qIdx[r * q + i] = BigInt(x); qMask[r * q + i] = 1n })
    })
    const enc = await encoder.run({
      input_ids: new ort.Tensor('int64', ids, [b, t]),
      attention_mask: new ort.Tensor('int64', mask, [b, t]),
    })
    const hiddenT = enc.last_hidden_state!
    // Read back to CPU (a GPU-resident output would otherwise have to be downloaded by the head session anyway).
    const hidden = new ort.Tensor('float32', (await hiddenT.getData()) as Float32Array, hiddenT.dims)
    const out = await head.run({
      hidden,
      word_idx: new ort.Tensor('int64', wIdx, [b, l]), word_mask: new ort.Tensor('int64', wMask, [b, l]),
      query_idx: new ort.Tensor('int64', qIdx, [b, q]), query_mask: new ort.Tensor('int64', qMask, [b, q]),
    })
    hiddenT.dispose()
    const pl = out.pair_logits!, sp = out.spans!, sv = out.span_valid!, nl = out.null_logits!
    const c = pl.dims[2]!
    const plD = pl.data as Float32Array, spD = sp.data as BigInt64Array, svD = sv.data as Uint8Array, nlD = nl.data as Float32Array
    return prompts.map((p, r) => {
      const qn = p.queryIdx.length
      return {
        q: qn, c,
        pairLogits: plD.subarray(r * q * c, r * q * c + qn * c),
        spans: spD.subarray(r * c * 2, (r + 1) * c * 2),
        valid: svD.subarray(r * c, (r + 1) * c),
        nullLogits: nlD.subarray(r * q, r * q + qn),
      }
    })
  }

  return {
    tokenize: o.tokenize,
    run,
    async release() {
      await encoder.release()
      await head.release()
    },
  }
}
