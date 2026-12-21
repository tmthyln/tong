<script setup lang="ts">
/**
 * The document's translation as one continuous markdown editor (CodeMirror 6): every passage in order, its markdown
 * rendered except where the caret is, rows padded so each passage lines up with its source beside it.
 *
 * Passage texts come in through `texts` and go out as `edit` events; a text that changes from outside (a retranslation
 * landing, an accepted suggestion, a restore) is patched in without disturbing the caret elsewhere.
 */
import { onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state'
import type { ChangeSpec } from '@codemirror/state'
import { EditorView, drawSelection, keymap } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { closeSearchPanel, search, searchKeymap } from '@codemirror/search'
import { buildDocText, sanitize, segmentAt, segmentText } from '../../../shared/translation/segments'
import type { Segment } from '../../../shared/translation/segments'
import {
  commentActions, comments as commentsExt, commentsEnabled, externalChange, livePreview, markLayers, passagePlaceholder,
  passages as passagesExt, proposalActions, proposals as proposalsExt, segmentsField, setComments, setMarkLayer,
  setPassageClasses, setProposals, setRowPads,
} from '@/editor/extensions'
import type { Hunk } from '@/editor/proposals'
import type { DraftSurface, PassageSpan } from '@/editor/surface'
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next'
import type { RoomHandle } from '@/composables/useTranslationRoom'
import '@/editor/editor.css'

const props = defineProps<{
  /** Chunk ids in passage order. */
  chunkIds: number[]
  texts: Record<number, string>
  editable: boolean
  passageClasses?: Record<number, string>
  /** Natural height (px) of the source shown beside a passage, for row alignment. */
  sourceHeight: (chunkId: number) => number | null
  label?: string
  /** The live room: when set, the editor edits its shared text (other tabs and people) instead of `texts`. */
  room?: RoomHandle | null
  /** Proposed revisions shown as tracked changes (hunks in passage offsets). */
  proposals?: ReadonlyArray<{ id: string; chunkId: number; hunks: readonly Hunk[]; active?: boolean; busy?: boolean }>
  /** Comment threads' anchored stretches (document positions: the room's text), and whether new ones can be made. */
  comments?: ReadonlyArray<{ id: string; from: number; to: number; active?: boolean }>
  canComment?: boolean
}>()

const emit = defineEmits<{
  /** A passage's text changed: typed here (`local`), or arrived from the room. */
  edit: [chunkId: number, text: string, local: boolean]
  /** The passage holding the caret while the editor has focus; null when it loses focus. */
  focusPassage: [chunkId: number | null]
  selectionChange: []
  /** Height of each row (source and translation side by side), by chunk id. */
  rows: [heights: Record<number, number>]
  /** Passage texts were patched in from `texts` (marks drawn against the old text may need redrawing). */
  synced: []
  acceptHunk: [proposalId: string, hunk: number]
  rejectHunk: [proposalId: string, hunk: number]
  openProposal: [proposalId: string]
  /** Start a comment on a stretch of a passage (document positions). */
  comment: [chunkId: number, from: number, to: number]
  openComment: [threadId: string]
}>()

/** Space between rows, below the taller side. */
const ROW_GAP = 16

const host = shallowRef<HTMLDivElement | null>(null)
let view: EditorView | null = null
const editableConf = new Compartment()
let lastPads: Record<number, number> = {}
let lastHeights = ''
let lastFocus: number | null = null
const emptyLayers = new Set<string>()

function passageText(chunkId: number) {
  return sanitize(props.texts[chunkId] ?? '')
}

function docText() {
  return buildDocText(props.chunkIds.map((id) => ({ chunkId: id, text: passageText(id) })))
}

const commentConf = new Compartment()

function editableExt(editable: boolean) {
  return [
    EditorState.readOnly.of(!editable),
    EditorView.editorAttributes.of(editable ? {} : { class: 'cm-tx-readonly' }),
    passagePlaceholder.of(editable ? 'Translate passage {n}…' : 'No translation yet'),
  ]
}

function segments(): Segment[] {
  return view ? view.state.field(segmentsField) : []
}

/** The smallest change turning `have` (at `from`) into `want`: the caret in an untouched part stays put. */
function patch(from: number, have: string, want: string): ChangeSpec {
  let a = 0
  while (a < have.length && a < want.length && have[a] === want[a]) a++
  let b = 0
  while (b < have.length - a && b < want.length - a && have[have.length - 1 - b] === want[want.length - 1 - b]) b++
  return { from: from + a, to: from + have.length - b, insert: want.slice(a, want.length - b) }
}

function syncFromProps() {
  if (!view || props.room) return // live: the room's text is the truth
  const segs = segments()
  if (segs.map((s) => s.chunkId).join(',') !== props.chunkIds.join(',')) {
    // another document: a fresh state (undo history and marks belong to the old one)
    view.setState(createState())
    emptyLayers.clear()
    lastPads = {}
    lastHeights = ''
    if (props.passageClasses) view.dispatch({ effects: setPassageClasses.of(props.passageClasses) })
    measure()
    emit('synced')
    return
  }
  const changes: ChangeSpec[] = []
  for (const s of segs) {
    const have = segmentText(view.state.doc, s)
    const want = passageText(s.chunkId)
    if (have !== want) changes.push(patch(s.from, have, want))
  }
  if (changes.length) {
    view.dispatch({ changes, annotations: [externalChange.of(true), Transaction.addToHistory.of(false)] })
    emit('synced')
  }
}

/** Align rows: each passage gets the height of the taller of its source and its translation (plus the gap). */
function measure() {
  view?.requestMeasure({
    key: 'tx-rows',
    read: (v) => v.state.field(segmentsField).map((s) => ({
      id: s.chunkId,
      t: v.lineBlockAt(s.to).bottom - v.lineBlockAt(s.from).top,
      src: props.sourceHeight(s.chunkId) ?? 0,
    })),
    write: (rows, v) => {
      // exact (fractional) heights: rounding here would drift a little further on every row
      const heights: Record<number, number> = {}
      const pads: Record<number, number> = {}
      let prev: { R: number; t: number } | null = null
      for (const r of rows) {
        const R = Math.max(r.t, r.src) + ROW_GAP
        heights[r.id] = Math.round(R * 100) / 100
        if (prev) pads[r.id] = Math.max(0, Math.round((prev.R - prev.t) * 100) / 100)
        prev = { R, t: r.t }
      }
      const key = JSON.stringify(heights)
      if (key !== lastHeights) {
        lastHeights = key
        emit('rows', heights)
      }
      const same = Object.keys(pads).length === Object.keys(lastPads).length
        && Object.entries(pads).every(([k, p]) => Math.abs((lastPads[Number(k)] ?? -99) - p) < 0.05)
      if (!same) {
        lastPads = pads
        queueMicrotask(() => v.dispatch({ effects: setRowPads.of(pads) }))
      }
    },
  })
}

function focusedPassage(v: EditorView): number | null {
  if (!v.hasFocus) return null
  return segmentAt(v.state.field(segmentsField), v.state.selection.main.head)?.chunkId ?? null
}

/** Screen readers hear which passage the caret entered (the spacers between passages are silent). */
function announcePassage(v: EditorView, chunkId: number) {
  const s = v.state.field(segmentsField).find((g) => g.chunkId === chunkId)
  if (!s) return
  const text = `Passage ${s.index + 1} of ${v.state.field(segmentsField).length}${s.from === s.to ? ', not translated yet' : ''}`
  queueMicrotask(() => v.dispatch({ effects: EditorView.announce.of(text) }))
}

/** Alt+↑ / Alt+↓: the caret to the start of the previous / next passage. */
function jumpPassage(dir: -1 | 1) {
  return (v: EditorView) => {
    const segs = v.state.field(segmentsField)
    const cur = segmentAt(segs, v.state.selection.main.head)
    const i = cur ? cur.index + dir : dir > 0 ? 0 : segs.length - 1
    const target = segs[Math.max(0, Math.min(segs.length - 1, i))]
    if (!target) return false
    v.dispatch({ selection: EditorSelection.cursor(target.from), scrollIntoView: true })
    return true
  }
}

function createState(): EditorState {
  const room = props.room ?? null
  return EditorState.create({
      doc: room ? room.text.toString() : docText(),
      extensions: [
        room ? yCollab(room.text, room.awareness, { undoManager: room.undoManager }) : history(),
        drawSelection(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage }),
        search({ top: true }),
        passagesExt(),
        livePreview(),
        markLayers(),
        proposalsExt(),
        commentsExt(),
        commentConf.of(commentsEnabled.of(!!props.canComment)),
        commentActions.of({
          create: (chunkId, from, to) => emit('comment', chunkId, from, to),
          open: (id) => emit('openComment', id),
        }),
        proposalActions.of({
          accept: (id, i) => emit('acceptHunk', id, i),
          reject: (id, i) => emit('rejectHunk', id, i),
          open: (id) => emit('openProposal', id),
        }),
        editableConf.of(editableExt(props.editable)),
        keymap.of([
          { key: 'Alt-ArrowUp', run: jumpPassage(-1) },
          { key: 'Alt-ArrowDown', run: jumpPassage(1) },
          // Escape closes find/replace first, then leaves the editor
          { key: 'Escape', run: (v) => closeSearchPanel(v) || (v.contentDOM.blur(), true) },
          ...searchKeymap, ...defaultKeymap, ...(room ? yUndoManagerKeymap : historyKeymap),
        ]),
        EditorView.contentAttributes.of({ 'aria-label': props.label ?? 'Translation', 'aria-multiline': 'true' }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && u.transactions.some((t) => !t.annotation(externalChange))) {
            const segs = u.state.field(segmentsField)
            const touched = new Set<Segment>()
            u.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
              for (const s of segs) if (s.to >= fromB && s.from <= toB) touched.add(s)
            })
            const local = u.transactions.some((t) => t.docChanged && t.annotation(ySyncAnnotation) === undefined && !t.annotation(externalChange))
            for (const s of touched) emit('edit', s.chunkId, segmentText(u.state.doc, s), local)
          }
          if (u.geometryChanged || u.docChanged || u.viewportChanged) measure()
          if (u.selectionSet || u.focusChanged) {
            const f = focusedPassage(u.view)
            if (f !== lastFocus) {
              lastFocus = f
              emit('focusPassage', f)
              if (f != null) announcePassage(u.view, f)
            }
            emit('selectionChange')
          }
        }),
      ],
  })
}

