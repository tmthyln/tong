/**
 * DOM side of the alignment view: char offsets in an element's textContent ↔ DOM ranges and pointer positions.
 * Highlighting uses the CSS Custom Highlight API, so the rendered chunk HTML (v-html) is never mutated.
 */

function textNodes(root: Node): Text[] {
  const out: Text[] = []
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text)
  return out
}

/** Range covering textContent offsets [start, end) of `root`, or null if out of bounds. */
export function rangeFor(root: Node, start: number, end: number): Range | null {
  let pos = 0
  let r: Range | null = null
  for (const t of textNodes(root)) {
    const len = t.data.length
    if (!r && start < pos + len) {
      r = document.createRange()
      r.setStart(t, start - pos)
    }
    if (r && end <= pos + len) {
      r.setEnd(t, end - pos)
      return r
    }
    pos += len
  }
  return null
}

/** textContent offset of the caret position under (x, y) inside `root`, or null. */
export function offsetAtPoint(root: Node, x: number, y: number): number | null {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  let node: Node | null = null
  let offset = 0
  const p = d.caretPositionFromPoint?.(x, y)
  if (p) {
    node = p.offsetNode
    offset = p.offset
  } else {
    const r = d.caretRangeFromPoint?.(x, y)
    if (r) {
      node = r.startContainer
      offset = r.startOffset
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) return null
  let pos = 0
  for (const t of textNodes(root)) {
    if (t === node) return pos + offset
    pos += t.data.length
  }
  return null
}

/**
 * Index of the word under textContent offset `off`. The caret sits *between* characters, so the character after it
 * (or, at a word's end, the one before) decides; null between words.
 */
export function wordAtOffset(words: ReadonlyArray<readonly [number, number]>, off: number): number | null {
  let hit: number | null = null
  words.forEach(([s, e], i) => {
    if (s <= off && off < e) hit = i
    else if (hit == null && off === e) hit = i
  })
  return hit
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

type HighlightRegistry = Map<string, unknown>
type HighlightCtor = new (...ranges: Range[]) => unknown

/** Set (or clear, with no ranges) a named CSS highlight; no-op where the Highlight API is missing. */
export function setHighlight(name: string, ranges: Range[]) {
  const reg = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights
  const H = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight
  if (!reg || !H) return
  if (ranges.length) reg.set(name, new H(...ranges))
  else reg.delete(name)
}
