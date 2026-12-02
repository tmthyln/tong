/**
 * Word-alignment view of the translation grid: each chunk's draft is shown as text aligned to the source (click to
 * edit); hovering a word on either side highlights its counterparts, and source words with no counterpart in the draft
 * are underlined. Alignments come from the server when the source and draft are unchanged, else from the in-browser
 * aligner (computed for chunks as they scroll into view, then stored).
 */
import { computed, nextTick, onUnmounted, ref, shallowRef, triggerRef, watch, type Ref } from 'vue'
import type { Document } from '../types/document'
import type { TextAlignment } from '../aligner/protocol'
import { offsetAtPoint, rangeFor, setHighlight, sha256Hex, textOffset } from '../aligner/dom'
import { counterpartRuns, wordsInRange } from '../aligner/selection'
import { wordAtOffset } from '../aligner/words'
import { useAligner } from './useAligner'
import { MODEL_ID } from '../aligner/config'

const STORAGE_KEY = 'tong.alignmentView'
const PUNCT = /^[\p{P}\p{S}]+$/u
// Chinese function words (research repo `xla.decode._FUNC['zh']`): often legitimately untranslated, so not flagged.
const ZH_FUNCTION = new Set('的 了 着 过 把 被 在 是 和 与 及 或 也 都 就 才 又 还 很 而 之 其 这 那 此 该 于 对 为 以 将 会 能 可 要 并 则 吗 呢 吧 啊 呀 所 地 得 个 些 等 各 每 一 两 第'.split(' '))

interface ChunkAlignment {
  src: string
  tgt: string
  alignment: TextAlignment
}

interface StoredRow {
  chunkId: number
  model: string
  sourceHash: string
  targetHash: string
  alignment: Pick<TextAlignment, 'srcWords' | 'tgtWords' | 'links'>
}

export function useAlignmentView(document: Ref<Document | null>, translations: Ref<Record<number, string>>, active: Ref<boolean>) {
  const aligner = useAligner()
  const enabled = ref(readStored())
  const editingChunkId = ref<number | null>(null)
  const byChunk = shallowRef(new Map<number, ChunkAlignment>())
  const computing = ref(new Set<number>())
  let stored = new Map<number, StoredRow>()
  let storedLoad: { docId: number; done: Promise<void> } | null = null
  const visible = new Set<number>()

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
      let alignment: TextAlignment
      if (row && row.model === MODEL_ID && row.sourceHash === sh && row.targetHash === th) {
        alignment = { model: row.model, ...row.alignment }
        aligner.prime(src, tgt, alignment)
      } else {
        alignment = await aligner.align(src, tgt)
        const body = { model: alignment.model, sourceHash: sh, targetHash: th,
          alignment: { srcWords: alignment.srcWords, tgtWords: alignment.tgtWords, links: alignment.links } }
        stored.set(id, { chunkId: id, ...body })
        fetch(`/api/aligner/chunk/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .catch(() => {})
      }
      // The texts may have changed while computing; only keep a result that still matches.
      if ((sourceEl(id)?.textContent ?? '') === src && (translations.value[id] ?? '') === tgt) {
        byChunk.value.set(id, { src, tgt, alignment })
        triggerRef(byChunk)
        await nextTick()
        paintUnaligned()
        paintSelection()
      }
    } catch (e) {
      if (String(e) !== 'Error: cancelled') console.warn('[aligner]', e)
    } finally {
      const s = new Set(computing.value)
      s.delete(id)
      computing.value = s
    }
  }

  /** Underline source words without a counterpart (punctuation excluded), for every aligned chunk on screen. */
  function paintUnaligned() {
    const ranges: Range[] = []
    if (on.value) {
      for (const [id, { src, alignment: a }] of byChunk.value) {
        const el = sourceEl(id)
        if (!el || el.textContent !== src || translations.value[id] !== byChunk.value.get(id)!.tgt) continue
        const linked = new Set(a.links.map(([i]) => i))
        a.srcWords.forEach(([s, e], i) => {
          const w = src.slice(s, e)
          if (linked.has(i) || PUNCT.test(w) || ZH_FUNCTION.has(w)) return
          const r = rangeFor(el, s, e)
          if (r) ranges.push(r)
        })
      }
    }
    setHighlight('align-unaligned', ranges)
  }

  function clearHover() {
    setHighlight('align-hover', [])
    setHighlight('align-focus', [])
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
    paintUnaligned()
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
    paintUnaligned()
  })

  onUnmounted(() => {
    observer?.disconnect()
    window.document.removeEventListener('selectionchange', paintSelection)
    setHighlight('align-selection', [])
    clearHover()
    setHighlight('align-unaligned', [])
    aligner.cancelPending()
  })

  const isAligned = (chunkId: number) => {
    const e = byChunk.value.get(chunkId)
    return !!e && e.tgt === (translations.value[chunkId] ?? '')
  }

  return {
    alignmentEnabled: enabled,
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
  }
}
