/**
 * The wiki's inline Markdown dialect, shared by the parser (Worker) and the
 * renderer (client): [[label]] / [[label|display]] wikilinks, [E3] / [U1]
 * citation markers, **bold** and *italic*.
 */

export const CITATION_RE = /\[((?:E|U)\d+)\]/g
export const WIKILINK_RE = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g

export type InlineToken =
  | { kind: 'text'; text: string; bold: boolean; italic: boolean }
  | { kind: 'link'; label: string; display: string; bold: boolean; italic: boolean }
  | { kind: 'cite'; id: string }

const SPLIT_RE = /(\[\[[^\]\n]+?\]\]|\[(?:E|U)\d+\]|\*\*|\*)/

export function tokenizeInline(md: string): InlineToken[] {
  const out: InlineToken[] = []
  let bold = false
  let italic = false
  for (const part of md.split(SPLIT_RE)) {
    if (!part) continue
    if (part === '**') bold = !bold
    else if (part === '*') italic = !italic
    else if (part.startsWith('[[')) {
      const inner = part.slice(2, -2)
      const bar = inner.indexOf('|')
      const label = (bar >= 0 ? inner.slice(0, bar) : inner).trim()
      const display = (bar >= 0 ? inner.slice(bar + 1) : inner).trim()
      out.push({ kind: 'link', label, display, bold, italic })
    } else if (/^\[(?:E|U)\d+\]$/.test(part)) out.push({ kind: 'cite', id: part.slice(1, -1) })
    else {
      const prev = out[out.length - 1]
      if (prev?.kind === 'text' && prev.bold === bold && prev.italic === italic) prev.text += part
      else out.push({ kind: 'text', text: part, bold, italic })
    }
  }
  return out
}

/** Plain text of a sentence: links → display text, citations removed, emphasis stripped. */
export function plainText(md: string): string {
  return md
    .replace(WIKILINK_RE, (_, l, d) => (d ?? l).trim())
    .replace(CITATION_RE, '')
    .replace(/\*\*|\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
