/**
 * chrF++ (Popović 2017; sacrebleu's CHRF with word_order=2) implemented over
 * per-example match statistics, so corpus scores pool across examples and
 * bootstrap intervals / paired comparisons resample examples — the same
 * machinery as the extraction harness's F1. Cross-checked against sacrebleu
 * 2.6 in metrics.test.ts; `score` also records sacrebleu's own corpus number.
 */
import { meanSd, paretoFrontier, type Interval, type PairedDelta } from '../extraction/metrics'

export { meanSd, paretoFrontier }
export type { Interval, PairedDelta }

export const CHAR_ORDER = 6
export const WORD_ORDER = 2
export const BETA = 2
const ORDERS = CHAR_ORDER + WORD_ORDER

/** [hyp, ref, match] counts for each of the 6 char + 2 word n-gram orders. */
export interface ChrfStats {
  hyp: number[]
  ref: number[]
  match: number[]
}

export const EMPTY_STATS: ChrfStats = { hyp: Array(ORDERS).fill(0), ref: Array(ORDERS).fill(0), match: Array(ORDERS).fill(0) }

const PUNCTS = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~')

/** sacrebleu's `_remove_punctuation`: split leading/trailing punctuation off words. */
export function chrfWords(sent: string): string[] {
  const out: string[] = []
  for (const w of sent.split(/\s+/).filter(Boolean)) {
    if (w.length === 1) out.push(w)
    else if (PUNCTS.has(w[w.length - 1])) out.push(w.slice(0, -1), w[w.length - 1])
    else if (PUNCTS.has(w[0])) out.push(w[0], w.slice(1))
    else out.push(w)
  }
  return out
}

function counts<T>(items: T[]): Map<T, number> {
  const m = new Map<T, number>()
  for (const x of items) m.set(x, (m.get(x) ?? 0) + 1)
  return m
}

function ngramCounters(text: string): Map<string, number>[] {
  const chars = [...text.replace(/\s+/g, '')]
  const out: Map<string, number>[] = []
  for (let n = 1; n <= CHAR_ORDER; n++) {
    const grams: string[] = []
    for (let i = 0; i + n <= chars.length; i++) grams.push(chars.slice(i, i + n).join(''))
    out.push(counts(grams))
  }
  const words = chrfWords(text)
  for (let n = 1; n <= WORD_ORDER; n++) {
    const grams: string[] = []
    for (let i = 0; i + n <= words.length; i++) grams.push(words.slice(i, i + n).join('\u0001'))
    out.push(counts(grams))
  }
  return out
}

export function chrfStats(hyp: string, ref: string): ChrfStats {
  const h = ngramCounters(hyp)
  const r = ngramCounters(ref)
  const stats: ChrfStats = { hyp: [], ref: [], match: [] }
  for (let i = 0; i < ORDERS; i++) {
    let nh = 0, nr = 0, nm = 0
    for (const c of h[i].values()) nh += c
    for (const c of r[i].values()) nr += c
    for (const [g, c] of h[i]) nm += Math.min(c, r[i].get(g) ?? 0)
    stats.hyp.push(nh)
    stats.ref.push(nr)
    stats.match.push(nm)
  }
  return stats
}

export function addStats(a: ChrfStats, b: ChrfStats): ChrfStats {
  return { hyp: a.hyp.map((x, i) => x + b.hyp[i]), ref: a.ref.map((x, i) => x + b.ref[i]), match: a.match.map((x, i) => x + b.match[i]) }
}

/** sacrebleu's effective-order chrF (eps_smoothing=False), 0–100. */
export function chrfScore(s: ChrfStats): number {
  const factor = BETA * BETA
  let prec = 0, rec = 0, eff = 0
  for (let i = 0; i < ORDERS; i++) {
    if (s.hyp[i] > 0 && s.ref[i] > 0) {
      prec += s.match[i] / s.hyp[i]
      rec += s.match[i] / s.ref[i]
      eff++
    }
  }
  if (eff === 0) return 0
  prec /= eff
  rec /= eff
  if (prec + rec === 0) return 0
  return (100 * (1 + factor) * prec * rec) / (factor * prec + rec)
}

export const pooledChrf = (xs: ChrfStats[], idx: number[]) => chrfScore(idx.reduce((acc, i) => addStats(acc, xs[i]), EMPTY_STATS))
export const pooledMean = (xs: number[], idx: number[]) => (idx.length ? idx.reduce((s, i) => s + xs[i], 0) / idx.length : 0)

// ------------------------------------------------------------------ noise

function mulberry(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]

/** 95% percentile bootstrap of a pooled statistic over examples. */
export function bootstrap(n: number, pool: (idx: number[]) => number, iters = 2000, seed = 1): Interval {
  if (n === 0) return { lo: 0, hi: 0 }
  const rand = mulberry(seed)
  const stats: number[] = []
  for (let b = 0; b < iters; b++) stats.push(pool(Array.from({ length: n }, () => Math.floor(rand() * n))))
  stats.sort((x, y) => x - y)
  return { lo: quantile(stats, 0.025), hi: quantile(stats, 0.975) }
}

/** Paired bootstrap of pool(a) − pool(b) over index-aligned examples. */
export function pairedBootstrap(n: number, poolA: (idx: number[]) => number, poolB: (idx: number[]) => number, iters = 2000, seed = 1): PairedDelta {
  const all = Array.from({ length: n }, (_, i) => i)
  const delta = poolA(all) - poolB(all)
  if (n === 0) return { delta, lo: 0, hi: 0, pBetter: 0 }
  const rand = mulberry(seed)
  const ds: number[] = []
  let wins = 0
  for (let it = 0; it < iters; it++) {
    const idx = Array.from({ length: n }, () => Math.floor(rand() * n))
    const d = poolA(idx) - poolB(idx)
    ds.push(d)
    if (d > 0) wins++
  }
  ds.sort((x, y) => x - y)
  return { delta, lo: quantile(ds, 0.025), hi: quantile(ds, 0.975), pBetter: wins / iters }
}
