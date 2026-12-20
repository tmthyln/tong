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
 * `isLatestDraft(chunkId)`: whether the chunk shows its newest draft. An older draft opened from the history is aligned
 * for the view but never stored: the stored alignment (one per chunk) is what Check meaning judges.
 */
export function useAlignmentView(document: Ref<Document | null>, translations: Ref<Record<number, string>>, active: Ref<boolean>,
  isLatestDraft: (chunkId: number) => boolean = () => true) {
  const aligner = useAligner()
  const enabled = ref(readStored())
  const editingChunkId = ref<number | null>(null)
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
  const draftEl = (chunkId: number) =>
    window.document.querySelector<HTMLElement>(`.aligned-draft[data-chunk-id="${chunkId}"]`)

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
  }

  /** Make sure chunk `id` has an alignment for its current source text and draft. */
  async function ensure(id: number) {
    const doc = document.value
    if (!on.value || !doc) return
    const src = sourceEl(id)?.textContent ?? ''
    const tgt = translations.value[id] ?? ''
    if (!src.trim() || !tgt.trim() || editingChunkId.value === id) return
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
        if (stale && signedIn.value && isLatestDraft(id)) save(id, src, tgt, sh, th, alignment)
      } else {
        const alignment = await aligner.align(src, tgt)
        // deterministic classification right away; the server's (authoritative, same library) replaces it once stored
        await setEntry(id, { src, tgt, alignment, classification: classifyLocally(id, src, tgt, alignment) })
        if (isLatestDraft(id)) {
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
    if (!doc || !signedIn.value || aligner.status.value === 'error') return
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
        if (editingChunkId.value === c.id) break // unsaved; aligned when saved (onDraftChanged)
        try {
          const draft = isLatestDraft(c.id) ? translations.value[c.id] ?? c.translation : c.translation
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
    const sets: Record<string, Range[]> = { 'align-omission': [], 'align-addition': [], 'align-issue': [], 'align-partial': [] }
    if (on.value) {
      for (const [id, e] of byChunk.value) {
        const sEl = sourceEl(id), tEl = draftEl(id)
        if (!sEl || sEl.textContent !== e.src || translations.value[id] !== e.tgt) continue
        const a = e.alignment
        const add = (name: string, idx: readonly number[], side: 'src' | 'tgt') => {
          const el = side === 'src' ? sEl : tEl
          if (!el) return
          for (const k of idx) {
            const w = (side === 'src' ? a.srcWords : a.tgtWords)[k]
            const r = w && rangeFor(el, w[0], w[1])
            if (r) sets[name]!.push(r)
          }
        }
        for (const g of e.classification.groups) {
          if (g.type === 'omission') add('align-omission', g.src, 'src')
          else if (g.type === 'addition') add('align-addition', g.tgt, 'tgt')
          else if (g.type === 'shifted' && (g.pShift ?? 1) >= MISTRANSLATION_MIN_P) { add('align-issue', g.src, 'src'); add('align-issue', g.tgt, 'tgt') }
          else if (g.type === 'shifted') { add('align-partial', g.src, 'src'); add('align-partial', g.tgt, 'tgt') } // low confidence
          else if (g.type === 'partial' || g.type === 'paraphrase') { add('align-partial', g.src, 'src'); add('align-partial', g.tgt, 'tgt') }
        }
        for (const i of confidentIssues(e.classification)) { add('align-issue', i.src, 'src'); add('align-issue', i.tgt, 'tgt') }
      }
    }
    for (const [name, ranges] of Object.entries(sets)) setHighlight(name, ranges)
    setHighlight('align-unaligned', []) // superseded by the typed highlights
  }

  function clearHover() {
    setHighlight('align-hover', [])
    setHighlight('align-focus', [])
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
    const tgtBox = srcBox ? null : target?.closest<HTMLElement>('.aligned-draft[data-chunk-id]')
    const box = srcBox ?? tgtBox
    const id = box ? Number(box.dataset.chunkId) : NaN
    const entry = byChunk.value.get(id)
    if (!box || !entry || box.textContent !== (srcBox ? entry.src : entry.tgt)) return clearHover()
    const off = offsetAtPoint(box, e.clientX, e.clientY)
    const a = entry.alignment
    const word = off == null ? null : wordAtOffset(srcBox ? a.srcWords : a.tgtWords, off)
    if (word == null) return clearHover()
    const other = srcBox ? draftEl(id) : sourceEl(id)
    const otherWords = srcBox ? a.tgtWords : a.srcWords
    const side = (l: readonly number[]) => (srcBox ? l[0]! : l[1]!)
    const across = (l: readonly number[]) => (srcBox ? l[1]! : l[0]!)
    const hits = new Set(a.links.filter((l) => side(l) === word).map(across))
    // The hovered word plus every word on its side that shares a counterpart (美国 宇航 局 ↔ NASA): the unit being matched.
    const group = hits.size ? new Set(a.links.filter((l) => hits.has(across(l))).map(side)) : new Set<number>()
    const words = srcBox ? a.srcWords : a.tgtWords
    setHighlight('align-focus', [...group].flatMap((k) => rangeFor(box, ...words[k]!) ?? []))
    setHighlight('align-hover', other ? [...hits].flatMap((k) => rangeFor(other, ...otherWords[k]!) ?? []) : [])
    const note = noteFor(entry, srcBox ? 'src' : 'tgt', word)
    hoverNote.value = note ? { ...note, x: e.clientX, y: e.clientY } : null
  }

  /**
   * Text selected inside one source chunk or one aligned draft: highlight every counterpart on the other side, adjacent
   * words merged into stretches (selection-based counterpart of the hover highlight).
   */
  function paintSelection() {
    const sel = window.getSelection()
    if (!on.value || !sel || sel.isCollapsed || !sel.rangeCount) return setHighlight('align-selection', [])
    const r = sel.getRangeAt(0)
    const anc = r.commonAncestorContainer
    const el = anc.nodeType === Node.ELEMENT_NODE ? (anc as Element) : anc.parentElement
    const srcBox = el?.closest<HTMLElement>('.translation-chunk-text[data-chunk-id]')
    const box = srcBox ?? el?.closest<HTMLElement>('.aligned-draft[data-chunk-id]')
    const id = box ? Number(box.dataset.chunkId) : NaN
    const entry = byChunk.value.get(id)
    if (!box || !entry || box.textContent !== (srcBox ? entry.src : entry.tgt)) return setHighlight('align-selection', [])
    const a = entry.alignment
    const start = textOffset(box, r.startContainer, r.startOffset)
    const end = textOffset(box, r.endContainer, r.endOffset)
    const selected = wordsInRange(srcBox ? a.srcWords : a.tgtWords, start, end)
    const other = srcBox ? draftEl(id) : sourceEl(id)
    const otherWords = srcBox ? a.tgtWords : a.srcWords
    const runs = counterpartRuns(a.links, srcBox ? 'src' : 'tgt', selected)
    setHighlight('align-selection', other ? runs.flatMap(([f, l]) => rangeFor(other, otherWords[f]![0], otherWords[l]![1]) ?? []) : [])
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

  function startEdit(chunkId: number) {
    // A drag-selection inside the draft also ends in a click: keep the selection (and its highlight) instead of editing.
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && draftEl(chunkId)?.contains(sel.anchorNode)) return
    editingChunkId.value = chunkId
    clearHover()
    nextTick(() => {
      window.document.querySelector<HTMLTextAreaElement>(`.translation-chunk-input[data-chunk-id="${chunkId}"] textarea`)?.focus()
    })
  }

  function stopEdit(chunkId: number) {
    if (editingChunkId.value === chunkId) editingChunkId.value = null
    if (on.value) nextTick(() => void ensure(chunkId))
  }

  watch(on, async (v) => {
    await nextTick()
    if (v) for (const id of visible) void ensure(id)
    else {
      clearHover()
      aligner.cancelPending()
    }
    paintClassification()
    paintSelection()
  }, { immediate: true })

  // Drafts arrive after the chunks render (and change on draft switches / edits): re-check the chunks on screen.
  watch(translations, () => {
    for (const id of visible) void ensure(id)
  }, { deep: true })

  // Re-observe when the chunk list changes (document loaded / switched).
  watch(() => document.value?.chunks.map((c) => c.id).join(','), async () => {
    byChunk.value = new Map()
    await nextTick()
    paintClassification()
  })

  onUnmounted(() => {
    passGen++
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
  async function startJudge() {
    const doc = document.value
    if (!doc || judgeBusy.value) return
    if (!signedIn.value) {
      judge.value = { ...(judge.value ?? { estimate: { chunks: 0, groups: 0, usd: 0 }, capUsd: 1, run: null }), error: 'Sign in to run the meaning check.' }
      return
    }
    try {
      judgeBusy.value = 'aligning'
      await alignAll()
      judgeBusy.value = 'judging'
      const res = await fetch(`/api/aligner/document/${doc.id}/judge`, { method: 'POST' })
      if (res.status === 401) throw new Error('Sign in to run the meaning check.')
      if (!res.ok && res.status !== 409) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      for (;;) {
        await new Promise((r) => setTimeout(r, 4000))
        await loadJudge()
        if (judge.value?.run && judge.value.run.status !== 'in_progress') break
      }
      await refreshStored()
    } catch (e) {
      judge.value = { ...(judge.value ?? { estimate: { chunks: 0, groups: 0, usd: 0 }, capUsd: 1, run: null }), error: e instanceof Error ? e.message : String(e) }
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

  return {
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
    editingChunkId,
    alignmentComputing: computing,
    isAligned,
    alignerStatus: aligner.status,
    alignerProgress: aligner.progress,
    alignerDevice: aligner.device,
    alignerError: aligner.error,
    onAlignmentMouseMove: onMouseMove,
    onAlignmentMouseLeave: clearHover,
    startEdit,
    stopEdit,
    registerAlignmentSource: registerSource,
    alignInBackground,
  }
}
