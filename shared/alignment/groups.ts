/**
 * Classification units from the aligner's links: aligned groups = connected components of the bipartite link graph
 * (many-to-many, possibly non-contiguous); unaligned spans = maximal runs of consecutive unlinked words on one side,
 * with punctuation split off into its own spans (so "，" next to an omitted phrase stays a function span).
 */
import { isPunct } from './lexicon'
import type { Link } from './types'

export interface RawGroup {
  src: number[]
  tgt: number[]
}

export function buildGroups(nSrc: number, nTgt: number, links: readonly Link[], srcTokens: readonly string[], tgtTokens: readonly string[]): RawGroup[] {
  // union-find over src nodes [0, nSrc) and tgt nodes [nSrc, nSrc + nTgt)
  const parent = Array.from({ length: nSrc + nTgt }, (_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!
      x = parent[x]!
    }
    return x
  }
  const linkedS = new Set<number>(), linkedT = new Set<number>()
  for (const [i, j] of links) {
    if (i < 0 || i >= nSrc || j < 0 || j >= nTgt) continue
    linkedS.add(i)
    linkedT.add(j)
    const a = find(i), b = find(nSrc + j)
    if (a !== b) parent[a] = b
  }
  const comps = new Map<number, RawGroup>()
  for (const i of linkedS) {
    const r = find(i)
    if (!comps.has(r)) comps.set(r, { src: [], tgt: [] })
    comps.get(r)!.src.push(i)
  }
  for (const j of linkedT) {
    const r = find(nSrc + j)
    if (!comps.has(r)) comps.set(r, { src: [], tgt: [] })
    comps.get(r)!.tgt.push(j)
  }
  const aligned = [...comps.values()].map((g) => ({ src: g.src.sort((a, b) => a - b), tgt: g.tgt.sort((a, b) => a - b) }))
  aligned.sort((a, b) => a.src[0]! - b.src[0]!)

  const spans = (n: number, linked: Set<number>, toks: readonly string[], side: 'src' | 'tgt'): RawGroup[] => {
    const out: RawGroup[] = []
    let run: number[] = []
    const flush = () => {
      if (run.length) out.push(side === 'src' ? { src: run, tgt: [] } : { src: [], tgt: run })
      run = []
    }
    for (let k = 0; k < n; k++) {
      if (linked.has(k)) {
        flush()
        continue
      }
      if (isPunct(toks[k] ?? '')) {
        flush()
        run = [k]
        flush()
        continue
      }
      run.push(k)
    }
    flush()
    return out
  }
  return [...aligned, ...spans(nSrc, linkedS, srcTokens, 'src'), ...spans(nTgt, linkedT, tgtTokens, 'tgt')]
}
