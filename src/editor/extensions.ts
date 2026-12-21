/**
 * CodeMirror extensions of the translation editor: passages (segment markers kept intact and drawn as row spacers),
 * markdown live preview (syntax shown only where the caret is), placeholders for untranslated passages, and named
 * mark layers (alignment marks, hover / selection counterparts, flashes) set from outside.
 */
import { Annotation, EditorSelection, EditorState, Facet, RangeSet, StateEffect, StateField, Transaction } from '@codemirror/state'
import type { Extension, Range, Text } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, showTooltip } from '@codemirror/view'
import type { DecorationSet, Tooltip, ViewUpdate } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { ySyncAnnotation } from 'y-codemirror.next'
import { caretInPassage, parseSegments, protectChanges, sameBoundaries } from '../../shared/translation/segments'
import type { Segment } from '../../shared/translation/segments'

/** Changes made by the page itself (a draft that arrived, a restore): never trimmed, never merged with typing. */
export const externalChange = Annotation.define<boolean>()

// ── Passages ─────────────────────────────────────────────────────────────────

export const segmentsField = StateField.define<Segment[]>({
  create: (s) => parseSegments(s.doc),
  update: (v, tr) => (tr.docChanged ? parseSegments(tr.state.doc) : v),
})

/**
 * Edits typed, pasted, replaced or deleted by the user never remove, split or add a passage marker, and the caret never
 * rests on one (it is moved into the passage it was heading for).
 */
const protectMarkers = EditorState.transactionFilter.of((tr) => {
  if (tr.annotation(externalChange) || tr.annotation(Transaction.remote)) return tr
  // changes from the shared document (other tabs, the agent) must apply as sent
  if (tr.annotation(ySyncAnnotation) !== undefined) return tr
  const before = tr.startState.field(segmentsField)
  if (!tr.docChanged) {
    if (!tr.selection) return tr
    const clamped = clampSelection(before, tr.startState.selection, tr.selection)
    return clamped ? [tr, { selection: clamped, sequential: true }] : tr
  }
  const fixed = protectChanges(before, tr.startState.doc.length, tr.changes)
  const changes = fixed ? tr.startState.changes(fixed) : tr.changes
  if (changes.empty) return [] // nothing left of the edit (e.g. Backspace at the start of a passage)
  const after = parseSegments(changes.apply(tr.startState.doc))
  // a line typed or joined into a marker look-alike would split a passage in two: refuse that keystroke
  if (!sameBoundaries(before, after)) return []
  if (!fixed) {
    if (!tr.selection) return tr
    const clamped = clampSelection(after, tr.startState.selection.map(changes), tr.selection)
    return clamped ? [tr, { selection: clamped, sequential: true }] : tr
  }
  // Typing and deleting leave a caret: put it after what was inserted (or where text went), inside a passage.
  const selection = EditorSelection.create(
    tr.startState.selection.ranges.map((r) => {
      let caret = caretInPassage(after, changes.mapPos(r.from, 1))
      // text moved to the start of the passage (typed before the first marker): the caret follows it
      changes.iterChanges((_fa, _ta, fromB, toB, ins) => { if (fromB === caret && ins.length) caret = toB })
      return EditorSelection.cursor(caret)
    }),
    tr.startState.selection.mainIndex,
  )
  return {
    changes,
    selection,
    effects: tr.effects,
    scrollIntoView: tr.scrollIntoView,
    userEvent: tr.annotation(Transaction.userEvent),
    annotations: tr.annotation(Transaction.addToHistory) === false ? Transaction.addToHistory.of(false) : [],
  }
})

