/** Selection → aligned counterparts (pure; DOM glue in useAlignmentView). */

type Span = readonly [number, number]
type Link = readonly [number, number, number?]

/** Indices of the words overlapping the char range [start, end). */
export function wordsInRange(words: readonly Span[], start: number, end: number): number[] {
  const out: number[] = []
  words.forEach(([s, e], i) => {
    if (s < end && e > start) out.push(i)
  })
  return out
}

/**
 * Words on the other side linked to any of `selected` (on side `from`), merged into runs of consecutive word indices
 * (returned as inclusive [first, last] index pairs), so a selected phrase lights up its counterpart as whole stretches.
 */
export function counterpartRuns(links: readonly Link[], from: 'src' | 'tgt', selected: readonly number[]): Array<[number, number]> {
  const sel = new Set(selected)
  const hits = [...new Set(links.filter((l) => sel.has(from === 'src' ? l[0] : l[1])).map((l) => (from === 'src' ? l[1] : l[0])))]
    .sort((a, b) => a - b)
  const runs: Array<[number, number]> = []
  for (const k of hits) {
    const last = runs.at(-1)
    if (last && k === last[1] + 1) last[1] = k
    else runs.push([k, k])
  }
  return runs
}
