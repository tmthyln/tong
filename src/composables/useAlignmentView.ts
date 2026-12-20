/**
 * Word-alignment view of the translation grid: each chunk's draft is shown as text aligned to the source (click to
 * edit); hovering a word on either side highlights its counterparts, and source words with no counterpart in the draft
 * are underlined. Alignments come from the server when the source and draft are unchanged, else from the in-browser
 * aligner (computed for chunks as they scroll into view, then stored). For signed-in users the aligner also starts in
 * the background when a document opens, every chunk's current draft without an up-to-date stored alignment is aligned
 * and stored (`alignDocument`), and drafts the user saves or accepts from the agent are aligned as they change
 * (`alignInBackground`), view on or off.
 */
import { computed, nextTick, onUnmounted, ref, shallowRef, triggerRef, watch, type Ref } from 'vue'
import type { Document } from '../types/document'
import type { TextAlignment } from '../aligner/protocol'
import { offsetAtPoint, rangeFor, setHighlight, sha256Hex, textOffset } from '../aligner/dom'
import type { DraftSurface, PassageSpan } from '../editor/surface'
import { counterpartRuns, wordsInRange } from '../aligner/selection'
import { wordAtOffset } from '../aligner/words'
import { useAligner } from './useAligner'
import { MODEL_ID } from '../aligner/config'
import { classifyAlignment, confidentIssues, reclassify } from '../../shared/alignment/classify'
import { isContentGroup, isJudged } from '../../shared/alignment/structural'
import { DEFAULT_JUDGE, JUDGES, MISTRANSLATION_MIN_P, type JudgeName } from '../../shared/alignment/clef'
import { useUser } from './useUser'
import type { AlignmentClassification, AlignmentIssue, GroupType } from '../../shared/alignment/types'

const STORAGE_KEY = 'tong.alignmentView'
const MARKS_KEY = 'tong.alignmentMarks'
/** How long Check meaning is waited for before the page stops polling (the run itself continues on the server). */
const JUDGE_WAIT_MS = 10 * 60_000
/** A passage being typed in is aligned again once the typing pauses this long. */
const ENSURE_AFTER_TYPING_MS = 1200

/** Which kinds of alignment mark are painted (the view's legend toggles them). */
export interface AlignmentMarks {
  /** Issues (number/entity checks, untranslated text) and confident possible mistranslations: red wavy. */
  issues: boolean
  /** Words with no counterpart on the other side (possible omissions / additions): orange dotted. */
  gaps: boolean
  /** Partial equivalents and low-confidence mistranslation verdicts from the judge: blue dashed. */
  partial: boolean
}
const DEFAULT_MARKS: AlignmentMarks = { issues: true, gaps: true, partial: false }

/** An issue in a chunk, for the document's issue list (navigation). */
export interface DocumentIssue { chunkId: number; issue: AlignmentIssue }

interface ChunkAlignment {
  src: string
  tgt: string
  alignment: TextAlignment
  classification: AlignmentClassification
}

const TYPE_NOTE: Partial<Record<GroupType, string>> = {
  omission: 'No counterpart in the translation (possible omission)',
  addition: 'No counterpart in the source (possible addition)',
  partial: 'Partial equivalent: more general, more specific, or a nuance lost or added',
  paraphrase: 'Paraphrase: same meaning in different wording',
  shifted: 'Possible mistranslation',
}

export interface JudgeInfo {
  /** The judge the server will run (absent from older servers: clef). */
  judge?: { name: JudgeName; label: string }
  estimate: { chunks: number; groups: number; usd: number }
  capUsd: number
  run: {
    id: number; status: string; startedAt: string; completedAt: string | null; error: string | null
    summary: { groupsJudged?: number; mistranslations?: number; usd?: number; truncated?: boolean } | null
  } | null
  error?: string
}

interface StoredRow {
  chunkId: number
  model: string
  sourceHash: string
  targetHash: string
  alignment: Pick<TextAlignment, 'srcWords' | 'tgtWords' | 'links'>
  classification?: AlignmentClassification | null
}

/**
 * `isLatestDraft(chunkId)`: whether the text on screen may be stored as the chunk's alignment (the stored alignment, one
 * per chunk, is what Check meaning judges). The translation side's marks are drawn by the editor (`setDraftSurface`).
 */