/** `next` with every end moved off markers (toward where it was moving from `prev`), or null when none is on one. */
function clampSelection(segs: readonly Segment[], prev: EditorSelection, next: EditorSelection): EditorSelection | null {
  let changed = false
  const ranges = next.ranges.map((r, i) => {
    const old = prev.ranges[Math.min(i, prev.ranges.length - 1)]!
    const dir = (r.head < old.head ? -1 : 1) as 1 | -1
    const head = caretInPassage(segs, r.head, dir)
    const anchor = r.empty ? head : caretInPassage(segs, r.anchor, dir)
    if (head === r.head && anchor === r.anchor) return r
    changed = true
    return EditorSelection.range(anchor, head)
  })
  return changed ? EditorSelection.create(ranges, next.mainIndex) : null
}

/** Height (px) of the spacer drawn for each passage's marker, by chunk id: what aligns rows with the source column. */
export const setRowPads = StateEffect.define<Record<number, number>>()
const padsField = StateField.define<Record<number, number>>({
  create: () => ({}),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setRowPads)) v = e.value
    return v
  },
})

/** Extra classes per passage (author, focus), set from outside. */
export const setPassageClasses = StateEffect.define<Record<number, string>>()
const classesField = StateField.define<Record<number, string>>({
  create: () => ({}),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPassageClasses)) v = e.value
    return v
  },
})

/** Placeholder for an empty passage ("" = none, e.g. read-only). `{n}` is the passage number. */
export const passagePlaceholder = Facet.define<string, string>({ combine: (v) => v[0] ?? '' })

class SpacerWidget extends WidgetType {
  constructor(readonly index: number, readonly height: number) { super() }
  eq(o: SpacerWidget) { return o.index === this.index && o.height === this.height }
  toDOM() {
    const d = document.createElement('div')
    d.className = 'cm-passage-spacer'
    this.updateDOM(d)
    return d
  }
  updateDOM(dom: HTMLElement) {
    dom.style.height = `${this.height}px`
    dom.dataset.passage = String(this.index + 1)
    return true
  }
  get estimatedHeight() { return this.height }
  ignoreEvent() { return false }
}

class PlaceholderWidget extends WidgetType {
  constructor(readonly text: string) { super() }
  eq(o: PlaceholderWidget) { return o.text === this.text }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-passage-placeholder'
    s.textContent = this.text
    s.setAttribute('aria-hidden', 'true')
    return s
  }
  ignoreEvent() { return false }
}

const lineDecoCache = new Map<string, Decoration>()
function lineDeco(cls: string, chunkId: number): Decoration {
  const key = `${cls}|${chunkId}`
  let d = lineDecoCache.get(key)
  if (!d) {
    d = Decoration.line({ class: cls, attributes: { 'data-passage-id': String(chunkId) } })
    lineDecoCache.set(key, d)
  }
  return d
}

function buildPassages(state: EditorState): { spacers: DecorationSet; lines: DecorationSet } {
  const segs = state.field(segmentsField)
  const pads = state.field(padsField)
  const classes = state.field(classesField)
  const placeholder = state.facet(passagePlaceholder)
  const doc = state.doc
  const spacers: Range<Decoration>[] = []
  const lines: Range<Decoration>[] = []
  for (const s of segs) {
    spacers.push(Decoration.replace({ widget: new SpacerWidget(s.index, s.index === 0 ? 0 : pads[s.chunkId] ?? 16), block: true })
      .range(s.markerFrom, s.markerTo))
    const cls = `cm-passage${classes[s.chunkId] ? ` ${classes[s.chunkId]}` : ''}`
    if (s.from > s.markerTo) {
      for (let pos = s.from; ;) {
        const line = doc.lineAt(pos)
        lines.push(lineDeco(cls, s.chunkId).range(line.from))
        if (line.to >= s.to) break
        pos = line.to + 1
      }
      if (s.from === s.to && placeholder) {
        lines.push(Decoration.widget({ widget: new PlaceholderWidget(placeholder.replace('{n}', String(s.index + 1))), side: 1 }).range(s.from))
      }
    }
  }
  return { spacers: Decoration.set(spacers), lines: Decoration.set(lines, true) }
}

