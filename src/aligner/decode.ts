/**
 * Head output → spans → word-level score matrices → links.
 *
 * Mirrors `gliner2/models/boundary/engine.py` (`_group_scored_candidates`, `_decode_entities`), `gliner2/inference/overlap.py`
 * (nested policy), and the research repo's `xla.gliner_align._to_alignment` / `xla.decode.decode` ('soft', dedup).
 */
import type { Word } from './words'

/** One prompt's head outputs: Q queries × C pool candidates. */
export interface HeadRow {
  q: number
  c: number
  pairLogits: Float32Array // [Q*C]
  spans: BigInt64Array | Int32Array | number[] // [C*2], half-open word spans
  valid: Uint8Array | boolean[] // [C]
  nullLogits: Float32Array // [Q]
}

export interface ScoredSpan {
  score: number
  start: number // word index, inclusive
  end: number   // exclusive
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

/** Per query: the spans above threshold (unless the query abstains), resolved with the `nested` overlap policy. */
export function querySpans(row: HeadRow, opts: { threshold: number; temperature: number; abstention: number }): ScoredSpan[][] {
  const out: ScoredSpan[][] = []
  for (let qi = 0; qi < row.q; qi++) {
    if (sigmoid(row.nullLogits[qi]!) > opts.abstention) {
      out.push([])
      continue
    }
    const kept: Array<ScoredSpan & { index: number }> = []
    for (let ci = 0; ci < row.c; ci++) {
      if (!row.valid[ci]) continue
      // torch computes sigmoid in float32; round so threshold ties break the same way
      const p = Math.fround(sigmoid(row.pairLogits[qi * row.c + ci]! / opts.temperature))
      if (p >= opts.threshold) {
        kept.push({ score: p, start: Number(row.spans[2 * ci]), end: Number(row.spans[2 * ci + 1]), index: kept.length })
      }
    }
    out.push(resolveNested(kept))
  }
  return out
}

/** `resolve_overlaps(..., 'nested')`: rank by (-score, start, end, index), drop duplicate boundaries, reject crossings. */
export function resolveNested<T extends ScoredSpan & { index: number }>(items: T[]): ScoredSpan[] {
  const ranked = [...items].sort((a, b) => b.score - a.score || a.start - b.start || a.end - b.end || a.index - b.index)
  const seen = new Set<string>()
  const kept: ScoredSpan[] = []
  for (const it of ranked) {
    const key = `${it.start}:${it.end}`
    if (seen.has(key)) continue
    seen.add(key)
    const crossing = kept.some((k) => {
      const overlaps = it.start < k.end && k.start < it.end
      const contains = (it.start <= k.start && k.end <= it.end) || (k.start <= it.start && it.end <= k.end)
      return overlaps && !contains
    })
    if (!crossing) kept.push({ score: it.score, start: it.start, end: it.end })
  }
  return kept
}

/**
 * Accumulate one prompt's spans into the n_query × n_doc matrix (row-major Float32Array).
 * `textWords` are the model's words (offsets into the doc text); `docOffsets` the caller's words in the same text, which
 * start at doc word `docStart`. A span counts for every doc word it overlaps (max confidence).
 */
export function accumulate(
  M: Float32Array, nDoc: number,
  spans: ScoredSpan[][], queryRows: readonly number[],
  textWords: readonly Word[], docOffsets: ReadonlyArray<[number, number]>, docStart: number,
) {
  spans.forEach((list, qi) => {
    const row = queryRows[qi]!
    for (const s of list) {
      if (!(s.start >= 0 && s.start < s.end && s.end <= textWords.length)) continue
      const cs = textWords[s.start]!.start
      const ce = textWords[s.end - 1]!.end
      docOffsets.forEach(([ws, we], j) => {
        if (ws < ce && we > cs) {
          const k = row * nDoc + docStart + j
          if (s.score > M[k]!) M[k] = s.score
        }
      })
    }
  })
}

export type Link = [number, number]

/**
 * 'soft' decoding: intersection at tau ∪ union at tau_hi, then repeated-word dedup. F and B are both n_src × n_tgt
 * (F from source labels, B from target labels, transposed).
 */
export function decodeLinks(
  F: Float32Array, B: Float32Array, nSrc: number, nTgt: number,
  opts: { tau: number; tauHi: number; dedup: boolean }, srcTokens: readonly string[], tgtTokens: readonly string[],
): Link[] {
  const M: boolean[][] = []
  for (let i = 0; i < nSrc; i++) {
    const row: boolean[] = []
    for (let j = 0; j < nTgt; j++) {
      const f = F[i * nTgt + j]!, b = B[i * nTgt + j]!
      row.push(Math.min(f, b) > opts.tau || Math.max(f, b) > opts.tauHi)
    }
    M.push(row)
  }
  if (opts.dedup) resolveRepeats(M, srcTokens, tgtTokens)
  const links: Link[] = []
  for (let i = 0; i < nSrc; i++) for (let j = 0; j < nTgt; j++) if (M[i]![j]) links.push([i, j])
  return links
}

/**
 * `xla.decode.resolve_repeats`: k occurrences of a word that all link to exactly k same-surface columns are paired
 * monotonically instead of all-to-all. Applied for rows (source) and then columns (target). Mutates M.
 */
export function resolveRepeats(M: boolean[][], src: readonly string[], tgt: readonly string[]) {
  const nS = src.length, nT = tgt.length
  for (const axis of [0, 1] as const) {
    const a = axis === 0 ? src : tgt
    const b = axis === 0 ? tgt : src
    const get = (i: number, j: number) => (axis === 0 ? M[i]![j]! : M[j]![i]!)
    const set = (i: number, j: number, v: boolean) => { if (axis === 0) M[i]![j] = v; else M[j]![i] = v }
    const groups = new Map<string, number[]>()
    a.forEach((w, i) => {
      const k = w.toLowerCase()
      groups.set(k, [...(groups.get(k) ?? []), i])
    })
    for (const rows of groups.values()) {
      if (rows.length < 2) continue
      const shared: number[] = []
      for (let j = 0; j < (axis === 0 ? nT : nS); j++) if (rows.every((i) => get(i, j))) shared.push(j)
      const bySurface = new Map<string, number[]>()
      for (const j of shared) {
        const k = b[j]!.toLowerCase()
        bySurface.set(k, [...(bySurface.get(k) ?? []), j])
      }
      for (const cols of bySurface.values()) {
        if (cols.length !== rows.length) continue
        for (const i of rows) for (const j of cols) set(i, j, false)
        const rs = [...rows].sort((x, y) => x - y), cs = [...cols].sort((x, y) => x - y)
        rs.forEach((i, n) => set(i, cs[n]!, true))
      }
    }
  }
}