onMounted(() => {
  if (!host.value) return
  view = new EditorView({ parent: host.value, state: createState() })
  if (props.passageClasses) view.dispatch({ effects: setPassageClasses.of(props.passageClasses) })
  pushProposals()
  measure()
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

watch(() => [props.chunkIds, props.texts], syncFromProps, { deep: true })
// joining or leaving the room: a fresh state bound to (or detached from) its shared text
watch(() => props.room, () => {
  if (!view) return
  view.setState(createState())
  emptyLayers.clear()
  lastPads = {}
  lastHeights = ''
  if (props.passageClasses) view.dispatch({ effects: setPassageClasses.of(props.passageClasses) })
  // the room may hold edits not saved yet (another tab's): the page hears about passages that differ from `texts`
  for (const seg of segments()) {
    const t = segmentText(view.state.doc, seg)
    if (t !== passageText(seg.chunkId)) emit('edit', seg.chunkId, t, false)
  }
  pushProposals()
  pushComments()
  measure()
  emit('synced')
})
function pushProposals() {
  if (!view) return
  const byId = new Map(segments().map((s) => [s.chunkId, s]))
  view.dispatch({
    effects: setProposals.of((props.proposals ?? []).flatMap((p) => {
      const s = byId.get(p.chunkId)
      if (!s) return []
      return [{ id: p.id, active: p.active, busy: p.busy, hunks: p.hunks.map((h) => ({ from: s.from + h.from, to: s.from + h.to, insert: h.insert })) }]
    })),
  })
}
watch(() => props.proposals, pushProposals, { deep: true })
function pushComments() {
  view?.dispatch({ effects: setComments.of(props.comments ?? []) })
}
watch(() => props.comments, pushComments, { deep: true })
watch(() => props.canComment, (c) => view?.dispatch({ effects: commentConf.reconfigure(commentsEnabled.of(!!c)) }))
watch(() => props.editable, (e) => view?.dispatch({ effects: editableConf.reconfigure(editableExt(e)) }))
watch(() => props.passageClasses, (c) => view?.dispatch({ effects: setPassageClasses.of(c ?? {}) }), { deep: true })

function toDoc(span: PassageSpan): { from: number; to: number } | null {
  const s = segments().find((g) => g.chunkId === span.chunkId)
  if (!s) return null
  return { from: Math.min(s.to, s.from + span.from), to: Math.min(s.to, s.from + span.to) }
}

const surface: DraftSurface = {
  setMarks(name, spans, retain = []) {
    if (!view) return
    // hover and selection layers are cleared on every pointer move: skip when there is nothing to clear
    if (!spans.length && !retain.length && emptyLayers.has(name)) return
    if (spans.length || retain.length) emptyLayers.delete(name)
    else emptyLayers.add(name)
    const segs = segments()
    const byId = new Map(segs.map((s) => [s.chunkId, s]))
    const ranges = spans.flatMap((sp) => toDoc(sp) ?? [])
    const keep = retain.flatMap((id) => {
      const s = byId.get(id)
      return s ? [[s.from, s.to] as const] : []
    })
    view.dispatch({ effects: setMarkLayer.of({ name, spans: ranges, retain: keep }) })
  },
  text(chunkId) {
    const s = segments().find((g) => g.chunkId === chunkId)
    return s && view ? segmentText(view.state.doc, s) : null
  },
  hit(x, y) {
    if (!view) return null
    const pos = view.posAtCoords({ x, y })
    if (pos == null) return null
    const s = segmentAt(segments(), pos)
    return s ? { chunkId: s.chunkId, offset: pos - s.from } : null
  },
  selection() {
    if (!view) return null
    const r = view.state.selection.main
    if (r.empty) return null
    const segs = segments()
    const a = segmentAt(segs, r.from), b = segmentAt(segs, r.to)
    if (!a || a !== b) return null
    return { chunkId: a.chunkId, from: r.from - a.from, to: r.to - a.from }
  },
  rect(span) {
    const d = view && toDoc(span)
    if (!view || !d) return null
    const a = view.coordsAtPos(d.from, 1), b = view.coordsAtPos(d.to, -1)
    if (!a || !b) return null
    return new DOMRect(Math.min(a.left, b.left), a.top, Math.abs(b.right - a.left), b.bottom - a.top)
  },
  reveal(span) {
    const d = view && toDoc(span)
    if (!view || !d) return
    view.dispatch({ effects: EditorView.scrollIntoView(d.from, { y: 'center' }) })
  },
  contains(node) {
    return !!node && !!view && view.dom.contains(node)
  },
}

function focusPassage(chunkId: number, at: 'start' | 'end' = 'end') {
  const s = segments().find((g) => g.chunkId === chunkId)
  if (!view || !s) return
  view.dispatch({ selection: EditorSelection.cursor(at === 'start' ? s.from : s.to), scrollIntoView: true })
  view.focus()
}

defineExpose({ surface, remeasure: measure, focusPassage, getView: () => view })
</script>

<template>
  <div ref="host" class="translation-editor" />
</template>