const passagesField = StateField.define<{ spacers: DecorationSet; lines: DecorationSet }>({
  create: buildPassages,
  update(v, tr) {
    const changed = tr.docChanged || tr.effects.some((e) => e.is(setRowPads) || e.is(setPassageClasses))
    return changed || tr.startState.facet(passagePlaceholder) !== tr.state.facet(passagePlaceholder) ? buildPassages(tr.state) : v
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.spacers),
    EditorView.decorations.from(f, (v) => v.lines),
    EditorView.atomicRanges.of((view) => view.state.field(f).spacers),
  ],
})

/** Copied or cut text never carries the hidden markers (a copy across passages gets a blank line between them). */
const copyWithoutMarkers = EditorView.clipboardOutputFilter.of((text) => text.replace(/\n?<!--seg:\d+-->\n?/g, '\n\n').replace(/^\n+/, ''))

export function passages(): Extension {
  return [segmentsField, padsField, classesField, passagesField, protectMarkers, copyWithoutMarkers]
}

// ── Live preview ─────────────────────────────────────────────────────────────

/** Ranges whose markdown is shown as source even off the caret (e.g. text under review in a suggestion). */
export const revealRanges = Facet.define<ReadonlyArray<readonly [number, number]>, ReadonlyArray<readonly [number, number]>>({
  combine: (v) => v.flat(),
})

