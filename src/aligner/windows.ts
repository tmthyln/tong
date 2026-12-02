/**
 * Position windows for long chunks (research repo `scripts/web/eval_long.py`, `window` mode).
 *
 * A label group covering query words [a, b) runs against the other side's words around the proportional position
 * [a·n_d/n_q, b·n_d/n_q), widened by 8 + half its width each way and snapped outward to sentence ends while the window
 * stays ≤ 1.5·cap. Sides with ≤ cap words are used whole. On 200–400-word zh-en chunks this beats whole-chunk prompts
 * (AER 5.4 vs 6.3 at 400 words) at a third of the cost.
 */

const SENTENCE_FINAL = new Set(['。', '！', '？', '!', '?', '.', '；', ';'])

/** Word indices e such that a sentence ends before word e; always includes 0 and n. */
export function sentenceEnds(tokens: readonly string[]): number[] {
  const out = new Set<number>([0, tokens.length])
  tokens.forEach((t, i) => {
    if (SENTENCE_FINAL.has(t)) out.add(i + 1)
  })
  return [...out].sort((x, y) => x - y)
}

export function windowFor(a: number, b: number, nQ: number, nD: number, ends: readonly number[], cap: number): [number, number] {
  if (nD <= cap) return [0, nD]
  let lo = (a * nD) / nQ
  let hi = (b * nD) / nQ
  const pad = 8 + 0.5 * (hi - lo)
  lo = Math.max(0, Math.floor(lo - pad))
  hi = Math.min(nD, Math.ceil(hi + pad))
  let lo2 = 0
  for (const e of ends) if (e <= lo) lo2 = Math.max(lo2, e)
  let hi2 = nD
  for (const e of ends) if (e >= hi) hi2 = Math.min(hi2, e)
  if (hi2 - lo2 <= 1.5 * cap) return [lo2, hi2]
  return [lo, hi]
}
