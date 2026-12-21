/**
 * The translation editor holds every passage of a document in one text, in passage order. Each passage starts with a
 * marker line `<!--seg:<chunkId>-->` (an HTML comment: markdown ends the previous paragraph there and renders nothing),
 * followed by the passage's own text:
 *
 *   <!--seg:12-->\nFirst passage…\n<!--seg:13-->\nSecond passage…
 *
 * Markers are never typed or deleted: `protectChanges` trims any edit that would touch one, so the boundaries (and the
 * chunk ids they carry) survive whatever the user selects, deletes or pastes.
 */
import type { ChangeSet, Text } from '@codemirror/state'

export const MARKER_RE = /^<!--seg:(\d+)-->$/
const MARKER_ANYWHERE = /<!--seg:\d+-->/g

export const markerFor = (chunkId: number) => `<!--seg:${chunkId}-->`

export interface Segment {
  chunkId: number
  /** Position of the passage in the document (0-based). */
  index: number
  /** The marker line (without its newline). */
  markerFrom: number
  markerTo: number
  /** The passage's own text: `doc.sliceString(from, to)`. */
  from: number
  to: number
}

/** Text as it may enter the editor: no marker look-alikes, `\n` line ends. */
export function sanitize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(MARKER_ANYWHERE, '')
}

export function buildDocText(passages: ReadonlyArray<{ chunkId: number; text: string }>): string {
  return passages.map((p) => `${markerFor(p.chunkId)}\n${sanitize(p.text)}`).join('\n')
}

export function parseSegments(doc: Text): Segment[] {
  const out: Segment[] = []
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    if (line.length < 12 || line.text.charCodeAt(0) !== 60 /* < */) continue
    const m = MARKER_RE.exec(line.text)
    if (!m) continue
    const prev = out[out.length - 1]
    if (prev) prev.to = Math.max(prev.from, line.from - 1)
    const from = Math.min(line.to + 1, doc.length)
    out.push({ chunkId: Number(m[1]), index: out.length, markerFrom: line.from, markerTo: line.to, from, to: doc.length })
  }
  return out
}

/**
 * `pos`, or the nearest passage text position when it falls on a marker (or before the first): the next passage's start
 * going forward, the previous passage's end going backward.
 */
export function caretInPassage(segs: readonly Segment[], pos: number, dir: 1 | -1 = 1): number {
  if (segmentAt(segs, pos)) return pos
  if (dir < 0) {
    for (let i = segs.length - 1; i >= 0; i--) if (segs[i]!.to < pos) return segs[i]!.to
  }
  const next = segs.find((s) => s.from > pos)
  return next ? next.from : segs.at(-1)?.to ?? pos
}

/** Whether two passage lists carry the same chunk ids in the same order. */
export function sameBoundaries(a: readonly Segment[], b: readonly Segment[]): boolean {
  return a.length === b.length && a.every((s, i) => s.chunkId === b[i]!.chunkId)
}

/** The passage containing `pos` (its text range, ends included). */
export function segmentAt(segments: readonly Segment[], pos: number): Segment | null {
  let lo = 0, hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = segments[mid]!
    if (pos < s.from) hi = mid - 1
    else if (pos > s.to) lo = mid + 1
    else return s
  }
  return null
}

export function segmentText(doc: Text, s: Segment): string {
  return doc.sliceString(s.from, s.to)
}

/**
 * Characters no edit may remove: each marker line with the newline before it (none for the first marker, which starts
 * the document) and the newline after it. Half-open `[from, to)` intervals, in order.
 */
export function protectedIntervals(segments: readonly Segment[], docLength: number): Array<[number, number]> {
  return segments.map((s, i) => [i === 0 ? 0 : s.markerFrom - 1, Math.min(s.markerTo + 1, docLength)])
}

function subtract(from: number, to: number, intervals: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = []
  let cur = from
  for (const [a, b] of intervals) {
    if (b <= cur) continue
    if (a >= to) break
    if (a > cur) out.push([cur, a])
    cur = Math.max(cur, b)
  }
  if (cur < to) out.push([cur, to])
  return out
}

export interface PlainChange { from: number; to: number; insert: string }

/**
 * The edit `changes` with every marker kept intact: deletions skip protected characters, insertions that would land
 * inside a marker (or before the first one) move to the start of the next passage, and inserted marker look-alikes are
 * dropped. Returns null when the edit is fine as it is.
 */
export function protectChanges(segments: readonly Segment[], docLength: number, changes: ChangeSet): PlainChange[] | null {
  const intervals = protectedIntervals(segments, docLength)
  let modified = false
  const out: PlainChange[] = []
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const raw = inserted.toString()
    const insert = sanitize(raw)
    if (insert !== raw) modified = true
    const pieces = fromA === toA ? [] : subtract(fromA, toA, intervals)
    if (fromA !== toA && (pieces.length !== 1 || pieces[0]![0] !== fromA || pieces[0]![1] !== toA)) modified = true
    // A replacement whose deleted text is all marker (find/replace matching inside one, a cursor placed in one by
    // Mod-D): nothing to replace, so nothing is inserted either. Only a pure insertion moves to the passage.
    if (fromA !== toA && pieces.length === 0) {
      modified = true
      return
    }
    let at = fromA
    for (const [a, b] of intervals) {
      if ((a < at && at < b) || (a === 0 && at === 0)) {
        at = b
        modified = true
        break
      }
      if (a > at) break
    }
    let placed = insert === ''
    for (const [a, b] of pieces) {
      if (!placed && a === at) {
        out.push({ from: a, to: b, insert })
        placed = true
      } else out.push({ from: a, to: b, insert: '' })
    }
    if (!placed) out.push({ from: at, to: at, insert })
  })
  if (!modified) return null
  return out.filter((c) => c.from !== c.to || c.insert !== '').sort((x, y) => x.from - y.from || x.to - y.to)
}
