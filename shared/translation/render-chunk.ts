/**
 * A source passage as the document page renders it. Shared with the server, because alignments are tied to the rendered
 * text (its hash and character offsets): a span next to a character like `_` changes how the Markdown around it reads, so
 * both sides must insert the same spans.
 */
import { marked } from 'marked'

/** An entity mention, by its position in the Markdown. Mentions must not overlap. */
export interface MentionSpan {
  start: number
  end: number
  id: number
  title: string
}

export function renderChunkHtml(content: string, mentions: readonly MentionSpan[]): string {
  // from the end, so earlier positions stay valid
  for (const m of [...mentions].sort((a, b) => b.start - a.start)) {
    content = `${content.slice(0, m.start)}<span class="entity-underline" data-entity-id="${m.id}" title="${m.title.replace(/"/g, '&quot;')}">${content.slice(m.start, m.end)}</span>${content.slice(m.end)}`
  }
  return marked(content, { async: false })
}
