/**
 * A proposed revision of a passage (an agent suggestion, a stream to merge) shown as tracked changes against the text in
 * the editor: word-level hunks, each accepted or rejected on its own.
 */
import { diffWordsWithSpace } from 'diff'

export interface Hunk {
  /** Range of the passage's current text it replaces (from === to: a pure insertion). */
  from: number
  to: number
  deleted: string
  insert: string
  /** Stable while other hunks are decided and the passage is edited: the change and where it falls in the proposed text. */
  key: string
}

/**
 * Below this share of unchanged text the two versions are different translations, not an edit of one another: word
 * hunks taken one at a time would splice them into nonsense, so the proposal is one whole-passage replacement.
 */
export const MIN_SHARED_FOR_HUNKS = 0.3
/** Short passages are always edited hunk by hunk (a few words share little text even in a small edit). */
const MIN_SIZE_FOR_WHOLE = 60

/** Hunks turning `current` into `proposed`; changes separated only by whitespace are one hunk. */
export function proposalHunks(current: string, proposed: string): Hunk[] {
  if (current === proposed) return []
  const parts = diffWordsWithSpace(current, proposed)
  const shared = parts.filter((p) => !p.added && !p.removed && /\S/.test(p.value)).reduce((n, p) => n + p.value.length, 0)
  const size = Math.max(current.replace(/\s+/g, '').length, proposed.replace(/\s+/g, '').length)
  if (current.trim() && size >= MIN_SIZE_FOR_WHOLE && shared / size < MIN_SHARED_FOR_HUNKS) {
    return [{ from: 0, to: current.length, deleted: current, insert: proposed, key: `whole\u0000${proposed}` }]
  }
  /** `at`: where the hunk's text falls in `proposed`, which no decision or edit moves. */
  const raw: Array<{ from: number; to: number; insert: string; at: number }> = []
  let pos = 0
  let at = 0
  for (const part of parts) {
    if (part.added) {
      const last = raw[raw.length - 1]
      if (last && last.to === pos) last.insert += part.value
      else raw.push({ from: pos, to: pos, insert: part.value, at })
      at += part.value.length
    } else if (part.removed) {
      const last = raw[raw.length - 1]
      if (last && last.to === pos && last.insert === '') last.to = pos + part.value.length
      else if (last && last.to === pos) {
        // added then removed at the same place: fold into one replacement
        last.to = pos + part.value.length
      } else raw.push({ from: pos, to: pos + part.value.length, insert: '', at })
      pos += part.value.length
    } else {
      pos += part.value.length
      at += part.value.length
    }
  }
  // merge hunks whose gap is whitespace only (“scaled the” → “climbed up the” reads as one change)
  const merged: typeof raw = []
  for (const h of raw) {
    const last = merged[merged.length - 1]
    if (last && /^\s*$/.test(current.slice(last.to, h.from))) {
      last.insert += current.slice(last.to, h.from) + h.insert
      last.to = h.to
    } else merged.push({ ...h })
  }
  // whitespace-only changes (a model re-flowing paragraphs) are not changes worth reviewing
  return merged.filter((h) => /\S/.test(current.slice(h.from, h.to)) || /\S/.test(h.insert)).map((h) => {
    const deleted = current.slice(h.from, h.to)
    return { from: h.from, to: h.to, insert: h.insert, deleted, key: `${deleted}\u0000${h.insert}\u0000${h.at}` }
  })
}

/** `current` with the given hunks (of `proposalHunks(current, …)`) applied. */
export function applyHunks(current: string, hunks: readonly Hunk[]): string {
  let out = current
  for (const h of [...hunks].sort((a, b) => b.from - a.from)) out = out.slice(0, h.from) + h.insert + out.slice(h.to)
  return out
}
