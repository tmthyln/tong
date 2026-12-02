/** Query labels: one per word of the query side (`xla.gliner_align.GlinerAligner._labels`, describe=False). */

export type LabelStyle = 'ctx' | 'word'

/** Python's str.lower() and JS toLowerCase() agree on full Unicode lowercasing (both apply SpecialCasing). */
const lower = (s: string) => s.toLowerCase()

export function makeLabels(words: readonly string[], style: LabelStyle): string[] {
  // One counter map, shared by bare words (lowercased) and ctx labels, exactly as in the Python implementation.
  const seen = new Map<string, number>()
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const base = words[i]!
    const k = seen.get(lower(base)) ?? 0
    seen.set(lower(base), k + 1)
    if (style === 'ctx') {
      const prev = i > 0 ? words[i - 1]! : '^'
      const next = i + 1 < words.length ? words[i + 1]! : '$'
      let label = `${prev} ‹${base}› ${next}`
      const k2 = seen.get(label) ?? 0
      seen.set(label, k2 + 1)
      if (k2) label = `${label} (${k2 + 1})`
      out.push(label)
    } else {
      out.push(k === 0 ? base : `${base} (${k + 1})`)
    }
  }
  return out
}
