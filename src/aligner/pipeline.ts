/**
 * Two-direction alignment of a source/target word sequence pair, independent of the inference backend
 * (= `export_tong.py` reference pipeline in the research repo).
 */
import type { AlignerConfig } from './config'
import { accumulate, decodeLinks, querySpans, type HeadRow, type Link } from './decode'
import { makeLabels } from './labels'
import { buildPrompt, type Prompt, type TokenizeFn } from './prompt'
import { sentenceEnds, windowFor } from './windows'
import type { TextAlignment } from './protocol'
import { joinWords, segmentWords } from './words'

export interface AlignerBackend {
  tokenize: TokenizeFn
  /** Encoder + head over a batch of prompts; one HeadRow per prompt, in order. */
  run(prompts: Prompt[]): Promise<HeadRow[]>
  /** Batches it can work on at once (default 1). */
  concurrency?: number
}

/** One encoder prompt of a direction: label group [queryStart, queryEnd) against doc words [docStart, docEnd). */
export interface Job {
  queryStart: number
  queryEnd: number
  docStart: number
  docEnd: number
  labels: string[]
  prompt: Prompt
  docOffsets: Array<[number, number]>
}

export function planDirection(
  cfg: AlignerConfig, query: readonly string[], doc: readonly string[], tokenize: TokenizeFn,
): Job[] {
  if (cfg.max_positions != null) throw new Error('aligner: encoders with a position limit (XLM-R) are not supported')
  const labels = makeLabels(query, cfg.label_style)
  const ends = sentenceEnds(doc)
  const jobs: Job[] = []
  for (let a = 0; a < query.length; a += cfg.chunk) {
    const b = Math.min(query.length, a + cfg.chunk)
    const [lo, hi] = windowFor(a, b, query.length, doc.length, ends, cfg.window_cap)
    const { text, offsets } = joinWords(doc.slice(lo, hi))
    const group = labels.slice(a, b)
    jobs.push({ queryStart: a, queryEnd: b, docStart: lo, docEnd: hi, labels: group,
      prompt: buildPrompt(group, text, tokenize), docOffsets: offsets })
  }
  return jobs
}

export interface AlignmentResult {
  /** n_src × n_tgt, row-major: forward (source labels) and backward (target labels) confidences. */
  F: Float32Array
  B: Float32Array
  links: Link[]
  prompts: number
}

export async function alignWords(
  cfg: AlignerConfig, backend: AlignerBackend, src: readonly string[], tgt: readonly string[], batchSize = 1,
): Promise<AlignmentResult> {
  const nS = src.length, nT = tgt.length
  const F = new Float32Array(nS * nT)
  const Bt = new Float32Array(nT * nS) // target × source, transposed at the end
  if (nS === 0 || nT === 0) return { F, B: new Float32Array(nS * nT), links: [], prompts: 0 }
  const jobs = [
    ...planDirection(cfg, src, tgt, backend.tokenize).map((j) => ({ j, M: F, nDoc: nT })),
    ...planDirection(cfg, tgt, src, backend.tokenize).map((j) => ({ j, M: Bt, nDoc: nS })),
  ]
  const opts = { threshold: cfg.threshold, temperature: cfg.pair_temperature, abstention: cfg.abstention_threshold }
  let next = 0
  const work = async () => {
    while (next < jobs.length) {
      const batch = jobs.slice(next, (next += batchSize))
      collect(batch, await backend.run(batch.map((x) => x.j.prompt)))
    }
  }
  // the matrices keep the best score per cell, so the order batches finish in does not matter
  function collect(batch: typeof jobs, rows: HeadRow[]) {
    batch.forEach(({ j, M, nDoc }, k) => {
      const queryRows = Array.from({ length: j.queryEnd - j.queryStart }, (_, n) => j.queryStart + n)
      accumulate(M, nDoc, querySpans(rows[k]!, opts), queryRows, j.prompt.textWords, j.docOffsets, j.docStart)
    })
  }
  await Promise.all(Array.from({ length: backend.concurrency ?? 1 }, work))
  const B = new Float32Array(nS * nT)
  for (let t = 0; t < nT; t++) for (let s = 0; s < nS; s++) B[s * nT + t] = Bt[t * nS + s]!
  const links = decodeLinks(F, B, nS, nT, { tau: cfg.tau, tauHi: cfg.tau_hi, dedup: cfg.dedup }, src, tgt)
  return { F, B, links, prompts: jobs.length }
}

/** Segment and align a text pair, in the form alignments are stored in. */
export async function alignText(
  cfg: AlignerConfig, backend: AlignerBackend, t: { src: string; tgt: string; srcLang: string; tgtLang: string }, batchSize = 1,
): Promise<TextAlignment> {
  const src = segmentWords(t.src, t.srcLang), tgt = segmentWords(t.tgt, t.tgtLang)
  const r = await alignWords(cfg, backend, src.map((w) => w.text), tgt.map((w) => w.text), batchSize)
  const nT = tgt.length
  return {
    model: `${cfg.model}-${cfg.variant}`,
    srcWords: src.map((w) => [w.start, w.end]),
    tgtWords: tgt.map((w) => [w.start, w.end]),
    links: r.links.map(([i, j]) => [i, j, Math.round(Math.max(r.F[i * nT + j]!, r.B[i * nT + j]!) * 1000) / 1000]),
    prompts: r.prompts,
  }
}