export function useAlignmentView(document: Ref<Document | null>, translations: Ref<Record<number, string>>, active: Ref<boolean>,
  isLatestDraft: (chunkId: number) => boolean = () => true) {
  const aligner = useAligner()
  const enabled = ref(readStored())
  const { userType } = useUser()
  /** Storing alignments and running the (paid) judge need a signed-in user; the public user is read-only. */
  const signedIn = computed(() => userType.value !== 'public')
  const byChunk = shallowRef(new Map<number, ChunkAlignment>())
  const computing = ref(new Set<number>())
  let stored = new Map<number, StoredRow>()
  let storedLoad: { docId: number; done: Promise<void> } | null = null
  const visible = new Set<number>()
  /** Per chunk, the newest draft handed to `alignAndStore` (saved, accepted from the agent, or current on open). */
  const latestDraft = new Map<number, string>()
  /** Pending PUTs of freshly computed alignments (the judge must wait for them to be stored). */
  const pendingPuts = new Set<Promise<unknown>>()
  /** Latest judge estimate / run for the document, and the in-browser part of starting one. */
  const judge = ref<JudgeInfo | null>(null)
  const judgeBusy = ref<'aligning' | 'judging' | null>(null)
  const alignAllProgress = ref<{ done: number; total: number } | null>(null)
  /** Note for the word under the pointer (issue message or group type), positioned in viewport coordinates. */
  const hoverNote = ref<{ text: string; x: number; y: number; issue: boolean } | null>(null)

  const on = computed(() => enabled.value && active.value)
  const marks = ref<AlignmentMarks>(readMarks())
  /** Issues of chunks not aligned in this browser yet, from their stored (server) classification when the draft matches. */
  const storedIssues = shallowRef(new Map<number, AlignmentIssue[]>())
  /** The last Check meaning outcome or failure, for a message outside the menu. */
  const judgeOutcome = ref<{ text: string; error: boolean } | null>(null)

  function readMarks(): AlignmentMarks {
    try {
      return { ...DEFAULT_MARKS, ...(JSON.parse(localStorage.getItem(MARKS_KEY) ?? '{}') as Partial<AlignmentMarks>) }
    } catch {
      return { ...DEFAULT_MARKS }
    }
  }

  function setMark(kind: keyof AlignmentMarks, show: boolean) {
    marks.value = { ...marks.value, [kind]: show }
    try {
      localStorage.setItem(MARKS_KEY, JSON.stringify(marks.value))
    } catch { /* private mode */ }
    paintClassification()
  }

  function readStored() {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1'
    } catch {
      return false
    }
  }

  function toggle() {
    enabled.value = !enabled.value
    try {
      localStorage.setItem(STORAGE_KEY, enabled.value ? '1' : '0')
    } catch { /* private mode */ }
  }

  const sourceEl = (chunkId: number) =>
    window.document.querySelector<HTMLElement>(`.translation-chunk-text[data-chunk-id="${chunkId}"]`)
  /** The translation editor, which draws the translation side's marks (the source side uses CSS highlights). */
  let surface: DraftSurface | null = null
  function setDraftSurface(s: DraftSurface | null) {
    surface = s
    paintClassification()
    paintEntityCounterparts()
  }

  /** One named highlight on both sides: DOM ranges in the source, passage spans in the editor. */
  function paint(name: string, src: Range[], tgt: PassageSpan[], retain?: number[]) {
    setHighlight(name, src)
    surface?.setMarks(name, tgt, retain)
  }

  /** The passage's translation as the editor shows it (the marks' offsets are into this text). */
  const tgtText = (id: number) => surface?.text(id) ?? translations.value[id] ?? ''

  /**
   * Whether an alignment of `tgt` may be stored as the chunk's (one per chunk, what Check meaning judges): only the saved
   * draft's — text typed but not saved is aligned for the view, never stored (storing it would drop judge verdicts).
   */
  const mayStore = (id: number, tgt: string) =>
    isLatestDraft(id) && tgt === (document.value?.chunks.find((c) => c.id === id)?.translation ?? '')

  /** Chunk `id`'s translation-side word spans for word indexes `idx`. */
  function tgtSpans(id: number, e: ChunkAlignment, idx: readonly number[]): PassageSpan[] {
    return idx.flatMap((k) => {
      const w = e.alignment.tgtWords[k]
      return w ? [{ chunkId: id, from: w[0], to: w[1] }] : []
    })
  }

  /** Stored alignments of the document, fetched once; concurrent callers share the request. */
  function loadStored(docId: number): Promise<void> {
    if (storedLoad?.docId !== docId) {
      const rows = new Map<number, StoredRow>()
      stored = rows
      storedLoad = {
        docId,
        done: fetch(`/api/aligner/document/${docId}`)
          .then(async (res) => {
            if (res.ok) for (const r of (await res.json()) as StoredRow[]) rows.set(r.chunkId, r)
          })
          .catch(() => { /* offline: compute locally */ }),
      }
    }
    return storedLoad.done
  }

  /** The chunk's entity mentions with a preferred translation (own, else the document-scope parent's). */
  function chunkEntities(chunkId: number): Array<{ text: string; preferred: string }> {
    const doc = document.value
    const chunk = doc?.chunks.find((c) => c.id === chunkId)
    if (!doc || !chunk) return []
    const parents = new Map(doc.entities.map((e) => [e.id, e]))
    return chunk.entities.flatMap((e) => {
      const preferred = e.preferredTranslation ?? (e.parentId != null ? parents.get(e.parentId)?.preferredTranslation : null)
      return e.extractedText && preferred ? [{ text: e.extractedText, preferred }] : []
    })
  }

  function classifyInput(chunkId: number, src: string, tgt: string, a: TextAlignment) {
    return { srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en',
      srcWords: a.srcWords, tgtWords: a.tgtWords, links: a.links, entities: chunkEntities(chunkId) }
  }

  function classifyLocally(chunkId: number, src: string, tgt: string, a: TextAlignment): AlignmentClassification {
    return classifyAlignment(classifyInput(chunkId, src, tgt, a))
  }

  /** Install (or replace) a chunk's classification if its texts are still the ones on screen. */
  async function setEntry(id: number, entry: ChunkAlignment) {
    if ((sourceEl(id)?.textContent ?? '') !== entry.src || (translations.value[id] ?? '') !== entry.tgt) return
    byChunk.value.set(id, entry)
    triggerRef(byChunk)
    await nextTick()
    paintClassification()
    paintSelection()
    paintEntityCounterparts()
  }

  /**
   * Issues of every chunk whose stored alignment matches its current draft — chunks not aligned in this browser yet
   * included — so the document's issue count and navigation cover the whole document, not only what was scrolled past.
   */
  let indexGen = 0
  async function refreshIssueIndex() {
    const doc = document.value
    if (!doc || !on.value) return
    const gen = ++indexGen
    await loadStored(doc.id)
    const next = new Map<number, AlignmentIssue[]>()
    for (const c of doc.chunks) {
      const row = stored.get(c.id)
      const tgt = translations.value[c.id] ?? c.translation ?? ''
      if (!row?.classification || row.model !== MODEL_ID || !tgt.trim()) continue
      if (row.targetHash !== (await sha256Hex(tgt))) continue
      next.set(c.id, confidentIssues(row.classification))
    }
    if (gen === indexGen) storedIssues.value = next
  }
  let indexTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleIssueIndex = () => {
    if (indexTimer) clearTimeout(indexTimer)
    indexTimer = setTimeout(() => { indexTimer = null; void refreshIssueIndex() }, 600)
  }

  /** Re-read stored alignments (after the judge ran) and apply their classifications to the chunks shown. */
  async function refreshStored() {
    const doc = document.value
    if (!doc) return
    storedLoad = null
    await loadStored(doc.id)
    for (const [id, e] of byChunk.value) {
      const row = stored.get(id)
      if (row?.classification && row.model === e.alignment.model) {
        const [sh, th] = await Promise.all([sha256Hex(e.src), sha256Hex(e.tgt)])
        if (row.sourceHash === sh && row.targetHash === th) await setEntry(id, { ...e, classification: row.classification })
      }
    }
    await refreshIssueIndex()
  }

  /** Make sure chunk `id` has an alignment for its current source text and draft. */
  async function ensure(id: number) {
    const doc = document.value
    if (!on.value || !doc) return
    const src = sourceEl(id)?.textContent ?? ''
    const tgt = translations.value[id] ?? ''
    if (!src.trim() || !tgt.trim()) return
    const cur = byChunk.value.get(id)
    if (cur && cur.src === src && cur.tgt === tgt) return
    if (computing.value.has(id)) return
    computing.value = new Set(computing.value).add(id)
    try {
      await loadStored(doc.id)
      const [sh, th] = await Promise.all([sha256Hex(src), sha256Hex(tgt)])
      const row = stored.get(id)
      if (row && row.model === MODEL_ID && row.sourceHash === sh && row.targetHash === th) {
        const alignment: TextAlignment = { model: row.model, ...row.alignment }
        aligner.prime(src, tgt, alignment)
        // Re-run the deterministic rules (they may have improved since this was stored), keeping the stored judge verdicts.
        const fresh = reclassify(classifyInput(id, src, tgt, alignment), row.classification ?? null)
        await setEntry(id, { src, tgt, alignment, classification: fresh })
        // Re-send when the stored copy is missing (stored before migration 0023 added texts) or out of date, so the
        // server's classification, the meaning check and agent follow-up see the same. No re-alignment needed.
        const stale = !row.classification || JSON.stringify(row.classification.issues) !== JSON.stringify(fresh.issues)
        if (stale && signedIn.value && mayStore(id, tgt)) save(id, src, tgt, sh, th, alignment)
      } else {
        const alignment = await aligner.align(src, tgt)
        // deterministic classification right away; the server's (authoritative, same library) replaces it once stored
        await setEntry(id, { src, tgt, alignment, classification: classifyLocally(id, src, tgt, alignment) })
        if (mayStore(id, tgt)) {
          stored.set(id, { chunkId: id, model: alignment.model, sourceHash: sh, targetHash: th,
            alignment: { srcWords: alignment.srcWords, tgtWords: alignment.tgtWords, links: alignment.links } })
          if (signedIn.value) save(id, src, tgt, sh, th, alignment)
        }
      }
    } catch (e) {
      if (String(e) !== 'Error: cancelled') console.warn('[aligner]', e)
    } finally {
      doneComputing(id, tgt)
    }
  }

  /**
   * One alignment per chunk runs at a time (`computing`), and requests for a busy chunk are not queued: when a run ends,
   * catch up with whatever changed meanwhile — a newer saved/accepted draft to store, or a different draft on screen
   * for the view. Only on a text change, so a failing alignment is not retried in a loop.
   */
  function doneComputing(id: number, done: string) {
    const s = new Set(computing.value)
    s.delete(id)
    computing.value = s
    const want = latestDraft.get(id)
    if (want != null && want !== done) void alignInBackground(id, want)
    else if (on.value && visible.has(id) && (translations.value[id] ?? '') !== done) void ensure(id)
  }

  /**
   * Align chunk `id` against draft `tgt` and store it, view on or off, unless an up-to-date alignment is stored (or the
   * chunk is being aligned already). Signed-in users only: the public user cannot store. Rejects with 'cancelled' when
   * the aligner's queue is cleared.
   */
  async function alignAndStore(id: number, tgt: string) {
    const doc = document.value
    if (!doc || !signedIn.value || aligner.status.value === 'error' || !isLatestDraft(id)) return
    const src = sourceEl(id)?.textContent ?? '' // the rendered source (the grid renders in every mode), as the view hashes it
    if (!src.trim() || !tgt.trim()) return
    latestDraft.set(id, tgt)
    if (computing.value.has(id)) return // the run in progress picks up `tgt` when it ends (afterCompute)
    computing.value = new Set(computing.value).add(id)
    try {
      await loadStored(doc.id)
      const [sh, th] = await Promise.all([sha256Hex(src), sha256Hex(tgt)])
      const row = stored.get(id)
      if (row && row.model === MODEL_ID && row.sourceHash === sh && row.targetHash === th) return
      const alignment = await aligner.align(src, tgt)
      if (latestDraft.get(id) !== tgt) return // superseded while aligning: don't store over the newer draft
      stored.set(id, { chunkId: id, model: alignment.model, sourceHash: sh, targetHash: th,
        alignment: { srcWords: alignment.srcWords, tgtWords: alignment.tgtWords, links: alignment.links } })
      if (on.value) await setEntry(id, { src, tgt, alignment, classification: classifyLocally(id, src, tgt, alignment) })
      save(id, src, tgt, sh, th, alignment)
    } finally {
      doneComputing(id, tgt)
    }
  }

  /** A draft changed by the user or the agent: align and store it now, so stored alignments keep up with edits. */
  async function alignInBackground(id: number, tgt: string) {
    try {
      await alignAndStore(id, tgt)
    } catch (e) {
      if (String(e) !== 'Error: cancelled') console.warn('[aligner]', e)
    }
  }

  /**
   * Document opened: align every chunk's current draft that has no up-to-date stored alignment, one chunk at a time
   * (the aligner runs newest request first, so chunks the view asks for meanwhile go ahead). Stops when the document
   * changes or the view unmounts; a chunk whose request was cancelled (view switched off) is asked for again.
   */
  let passGen = 0
  async function alignDocument() {
    const gen = ++passGen
    const doc = document.value
    if (!doc || !signedIn.value) return
    await loadStored(doc.id)
    for (const c of doc.chunks) {
      for (;;) {
        if (gen !== passGen || document.value?.id !== doc.id || aligner.status.value === 'error') return
        try {
          // the stored draft (unsaved edits are aligned once they are saved: onDraftChanged)
          const draft = c.translation
          await alignAndStore(c.id, draft ?? '')
          break
        } catch (e) {
          if (String(e) === 'Error: cancelled') continue
          console.warn('[aligner]', e)
          break
        }
      }
    }
  }

  // On opening a document (and once the user is known to be signed in): start the aligner in the background, so its
  // first use does not wait for the model, then fill in missing alignments. Deferred until the browser is idle, so the
  // document renders first (the pass reads the rendered source text). The public user's model loads only for the view.
  let idleHandle: number | null = null
  const whenIdle = (fn: () => void) =>
    typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 3000 }) : window.setTimeout(fn, 1500)
  const cancelIdle = (h: number) => (typeof cancelIdleCallback === 'function' ? cancelIdleCallback(h) : clearTimeout(h))
  watch([() => document.value?.id, signedIn, on], ([id, signed, v], prev) => {
    if (id == null || !(signed || v)) return
    aligner.preload()
    const [prevId, prevSigned] = prev ?? []
    if (!signed || (id === prevId && signed === prevSigned)) return // only the view toggled
    if (idleHandle != null) cancelIdle(idleHandle)
    idleHandle = whenIdle(() => {
      idleHandle = null
      void alignDocument()
    })
  }, { immediate: true })

  /** Store an alignment with its texts; the server classifies it, and its classification replaces the local one. */
  function save(id: number, src: string, tgt: string, sh: string, th: string, alignment: TextAlignment) {
    const body = { model: alignment.model, sourceHash: sh, targetHash: th, sourceText: src, targetText: tgt,
      alignment: { srcWords: alignment.srcWords, tgtWords: alignment.tgtWords, links: alignment.links } }
    const put = fetch(`/api/aligner/chunk/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(async (res) => {
            if (!res.ok) return
            const { classification } = (await res.json()) as { classification: AlignmentClassification | null }
            if (!classification) return
            const row = stored.get(id)
            if (row) row.classification = classification
            await setEntry(id, { src, tgt, alignment, classification })
            scheduleIssueIndex()
          })
          .catch(() => {})
          .finally(() => pendingPuts.delete(put))
    pendingPuts.add(put)
  }

  /**
   * Typed highlights from each shown chunk's classification: omissions (source) and additions (translation) underlined,
   * issues and judged mistranslations marked on both sides, partial / paraphrase (judge) marked lightly.
   */
  function paintClassification() {
    const names = ['align-omission', 'align-addition', 'align-issue', 'align-partial']
    const src: Record<string, Range[]> = Object.fromEntries(names.map((n) => [n, []]))
    const tgt: Record<string, PassageSpan[]> = Object.fromEntries(names.map((n) => [n, []]))
    /** Passages edited since they were aligned: their marks stay (faded) until the new alignment arrives. */
    const stale: number[] = []
    const show = marks.value
    if (on.value) {
      for (const [id, e] of byChunk.value) {
        const sEl = sourceEl(id)
        if (!sEl || sEl.textContent !== e.src) continue
        if (tgtText(id) !== e.tgt) {
          stale.push(id)
          continue
        }
        const a = e.alignment
        const add = (name: string, idx: readonly number[], side: 'src' | 'tgt') => {
          if (side === 'tgt') {
            tgt[name]!.push(...tgtSpans(id, e, idx))
            return
          }
          for (const k of idx) {
            const w = a.srcWords[k]
            const r = w && rangeFor(sEl, w[0], w[1])
            if (r) src[name]!.push(r)
          }
        }
        // Confident mistranslations are issues too (confidentIssues), so they are painted once, below.
        for (const g of e.classification.groups) {
          if (g.type === 'omission' && show.gaps) add('align-omission', g.src, 'src')
          else if (g.type === 'addition' && show.gaps) add('align-addition', g.tgt, 'tgt')
          else if (show.partial && (g.type === 'partial' || (g.type === 'shifted' && (g.pShift ?? 1) < MISTRANSLATION_MIN_P))) {
            add('align-partial', g.src, 'src'); add('align-partial', g.tgt, 'tgt')
          } // paraphrase: the sense is kept, nothing to mark
        }
        if (show.issues) for (const i of confidentIssues(e.classification)) { add('align-issue', i.src, 'src'); add('align-issue', i.tgt, 'tgt') }
      }
    }
    for (const name of names) paint(name, src[name]!, tgt[name]!, stale)
    setHighlight('align-unaligned', []) // superseded by the typed highlights
  }

  function clearHover() {
    paint('align-hover', [], [])
    paint('align-focus', [], [])
    hoverNote.value = null
  }

  /** The issue or notable group type covering word `k` on one side of a chunk, as a short note. */
  function noteFor(e: ChunkAlignment, side: 'src' | 'tgt', k: number): { text: string; issue: boolean } | null {
    const issue = confidentIssues(e.classification).find((i) => (side === 'src' ? i.src : i.tgt).includes(k))
    if (issue) return { text: issue.message, issue: true }
    const g = e.classification.groups.find((x) => (side === 'src' ? x.src : x.tgt).includes(k))
    const base = g && TYPE_NOTE[g.type]
    if (!g || !base) return null
    const confident = g.type !== 'shifted' || (g.pShift ?? 1) >= MISTRANSLATION_MIN_P
    const label = confident ? base : 'Possibly mistranslated (low confidence)'
    return { text: isJudged(g) && g.p != null ? `${label} (${Math.round((g.type === 'shifted' ? g.pShift ?? g.p : g.p) * 100)}%)` : label, issue: g.type === 'shifted' && confident }
  }

  /** Pointer over a source chunk or an aligned draft: highlight the word under it and its counterparts. */
  function onMouseMove(e: MouseEvent) {
    if (!on.value) return
    const target = e.target as HTMLElement | null
    const srcBox = target?.closest<HTMLElement>('.translation-chunk-text[data-chunk-id]')
    const hit = srcBox ? null : surface?.contains(target) ? surface.hit(e.clientX, e.clientY) : null
    const id = srcBox ? Number(srcBox.dataset.chunkId) : hit?.chunkId ?? NaN
    const entry = byChunk.value.get(id)
    if (!entry || (srcBox ? srcBox.textContent !== entry.src : tgtText(id) !== entry.tgt)) return clearHover()
    const off = srcBox ? offsetAtPoint(srcBox, e.clientX, e.clientY) : hit?.offset ?? null
    const a = entry.alignment
    const word = off == null ? null : wordAtOffset(srcBox ? a.srcWords : a.tgtWords, off)
    if (word == null) return clearHover()
    const sEl = sourceEl(id)
    const side = (l: readonly number[]) => (srcBox ? l[0]! : l[1]!)
    const across = (l: readonly number[]) => (srcBox ? l[1]! : l[0]!)
    const hits = new Set(a.links.filter((l) => side(l) === word).map(across))
    // The hovered word plus every word on its side that shares a counterpart (美国 宇航 局 ↔ NASA): the unit being matched.
    const group = hits.size ? new Set(a.links.filter((l) => hits.has(across(l))).map(side)) : new Set<number>()
    const srcRanges = (idx: Iterable<number>) =>
      sEl ? [...idx].flatMap((k) => rangeFor(sEl, ...a.srcWords[k]!) ?? []) : []
    if (srcBox) {
      paint('align-focus', srcRanges(group), [])
      paint('align-hover', [], tgtSpans(id, entry, [...hits]))
    } else {
      paint('align-focus', [], tgtSpans(id, entry, [...group]))
      paint('align-hover', srcRanges(hits), [])
    }
    const note = noteFor(entry, srcBox ? 'src' : 'tgt', word)
    hoverNote.value = note ? { ...note, x: e.clientX, y: e.clientY } : null
  }

  /**
   * Text selected inside one source chunk or one aligned draft: highlight every counterpart on the other side, adjacent
   * words merged into stretches (selection-based counterpart of the hover highlight).
   */
  function paintSelection() {
    const clear = () => paint('align-selection', [], [])
    if (!on.value) return clear()
    // a selection in the translation editor (its own selection model), else a DOM selection in a source passage
    const inEditor = surface?.selection() ?? null
    if (inEditor) {
      const entry = byChunk.value.get(inEditor.chunkId)
      const sEl = sourceEl(inEditor.chunkId)
      if (!entry || !sEl || tgtText(inEditor.chunkId) !== entry.tgt) return clear()
      const a = entry.alignment
      const runs = counterpartRuns(a.links, 'tgt', wordsInRange(a.tgtWords, inEditor.from, inEditor.to))
      return paint('align-selection', runs.flatMap(([f, l]) => rangeFor(sEl, a.srcWords[f]![0], a.srcWords[l]![1]) ?? []), [])
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) return clear()
    const r = sel.getRangeAt(0)
    const anc = r.commonAncestorContainer
    const el = anc.nodeType === Node.ELEMENT_NODE ? (anc as Element) : anc.parentElement
    const box = el?.closest<HTMLElement>('.translation-chunk-text[data-chunk-id]')
    const id = box ? Number(box.dataset.chunkId) : NaN
    const entry = byChunk.value.get(id)
    if (!box || !entry || box.textContent !== entry.src || tgtText(id) !== entry.tgt) return clear()
    const a = entry.alignment
    const start = textOffset(box, r.startContainer, r.startOffset)
    const end = textOffset(box, r.endContainer, r.endOffset)
    const runs = counterpartRuns(a.links, 'src', wordsInRange(a.srcWords, start, end))
    paint('align-selection', [], runs.map(([f, l]) => ({ chunkId: id, from: a.tgtWords[f]![0], to: a.tgtWords[l]![1] })))
  }
  window.document.addEventListener('selectionchange', paintSelection)

  // Chunk source elements register themselves (template ref callback), so visibility is tracked from the moment they
  // mount, whatever order the document, drafts and DOM arrive in.
  const sources = new Map<number, Element>()
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    for (const en of entries) {
      const id = Number((en.target as HTMLElement).dataset.chunkId)
      if (en.isIntersecting) {
        visible.add(id)
        void ensure(id)
      } else visible.delete(id)
    }
  }, { rootMargin: '200px 0px' })

  function registerSource(chunkId: number, el: Element | null) {
    const prev = sources.get(chunkId)
    if (prev === el) return
    if (prev) {
      observer?.unobserve(prev)
      sources.delete(chunkId)
      visible.delete(chunkId)
    }
    if (el) {
      sources.set(chunkId, el)
      observer?.observe(el)
    }
  }

  /**
   * Counterparts in the drafts of the source spans given (the mentions of a clicked entity), highlighted like the
   * mentions themselves; none clears it.
   */
  let entitySpans: (() => Element[]) | null = null
  function highlightSourceCounterparts(spans: (() => Element[]) | null) {
    entitySpans = spans
    paintEntityCounterparts()
  }
  /** Also re-run when a chunk's alignment arrives or changes (setEntry), so the highlight follows edits. */
  function paintEntityCounterparts() {
    const spans: PassageSpan[] = []
    if (on.value && entitySpans) {
      for (const span of entitySpans()) {
        const box = span.closest<HTMLElement>('.translation-chunk-text[data-chunk-id]')
        const id = box ? Number(box.dataset.chunkId) : NaN
        const entry = byChunk.value.get(id)
        if (!box || !entry || box.textContent !== entry.src || tgtText(id) !== entry.tgt) continue
        const r = window.document.createRange()
        r.selectNodeContents(span)
        const a = entry.alignment
        const words = wordsInRange(a.srcWords, textOffset(box, r.startContainer, r.startOffset), textOffset(box, r.endContainer, r.endOffset))
        for (const [f, l] of counterpartRuns(a.links, 'src', words)) spans.push({ chunkId: id, from: a.tgtWords[f]![0], to: a.tgtWords[l]![1] })
      }
    }
    paint('align-entity', [], spans)
  }

  watch(on, async (v) => {
    await nextTick()
    if (v) scheduleIssueIndex()
    if (v) for (const id of visible) void ensure(id)
    else {
      clearHover()
      aligner.cancelPending()
    }
    paintClassification()
    paintSelection()
  }, { immediate: true })

  // Drafts arrive after the chunks render and change as the user types: re-check the chunks on screen, a passage being
  // typed in once the typing pauses (its marks stay, faded, meanwhile).
  const ensureTimers = new Map<number, ReturnType<typeof setTimeout>>()
  watch(translations, () => {
    for (const id of visible) {
      const e = byChunk.value.get(id)
      if (!e) {
        void ensure(id)
        continue
      }
      if (e.tgt === (translations.value[id] ?? '')) continue
      clearTimeout(ensureTimers.get(id))
      ensureTimers.set(id, setTimeout(() => { ensureTimers.delete(id); void ensure(id) }, ENSURE_AFTER_TYPING_MS))
    }
    paintClassification()
    scheduleIssueIndex()
  }, { deep: true })

  // Re-observe when the chunk list changes (document loaded / switched).
  watch(() => document.value?.chunks.map((c) => c.id).join(','), async () => {
    byChunk.value = new Map()
    storedIssues.value = new Map()
    scheduleIssueIndex()
    await nextTick()
    paintClassification()
  })

  onUnmounted(() => {
    passGen++
    judgeWaitGen++
    if (indexTimer) clearTimeout(indexTimer)
    if (flashTimer) clearTimeout(flashTimer)
    for (const t of ensureTimers.values()) clearTimeout(t)
    setHighlight('align-flash', [])
    setHighlight('align-entity', [])
    if (idleHandle != null) cancelIdle(idleHandle)
    observer?.disconnect()
    window.document.removeEventListener('selectionchange', paintSelection)
    setHighlight('align-selection', [])
    clearHover()
    for (const n of ['align-unaligned', 'align-omission', 'align-addition', 'align-issue', 'align-partial']) setHighlight(n, [])
    aligner.cancelPending()
  })

  const isAligned = (chunkId: number) => {
    const e = byChunk.value.get(chunkId)
    return !!e && e.tgt === (translations.value[chunkId] ?? '')
  }

  async function loadJudge() {
    const doc = document.value
    if (!doc) return
    try {
      const res = await fetch(`/api/aligner/document/${doc.id}/judge`)
      if (res.ok) judge.value = (await res.json()) as JudgeInfo
    } catch { /* offline */ }
  }

  /** Align every chunk that has a draft (not only those on screen) and wait until all are stored. */
  async function alignAll() {
    const doc = document.value
    if (!doc) return
    const ids = doc.chunks.filter((c) => (translations.value[c.id] ?? '').trim()).map((c) => c.id)
    alignAllProgress.value = { done: 0, total: ids.length }
    for (const id of ids) {
      await ensure(id)
      while (computing.value.has(id)) await new Promise((r) => setTimeout(r, 250)) // started by the observer
      alignAllProgress.value = { done: alignAllProgress.value.done + 1, total: ids.length }
    }
    await Promise.all([...pendingPuts])
    alignAllProgress.value = null
  }

  /**
   * What a judgement would cover, from this browser's alignments: groups not yet judged in the chunks aligned here, and
   * chunks with a draft still to align (the server's estimate only sees stored alignments, i.e. none when signed out).
   */
  const localEstimate = computed(() => {
    const doc = document.value
    let groups = 0, aligned = 0, pending = 0
    for (const c of doc?.chunks ?? []) {
      if (!(translations.value[c.id] ?? '').trim()) continue
      const e = byChunk.value.get(c.id)
      if (!e || e.tgt !== translations.value[c.id]) { pending++; continue }
      aligned++
      groups += e.classification.groups.filter((g) => g.by === 'rule' && isContentGroup(g, g.type)).length
    }
    const spec = JUDGES[judge.value?.judge?.name ?? DEFAULT_JUDGE]
    return { groups, chunks: aligned, pendingChunks: pending, usd: (groups * spec.tokensPerGroup * spec.pricePerM) / 1e6 }
  })

  /** Judgement of the whole document: align what is missing, start the run, wait for it, show the verdicts. */
  let judgeWaitGen = 0
  async function startJudge() {
    const doc = document.value
    if (!doc || judgeBusy.value) return
    judgeOutcome.value = null
    if (!signedIn.value) {
      judge.value = { ...(judge.value ?? { estimate: { chunks: 0, groups: 0, usd: 0 }, capUsd: 1, run: null }), error: 'Sign in to run the meaning check.' }
      judgeOutcome.value = { text: 'Sign in to run the meaning check.', error: true }
      return
    }
    const gen = ++judgeWaitGen
    try {
      judgeBusy.value = 'aligning'
      await alignAll()
      judgeBusy.value = 'judging'
      const res = await fetch(`/api/aligner/document/${doc.id}/judge`, { method: 'POST' })
      if (res.status === 401) throw new Error('Sign in to run the meaning check.')
      if (!res.ok && res.status !== 409) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        if (res.status === 400 && body.error?.startsWith('Nothing to judge')) {
          // not a failure: every aligned word group already has a verdict
          judgeOutcome.value = { text: 'Check meaning: nothing new to judge — every aligned passage already has its verdicts.', error: false }
          return
        }
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const deadline = Date.now() + JUDGE_WAIT_MS
      for (;;) {
        await new Promise((r) => setTimeout(r, 4000))
        if (gen !== judgeWaitGen) return // the view went away
        await loadJudge()
        if (judge.value?.run && judge.value.run.status !== 'in_progress') break
        if (Date.now() > deadline) throw new Error('Check meaning is still running on the server; reopen the document later to see its results.')
      }
      await refreshStored()
      const run = judge.value?.run
      const sum = run?.summary
      if (run?.status === 'completed' && sum) {
        const n = sum.mistranslations ?? 0
        judgeOutcome.value = {
          text: `Check meaning: ${sum.groupsJudged ?? 0} word groups judged, ${n === 0 ? 'no possible mistranslations' : `${n} possible mistranslation${n === 1 ? '' : 's'} (marked in red; sent to the translation agent)`}`
            + `${sum.truncated ? ', stopped at the cost cap' : ''} · $${(sum.usd ?? 0).toFixed(3)}`,
          error: false,
        }
      } else if (run) {
        judgeOutcome.value = { text: `Check meaning ${run.status}${run.error ? `: ${run.error}` : ''}`, error: true }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      judge.value = { ...(judge.value ?? { estimate: { chunks: 0, groups: 0, usd: 0 }, capUsd: 1, run: null }), error: message }
      judgeOutcome.value = { text: `Check meaning failed: ${message}`, error: true }
    } finally {
      judgeBusy.value = null
      alignAllProgress.value = null
    }
  }

  watch([on, () => document.value?.id], ([v]) => {
    if (v) void loadJudge()
  }, { immediate: true })

  /** Issues of a chunk's current alignment (for the chunk's issue chip). */
  const chunkIssues = (chunkId: number): AlignmentIssue[] => {
    const e = byChunk.value.get(chunkId)
    return e && e.tgt === (translations.value[chunkId] ?? '') ? confidentIssues(e.classification) : []
  }

  /** Every known issue of the document in reading order: aligned here, else from the stored classification. */
  const documentIssues = computed<DocumentIssue[]>(() => {
    if (!on.value) return []
    const out: DocumentIssue[] = []
    for (const c of document.value?.chunks ?? []) {
      const issues = isAligned(c.id) ? chunkIssues(c.id) : storedIssues.value.get(c.id) ?? []
      for (const issue of issues) out.push({ chunkId: c.id, issue })
    }
    return out
  })

  /** Briefly emphasise an issue's words on both sides (from the issue list, a chunk's chip, or navigation). */
  let flashTimer: ReturnType<typeof setTimeout> | null = null
  function flashIssue(chunkId: number, issue: AlignmentIssue): DOMRect | null {
    const e = byChunk.value.get(chunkId)
    const sEl = sourceEl(chunkId)
    if (!e || !sEl) return null
    const src = issue.src.flatMap((k) => { const w = e.alignment.srcWords[k]; return (w && rangeFor(sEl, w[0], w[1])) || [] })
    const tgt = tgtText(chunkId) === e.tgt ? tgtSpans(chunkId, e, issue.tgt) : []
    paint('align-flash', src, tgt)
    if (flashTimer) clearTimeout(flashTimer)
    flashTimer = setTimeout(() => paint('align-flash', [], []), 2400)
    // where the flagged words are, to bring them on screen
    return src[0]?.getBoundingClientRect() ?? (tgt[0] && surface?.rect(tgt[0])) ?? null
  }

  /** Scroll to a document issue and flash its words once the chunk is aligned (it may not be until it is on screen). */
  let goGen = 0
  async function goToIssue(target: DocumentIssue) {
    const el = sourceEl(target.chunkId)
    if (!el) return
    const gen = ++goGen // a newer navigation supersedes this one
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    for (let t = 0; t < 40 && gen === goGen; t++) {
      const issues = chunkIssues(target.chunkId)
      const match = issues.find((i) => i.message === target.issue.message)
      const r = match && flashIssue(target.chunkId, match)
      if (r) {
        // the passage can be taller than the screen: bring the flagged words themselves to the middle
        window.scrollBy({ top: r.top - window.innerHeight / 2, behavior: 'smooth' })
        return
      }
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  return {
    alignmentMarks: marks,
    setAlignmentMark: setMark,
    documentIssues,
    goToIssue,
    flashIssue,
    judgeOutcome,
    alignmentEnabled: enabled,
    alignmentHoverNote: hoverNote,
    chunkAlignmentIssues: chunkIssues,
    refreshStoredAlignments: refreshStored,
    judgeInfo: judge,
    judgeSignedIn: signedIn,
    judgeLocalEstimate: localEstimate,
    judgeBusy,
    alignAllProgress,
    startJudge,
    loadJudge,
    alignmentOn: on,
    toggleAlignment: toggle,
    alignmentComputing: computing,
    isAligned,
    alignerStatus: aligner.status,
    alignerProgress: aligner.progress,
    alignerDevice: aligner.device,
    alignerError: aligner.error,
    onAlignmentMouseMove: onMouseMove,
    onAlignmentMouseLeave: clearHover,
    setDraftSurface,
    paintAlignmentSelection: paintSelection,
    /** Redraw the marks (the editor patched passage texts in). */
    repaintAlignment: () => { paintClassification(); paintSelection(); paintEntityCounterparts() },
    registerAlignmentSource: registerSource,
    alignInBackground,
    highlightSourceCounterparts,
  }
}
