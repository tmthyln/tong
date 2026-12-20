/** A span of one passage's translation, in character offsets of the passage text. */
export interface PassageSpan { chunkId: number; from: number; to: number }

/**
 * What the alignment view needs from the translation editor: draw named mark layers over passage text, and map the
 * pointer and the selection back to passages.
 */
export interface DraftSurface {
  /**
   * Replace the named layer (`cm-<name>`). Marks already drawn in the passages listed in `retain` are kept, dimmed:
   * a passage edited since its alignment keeps its marks until it is aligned again.
   */
  setMarks(name: string, spans: readonly PassageSpan[], retain?: readonly number[]): void
  /** The passage's text in the editor. */
  text(chunkId: number): string | null
  /** The passage and offset under a viewport point, if it is over passage text. */
  hit(x: number, y: number): { chunkId: number; offset: number } | null
  /** The selection, when it is non-empty and inside one passage. */
  selection(): PassageSpan | null
  /** Viewport rectangle of a span (null when it is not rendered). */
  rect(span: PassageSpan): DOMRect | null
  /** Scroll a span to the middle of the screen. */
  reveal(span: PassageSpan): void
  contains(node: Node | null): boolean
}