const hidden = Decoration.replace({})
const md = {
  em: Decoration.mark({ class: 'cm-md-em' }),
  strong: Decoration.mark({ class: 'cm-md-strong' }),
  strike: Decoration.mark({ class: 'cm-md-strike' }),
  code: Decoration.mark({ class: 'cm-md-code' }),
  link: Decoration.mark({ class: 'cm-md-link' }),
  quote: Decoration.line({ class: 'cm-md-quote' }),
  heading: [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-md-h cm-md-h${n}` })),
}

class BulletWidget extends WidgetType {
  eq() { return true }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-md-bullet'
    s.textContent = '•'
    return s
  }
}
const bullet = Decoration.replace({ widget: new BulletWidget() })

class RuleWidget extends WidgetType {
  eq() { return true }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-md-hr'
    return s
  }
}
const rule = Decoration.replace({ widget: new RuleWidget() })

/** Lines (as [from, to]) where markdown stays visible: those the selection touches while focused, plus `revealRanges`. */
function activeRanges(view: EditorView): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = [...view.state.facet(revealRanges)]
  if (view.hasFocus) {
    for (const r of view.state.selection.ranges) {
      out.push([view.state.doc.lineAt(r.from).from, view.state.doc.lineAt(r.to).to])
    }
  }
  return out
}

function buildPreview(view: EditorView): DecorationSet {
  const { state } = view
  const doc: Text = state.doc
  const active = activeRanges(view)
  const isActive = (from: number, to: number) => {
    const a = doc.lineAt(from).from, b = doc.lineAt(to).to
    return active.some(([f, t]) => a <= t && b >= f)
  }
  const out: Range<Decoration>[] = []
  const hide = (from: number, to: number) => { if (to > from) out.push(hidden.range(from, to)) }
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter: (node) => {
        const name = node.name
        if (name === 'CommentBlock' || name === 'HTMLBlock') return false
        const h = /^ATXHeading([1-6])$/.exec(name)
        if (h) {
          out.push(md.heading[Number(h[1]) - 1]!.range(doc.lineAt(node.from).from))
          return
        }
        switch (name) {
          case 'Emphasis': out.push(md.em.range(node.from, node.to)); return
          case 'StrongEmphasis': out.push(md.strong.range(node.from, node.to)); return
          case 'Strikethrough': out.push(md.strike.range(node.from, node.to)); return
          case 'InlineCode': out.push(md.code.range(node.from, node.to)); return
          case 'Link': out.push(md.link.range(node.from, node.to)); return
          case 'Blockquote': {
            for (let pos = node.from; pos <= node.to;) {
              const line = doc.lineAt(pos)
              out.push(md.quote.range(line.from))
              pos = line.to + 1
            }
            return
          }
        }
        if (isActive(node.from, node.to)) return
        switch (name) {
          case 'HeaderMark': {
            const after = doc.sliceString(node.to, node.to + 1)
            hide(node.from, after === ' ' ? node.to + 1 : node.to)
            return
          }
          case 'QuoteMark': {
            const after = doc.sliceString(node.to, node.to + 1)
            hide(node.from, after === ' ' ? node.to + 1 : node.to)
            return
          }
          case 'EmphasisMark':
          case 'CodeMark':
          case 'StrikethroughMark':
          case 'LinkMark':
            hide(node.from, node.to)
            return
          case 'URL':
            if (node.node.parent?.name === 'Link') hide(node.from, node.to)
            return
          case 'ListMark':
            if (/^[-*+]$/.test(doc.sliceString(node.from, node.to))) out.push(bullet.range(node.from, node.to))
            return
          case 'HorizontalRule':
            out.push(rule.range(node.from, node.to))
            return
        }
      },
    })
  }
  return Decoration.set(out, true)
}

const livePreviewPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = buildPreview(view) }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged
        || syntaxTree(u.startState) !== syntaxTree(u.state)
        || u.startState.facet(revealRanges) !== u.state.facet(revealRanges)) {
      this.decorations = buildPreview(u.view)
    }
  }
}, { decorations: (v) => v.decorations })

export function livePreview(): Extension {
  return livePreviewPlugin
}

// ── Mark layers ──────────────────────────────────────────────────────────────

export interface MarkSpan { from: number; to: number }

/**
 * Replace the named layer's marks (class `cm-<name>`). Marks already in the layer inside `retain` ranges are kept, as
 * stale (`cm-mark-stale`): marks of a passage being edited stay visible, dimmed, until its alignment catches up.
 */
export const setMarkLayer = StateEffect.define<{ name: string; spans: readonly MarkSpan[]; retain?: ReadonlyArray<readonly [number, number]> }>()

const markDecoCache = new Map<string, Decoration>()
function markDeco(name: string, stale: boolean): Decoration {
  const key = `${name}|${stale}`
  let d = markDecoCache.get(key)
  if (!d) {
    d = Decoration.mark({ class: `cm-${name}${stale ? ' cm-mark-stale' : ''}`, attributes: { 'data-layer': name } })
    markDecoCache.set(key, d)
  }
  return d
}

const layersField = StateField.define<ReadonlyMap<string, DecorationSet>>({
  create: () => new Map(),
  update(value, tr) {
    let next = value
    if (tr.docChanged) {
      const m = new Map<string, DecorationSet>()
      for (const [k, v] of value) m.set(k, v.map(tr.changes))
      next = m
    }
    for (const e of tr.effects) {
      if (!e.is(setMarkLayer)) continue
      if (next === value) next = new Map(value)
      const { name, spans, retain = [] } = e.value
      const ranges: Range<Decoration>[] = []
      if (retain.length) {
        next.get(name)?.between(0, tr.state.doc.length, (f, t) => {
          if (retain.some(([a, b]) => f >= a && t <= b)) ranges.push(markDeco(name, true).range(f, t))
        })
      }
      const len = tr.state.doc.length
      for (const s of spans) {
        const from = Math.max(0, s.from), to = Math.min(len, s.to)
        if (to > from) ranges.push(markDeco(name, false).range(from, to))
      }
      ;(next as Map<string, DecorationSet>).set(name, Decoration.set(ranges, true))
    }
    return next
  },
  provide: (f) => EditorView.decorations.compute([f], (s) => RangeSet.join([...s.field(f).values()])),
})

export function markLayers(): Extension {
  return layersField
}

// ── Proposed changes (tracked-changes markup) ─────────────────────────────────

/** A proposal's hunks in document positions (TranslationEditor converts from passage offsets). */
export interface DocProposal {
  id: string
  hunks: ReadonlyArray<{ from: number; to: number; insert: string }>
  /** Highlighted with its card (hovered or open). */
  active?: boolean
  /** Waiting for an accepted hunk to land: buttons disabled. */
  busy?: boolean
}

export interface ProposalActions {
  accept(id: string, hunk: number): void
  reject(id: string, hunk: number): void
  open(id: string): void
}

export const proposalActions = Facet.define<ProposalActions, ProposalActions | null>({ combine: (v) => v[0] ?? null })
export const setProposals = StateEffect.define<readonly DocProposal[]>()

class InsertWidget extends WidgetType {
  constructor(readonly text: string, readonly id: string, readonly hunk: number, readonly active: boolean, readonly busy: boolean) { super() }
  eq(o: InsertWidget) {
    return o.text === this.text && o.id === this.id && o.hunk === this.hunk && o.active === this.active && o.busy === this.busy
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span')
    wrap.className = `cm-sugg-ins${this.active ? ' cm-sugg--active' : ''}`
    wrap.dataset.proposal = this.id
    if (this.text) {
      const t = document.createElement('span')
      t.className = 'cm-sugg-ins-text'
      t.textContent = this.text
      wrap.appendChild(t)
    }
    const actions = document.createElement('span')
    actions.className = 'cm-sugg-actions'
    const button = (label: string, title: string, run: (a: ProposalActions) => void) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'cm-sugg-btn'
      b.textContent = label
      b.title = title
      b.setAttribute('aria-label', title)
      b.disabled = this.busy
      b.addEventListener('mousedown', (e) => e.preventDefault()) // keep the editor's selection
      b.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const a = view.state.facet(proposalActions)
        if (a && !view.state.readOnly) run(a)
      })
      return b
    }
    const what = this.text ? `“${this.text.trim().slice(0, 40)}”` : 'this deletion'
    actions.append(
      button('✓', `Accept ${what}`, (a) => a.accept(this.id, this.hunk)),
      button('✕', `Reject ${what}`, (a) => a.reject(this.id, this.hunk)),
    )
    wrap.appendChild(actions)
    return wrap
  }
  ignoreEvent() { return true }
}

const delDeco = new Map<string, Decoration>()
function deletedMark(id: string, active: boolean): Decoration {
  const key = `${id}|${active}`
  let d = delDeco.get(key)
  if (!d) {
    d = Decoration.mark({ class: `cm-sugg-del${active ? ' cm-sugg--active' : ''}`, attributes: { 'data-proposal': id } })
    delDeco.set(key, d)
  }
  return d
}

interface ProposalsValue { deco: DecorationSet; reveal: ReadonlyArray<readonly [number, number]> }

const proposalsField = StateField.define<ProposalsValue>({
  create: () => ({ deco: Decoration.none, reveal: [] }),
  update(v, tr) {
    let next = tr.docChanged ? { deco: v.deco.map(tr.changes), reveal: v.reveal.map(([a, b]) => [tr.changes.mapPos(a), tr.changes.mapPos(b)] as const) } : v
    for (const e of tr.effects) {
      if (!e.is(setProposals)) continue
      const len = tr.state.doc.length
      const ranges: Range<Decoration>[] = []
      const reveal: Array<readonly [number, number]> = []
      for (const p of e.value) {
        p.hunks.forEach((h, i) => {
          const from = Math.max(0, Math.min(len, h.from)), to = Math.max(from, Math.min(len, h.to))
          if (to > from) ranges.push(deletedMark(p.id, !!p.active).range(from, to))
          ranges.push(Decoration.widget({ widget: new InsertWidget(h.insert, p.id, i, !!p.active, !!p.busy), side: 1 }).range(to))
          reveal.push([from, to])
        })
      }
      next = { deco: Decoration.set(ranges, true), reveal }
    }
    return next
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    revealRanges.compute([f], (s) => s.field(f).reveal),
  ],
})

/** Clicking deleted text opens its proposal's card. */
const openOnClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-proposal]')
    const id = el?.dataset.proposal
    if (!id) return false
    view.state.facet(proposalActions)?.open(id)
    return false
  },
})

export function proposals(): Extension {
  return [proposalsField, openOnClick]
}

// ── Comments (highlights and the selection's Comment button) ──────────────────

export interface DocComment { id: string; from: number; to: number; active?: boolean }
export const setComments = StateEffect.define<readonly DocComment[]>()

export interface CommentActions {
  /** Start a comment on [from, to) (inside one passage). */
  create(chunkId: number, from: number, to: number): void
  open(id: string): void
}
export const commentActions = Facet.define<CommentActions, CommentActions | null>({ combine: (v) => v[0] ?? null })
/** Whether comments can be made (the live room is joined and the user may edit). */
export const commentsEnabled = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) })

const commentDecoCache = new Map<string, Decoration>()
function commentMark(id: string, active: boolean): Decoration {
  const key = `${id}|${active}`
  let d = commentDecoCache.get(key)
  if (!d) {
    d = Decoration.mark({ class: `cm-comment${active ? ' cm-comment--active' : ''}`, attributes: { 'data-comment': id } })
    commentDecoCache.set(key, d)
  }
  return d
}

const commentsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    let next = tr.docChanged ? v.map(tr.changes) : v
    for (const e of tr.effects) {
      if (!e.is(setComments)) continue
      const len = tr.state.doc.length
      next = Decoration.set(e.value.flatMap((c) => {
        const from = Math.max(0, Math.min(len, c.from)), to = Math.max(0, Math.min(len, c.to))
        return to > from ? [commentMark(c.id, !!c.active).range(from, to)] : []
      }), true)
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

/** The selection, when it is a non-empty stretch inside one passage. */
function selectedStretch(state: EditorState): { chunkId: number; from: number; to: number } | null {
  const r = state.selection.main
  if (r.empty) return null
  const segs = state.field(segmentsField)
  const s = segs.find((g) => r.from >= g.from && r.to <= g.to)
  return s ? { chunkId: s.chunkId, from: r.from, to: r.to } : null
}

function startComment(view: EditorView): boolean {
  const s = selectedStretch(view.state)
  const a = view.state.facet(commentActions)
  if (!s || !a || !view.state.facet(commentsEnabled)) return false
  a.create(s.chunkId, s.from, s.to)
  view.dispatch({ selection: { anchor: s.to } }) // the Comment button goes; the stretch stays highlighted as the new comment's
  return true
}

const commentTooltip = StateField.define<readonly Tooltip[]>({
  create: () => [],
  update(_v, tr) {
    const s = tr.state.facet(commentsEnabled) ? selectedStretch(tr.state) : null
    if (!s) return []
    return [{
      pos: s.to,
      above: true,
      strictSide: false,
      arrow: false,
      create: (view) => {
        const dom = document.createElement('div')
        dom.className = 'cm-comment-tooltip'
        const b = document.createElement('button')
        b.type = 'button'
        b.className = 'cm-comment-tooltip-btn'
        b.textContent = '💬 Comment'
        b.title = 'Comment on the selected text (Ctrl+Alt+M)'
        b.addEventListener('mousedown', (e) => e.preventDefault())
        b.addEventListener('click', (e) => { e.preventDefault(); startComment(view) })
        dom.appendChild(b)
        return { dom }
      },
    }]
  },
  provide: (f) => showTooltip.computeN([f], (state) => state.field(f)),
})

const openCommentOnClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    const id = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-comment]')?.dataset.comment
    if (id) view.state.facet(commentActions)?.open(id)
    return false
  },
})

export function comments(): Extension {
  return [commentsField, commentTooltip, openCommentOnClick, keymap.of([{ key: 'Mod-Alt-m', run: startComment }])]
}
