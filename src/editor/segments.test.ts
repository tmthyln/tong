/**
 * Passage markers in the translation editor: parsing, and edits that must never remove or split a marker (run on a
 * headless EditorState with the editor's own transaction filter).
 */
import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState, Text } from '@codemirror/state'
import { buildDocText, markerFor, parseSegments, segmentAt, segmentText } from '../../shared/translation/segments'
import { externalChange, passages, segmentsField } from './extensions'

const DOC = buildDocText([
  { chunkId: 11, text: 'First passage.' },
  { chunkId: 12, text: '' },
  { chunkId: 13, text: 'Third\npassage.' },
])

function state(doc = DOC) {
  return EditorState.create({ doc, extensions: passages() })
}
const texts = (s: EditorState) => s.field(segmentsField).map((g) => [g.chunkId, segmentText(s.doc, g)])

describe('parseSegments', () => {
  it('splits the document into passages by marker', () => {
    const segs = parseSegments(Text.of(DOC.split('\n')))
    expect(segs.map((s) => s.chunkId)).toEqual([11, 12, 13])
    expect(texts(state())).toEqual([[11, 'First passage.'], [12, ''], [13, 'Third\npassage.']])
  })

  it('finds the passage of a position', () => {
    const s = state()
    const segs = s.field(segmentsField)
    expect(segmentAt(segs, segs[1]!.from)?.chunkId).toBe(12)
    expect(segmentAt(segs, segs[2]!.to)?.chunkId).toBe(13)
    expect(segmentAt(segs, 3)).toBeNull() // inside the first marker
  })

  it('drops marker look-alikes from passage text', () => {
    expect(buildDocText([{ chunkId: 1, text: `a${markerFor(9)}b\r\nc` }])).toBe(`${markerFor(1)}\nab\nc`)
  })
})

describe('marker protection', () => {
  it('lets ordinary typing through', () => {
    const s = state()
    const seg = s.field(segmentsField)[0]!
    const next = s.update({ changes: { from: seg.to, insert: ' More.' }, userEvent: 'input.type' }).state
    expect(texts(next)[0]).toEqual([11, 'First passage. More.'])
  })

  it('ignores Backspace at the start of a passage and Delete at its end', () => {
    const s = state()
    const [a, , c] = s.field(segmentsField)
    const back = s.update({ changes: { from: c!.from - 1, to: c!.from }, userEvent: 'delete.backward' }).state
    expect(back.doc.toString()).toBe(DOC)
    const del = s.update({ changes: { from: a!.to, to: a!.to + 1 }, userEvent: 'delete.forward' }).state
    expect(del.doc.toString()).toBe(DOC)
  })

  it('deletes across passages without removing the boundaries', () => {
    const s = state()
    const [a, , c] = s.field(segmentsField)
    const next = s.update({ changes: { from: a!.from + 5, to: c!.from + 5, insert: 'X' }, userEvent: 'input.type' }).state
    expect(texts(next)).toEqual([[11, 'FirstX'], [12, ''], [13, '\npassage.']])
  })

  it('moves typing at the very start into the first passage', () => {
    const s = state().update({ selection: EditorSelection.cursor(0) }).state
    const next = s.update({ changes: { from: 0, insert: 'A ' }, userEvent: 'input.type' }).state
    expect(texts(next)[0]).toEqual([11, 'A First passage.'])
    expect(next.selection.main.head).toBe(next.field(segmentsField)[0]!.from + 2) // after the text, not before it
  })

  it('types into an empty passage', () => {
    const s = state()
    const b = s.field(segmentsField)[1]!
    const next = s.update({ changes: { from: b.from, insert: 'Second.' }, userEvent: 'input.type' }).state
    expect(texts(next)[1]).toEqual([12, 'Second.'])
  })

  it('strips pasted markers', () => {
    const s = state()
    const a = s.field(segmentsField)[0]!
    const next = s.update({ changes: { from: a.to, insert: `\n${markerFor(99)}\nsneaky` }, userEvent: 'input.paste' }).state
    expect(next.field(segmentsField).map((g) => g.chunkId)).toEqual([11, 12, 13])
    expect(texts(next)[0]).toEqual([11, 'First passage.\n\nsneaky'])
  })

  it('leaves changes from the page itself alone', () => {
    const s = state()
    const c = s.field(segmentsField)[2]!
    const next = s.update({ changes: { from: c.from, to: c.to, insert: 'Replaced.' }, annotations: externalChange.of(true) }).state
    expect(texts(next)[2]).toEqual([13, 'Replaced.'])
  })
})

describe('the caret after a trimmed edit', () => {
  it('collapses into the first passage after everything is selected and deleted', () => {
    const s = state().update({ selection: EditorSelection.range(0, DOC.length) }).state
    const del = s.update({ changes: { from: 0, to: DOC.length }, userEvent: 'delete.selection' }).state
    expect(texts(del)).toEqual([[11, ''], [12, ''], [13, '']])
    const first = del.field(segmentsField)[0]!
    expect(del.selection.main.empty).toBe(true)
    expect(del.selection.main.head).toBe(first.from)
    const typed = del.update({ changes: { from: del.selection.main.head, insert: 'W' }, selection: EditorSelection.cursor(first.from + 1), userEvent: 'input.type' }).state
    expect(texts(typed)[0]).toEqual([11, 'W'])
  })
})

describe('find / replace and multi-cursor edits around markers', () => {
  it('a replacement matched inside a marker changes nothing', () => {
    const s = state()
    // "seg" inside the second marker, replaced by "x": the marker stays, no text lands in a passage
    const m = DOC.indexOf('seg:12')
    const next = s.update({ changes: { from: m, to: m + 3, insert: 'x' }, userEvent: 'input.replace' }).state
    expect(next.doc.toString()).toBe(DOC)
  })

  it('replace-all touching markers and passages edits only the passages', () => {
    const s = state()
    const specs = [...DOC.matchAll(/-/g)].map((m) => ({ from: m.index!, to: m.index! + 1, insert: '—' }))
    const next = s.update({ changes: specs, userEvent: 'input.replace.all' }).state
    expect(next.doc.toString()).toBe(DOC)
  })

  it('refuses the keystroke that would turn a typed line into a marker', () => {
    let s = state()
    const a = s.field(segmentsField)[0]!
    s = s.update({ changes: { from: a.to, insert: '\n<!--seg:12--' }, userEvent: 'input.type' }).state
    const end = s.field(segmentsField)[0]!.to
    const next = s.update({ changes: { from: end, insert: '>' }, userEvent: 'input.type' }).state
    expect(next.field(segmentsField).map((g) => g.chunkId)).toEqual([11, 12, 13])
    expect(next.doc.toString()).toBe(s.doc.toString())
  })

  it('moves a caret placed on a marker into the passage it was heading for', () => {
    const s = state()
    const [a, b] = s.field(segmentsField)
    const start = s.update({ selection: EditorSelection.cursor(b!.from) }).state
    const up = start.update({ selection: EditorSelection.cursor(b!.markerFrom) }).state
    expect(up.selection.main.head).toBe(a!.to) // moving back: the previous passage's end
    const down = s.update({ selection: EditorSelection.cursor(a!.to) }).state
      .update({ selection: EditorSelection.cursor(b!.markerTo) }).state
    expect(down.selection.main.head).toBe(b!.from) // moving forward: the passage's start
  })
})
