/**
 * Word-alignment view of the translation grid: each chunk's draft is shown as text aligned to the source (click to
 * edit); hovering a word on either side highlights its counterparts, and source words with no counterpart in the draft
 * are underlined. Alignments come from the server when the source and draft are unchanged, else from the in-browser
 * aligner (computed for chunks as they scroll into view, then stored). For signed-in users the aligner also starts in
 * the background when a document opens, every chunk's current draft without an up-to-date stored alignment is aligned
 * and stored (`alignDocument`), and drafts the user saves or accepts from the agent are aligned as they change
 * (`alignInBackground`), view on or off.
 *
 * Storing an alignment starts the decision model on it (server). Until it has answered, and unless it confirms them, the
 * alignment's issues are not shown: `waitForVerdicts` brings the verdicts in.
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
import { reclassify } from '../../shared/alignment/classify'
import { pendingCount, trustedLinks, validatedIssues } from '../../shared/alignment/judgement'
import { isJudged } from '../../shared/alignment/structural'
import type { JudgeName } from '../../shared/alignment/clef'
import { useUser } from './useUser'
import type { AlignmentClassification, AlignmentIssue, GroupType, Link } from '../../shared/alignment/types'

const STORAGE_KEY = 'tong.alignmentView'
const MARKS_KEY = 'tong.alignmentMarks'
/** Verdicts on a stored alignment are asked for this often, and for this long (the run itself continues on the server). */
const VERDICT_POLL_MS = 3000
const VERDICT_WAIT_MS = 10 * 60_000
/** A passage being typed in is aligned again once the typing pauses this long. */
const ENSURE_AFTER_TYPING_MS = 1200

/** Which kinds of alignment mark are painted (the view's legend toggles them). */
export interface AlignmentMarks {
  /** Confirmed mistranslations, wrong numbers or names, untranslated text: red wavy. */
  issues: boolean
  /** Confirmed omissions / additions: orange dotted. */
  gaps: boolean
  /** Partial equivalents, as judged: blue dashed. */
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
  /** The alignment's links without the ones the judge kicked back: what counts as a counterpart on screen. */
  links: Link[]
}

/** Notes on the judge's finer distinctions (issues have their own message). */
const TYPE_NOTE: Partial<Record<GroupType, string>> = {
  partial: 'Partial equivalent: more general, more specific, or a nuance lost or added',
  paraphrase: 'Paraphrase: same meaning in different wording',
}

export interface JudgeInfo {
  judge: { name: JudgeName; label: string }
  /** Stored alignments, and what of them is not judged yet. */
  estimate: { chunks: number; pendingChunks: number; claims: number; usd: number }
  spentTodayUsd: number
  capUsd: number
  run: { id: number; status: string; startedAt: string; completedAt: string | null; error: string | null } | null
}

interface StoredRow {
  chunkId: number
  model: string
  sourceHash: string
  targetHash: string
  alignment: Pick<TextAlignment, 'srcWords' | 'tgtWords' | 'links'>
  classification?: AlignmentClassification | null
  /** Confirmed issues no translation agent has been given yet (found with no page open). */
  unhandled?: number
}

/**
 * `isLatestDraft(chunkId)`: whether the text on screen may be stored as the chunk's alignment (the stored alignment, one
 * per chunk, is what the judge sees). The translation side's marks are drawn by the editor (`setDraftSurface`).
 */
export function useAlignmentView(document: Ref<Document | null>, translations: Ref<Record<number, string>>, active: Ref<boolean>,
  isLatestDraft: (chunkId: number) => boolean = () => true,
  /** The server is writing or aligning this document's drafts: only what is on screen is aligned here meanwhile. */
  leaveToServer: () => boolean = () => false) {
  const aligner = useAligner()
  const enabled = ref(readStored())
  const { userType } = useUser()
  /** Storing alignments, which starts the (paid) judge, needs a signed-in user; the public user is read-only. */
  const signedIn = computed(() => userType.value !== 'public')
  const byChunk = shallowRef(new Map<number, ChunkAlignment>())
  const computing = ref(new Set<number>())
  let stored = new Map<number, StoredRow>()
  let storedLoad: { docId: number; done: Promise<void> } | null = null
  const visible = new Set<number>()
  /** Per chunk, the newest draft handed to `alignAndStore` (saved, accepted from the agent, or current on open). */
  const latestDraft = new Map<number, string>()
  /** What the server has left to judge, and the last failure to start it. */
  const judge = ref<JudgeInfo | null>(null)
  const judgeError = ref<string | null>(null)
  /** Chunks whose alignment is being judged. */
  const judging = ref(new Set<number>())
  /** Note for the word under the pointer (issue message or group type), positioned in viewport coordinates. */
  const hoverNote = ref<{ text: string; x: number; y: number; issue: boolean } | null>(null)

  const on = computed(() => enabled.value && active.value)
  const marks = ref<AlignmentMarks>(readMarks())
  /** Issues of chunks not aligned in this browser yet, from their stored (server) classification when the draft matches. */
  const storedIssues = shallowRef(new Map<number, AlignmentIssue[]>())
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
   * Whether an alignment of `tgt` may be stored as the chunk's (one per chunk, what the judge sees): only the saved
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

  /** Classification in the browser, keeping the verdicts on what is shown now for the sentences that did not change. */
  function classifyLocally(chunkId: number, src: string, tgt: string, a: TextAlignment): AlignmentClassification {
    const inp = classifyInput(chunkId, src, tgt, a)
    const shown = byChunk.value.get(chunkId)
    return shown ? reclassify(inp, shown.classification, classifyInput(chunkId, shown.src, shown.tgt, shown.alignment)) : reclassify(inp, null)
  }

  /** Install (or replace) a chunk's classification if its texts are still the ones on screen. */
  async function setEntry(id: number, e: Omit<ChunkAlignment, 'links'>) {
    const entry: ChunkAlignment = { ...e, links: trustedLinks(e.classification, e.alignment.links) }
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
      next.set(c.id, validatedIssues(row.classification))
    }
    if (gen === indexGen) storedIssues.value = next
  }
  let indexTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleIssueIndex = () => {
    if (indexTimer) clearTimeout(indexTimer)
    indexTimer = setTimeout(() => { indexTimer = null; void refreshIssueIndex() }, 600)
  }

  /** Chunks whose verdicts the page waits for: the draft they are about, and when to give up. */
  const awaited = new Map<number, { targetHash: string; until: number }>()
  let verdictTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function waitForVerdicts(id: number, targetHash: string) {
    if (disposed) return
    awaited.set(id, { targetHash, until: Date.now() + VERDICT_WAIT_MS })
    judging.value = new Set(awaited.keys())
    verdictTimer ??= setTimeout(pollVerdicts, VERDICT_POLL_MS)
  }

  /** Read the awaited chunks' stored classifications; those fully judged are applied to what is shown. */
  async function pollVerdicts() {
    const doc = document.value
    if (doc && awaited.size) {
      try {
        const res = await fetch(`/api/aligner/document/${doc.id}?chunks=${[...awaited.keys()].join(',')}`)
        const rows = res.ok ? (await res.json()) as StoredRow[] : []
        for (const row of rows) {
          const want = awaited.get(row.chunkId)
          if (document.value?.id !== doc.id || !want || row.targetHash !== want.targetHash) continue
          if (!row.classification || pendingCount(row.classification) > 0) continue
          awaited.delete(row.chunkId)
          await applyRow(row)
        }
      } catch { /* offline: ask again */ }
    }
    for (const [id, { until }] of awaited) if (Date.now() > until) awaited.delete(id)
    judging.value = new Set(awaited.keys())
    scheduleIssueIndex()
    verdictTimer = awaited.size && !disposed ? setTimeout(pollVerdicts, VERDICT_POLL_MS) : null
    if (!awaited.size && on.value) void loadJudge()
  }

  /** A stored row as the server has it now: kept, and its classification shown when it is of the texts on screen. */
  async function applyRow(row: StoredRow) {
    stored.set(row.chunkId, row)
    const e = byChunk.value.get(row.chunkId)
    if (e && row.classification && row.model === e.alignment.model && (await sha256Hex(e.src)) === row.sourceHash && (await sha256Hex(e.tgt)) === row.targetHash) {
      await setEntry(row.chunkId, { ...e, classification: row.classification })
    }
  }

  /** Alignments of these chunks were stored or judged without this page: bring them in. */
  async function refreshStored(chunkIds: number[]) {
    const doc = document.value
    if (!doc || !chunkIds.length) return
    await loadStored(doc.id)
    const res = await fetch(`/api/aligner/document/${doc.id}?chunks=${chunkIds.join(',')}`)
    if (!res.ok || document.value?.id !== doc.id) return
    let unhandled = false
    for (const row of (await res.json()) as StoredRow[]) {
      if (row.model !== MODEL_ID) continue
      await applyRow(row)
      if (on.value && visible.has(row.chunkId) && !isAligned(row.chunkId)) void ensure(row.chunkId)
      if (row.classification && pendingCount(row.classification)) waitForVerdicts(row.chunkId, row.targetHash)
      else if (row.unhandled) unhandled = true
    }
    scheduleIssueIndex()
    if (unhandled) void judgeStored() // somebody is here now: their agent gets the confirmed issues
  }

  function forgetVerdicts() {
    awaited.clear()
    judging.value = new Set()
    if (verdictTimer) clearTimeout(verdictTimer)
    verdictTimer = null
  }

  /**
   * Alignments are judged as they are stored; those of the document's current drafts that are not (stored before that was
   * automatic, a failed run, the daily limit) are judged now. The same run gives this user's translation agent the
   * confirmed issues nobody was there for (imports).
   */
  async function judgeStored() {
    const doc = document.value
    if (!doc || !signedIn.value || leaveToServer()) return // the server judges what it aligns; asked again when it is done
    await loadStored(doc.id)
    const waiting: Array<[number, string]> = []
    for (const c of doc.chunks) {
      const row = stored.get(c.id)
      if (!row?.classification || row.model !== MODEL_ID || awaited.has(c.id) || !(pendingCount(row.classification) || row.unhandled)) continue
      if (row.targetHash === (await sha256Hex(c.translation ?? ''))) waiting.push([c.id, row.targetHash])
    }
    if (!waiting.length || document.value?.id !== doc.id) return
    judgeError.value = null
    try {
      const res = await fetch(`/api/aligner/document/${doc.id}/judge`, { method: 'POST' })
      // 409: a run over the document is under way; its verdicts are these chunks' too
      if (res.ok || res.status === 409) {
        for (const [id, th] of waiting) {
          const row = stored.get(id)
          if (row) row.unhandled = 0
          waitForVerdicts(id, th)
        }
      }
      else judgeError.value = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`
    } catch (e) {
      judgeError.value = e instanceof Error ? e.message : String(e)
    }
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
        // server's classification, the judge and the agent see the same. No re-alignment needed.
        const stale = !row.classification || JSON.stringify(row.classification.issues) !== JSON.stringify(fresh.issues)
        if (stale && signedIn.value && mayStore(id, tgt)) save(id, src, tgt, sh, th, alignment)
      } else {
        const alignment = await aligner.align(src, tgt)
        // classified here right away; the server's classification (same library) and then its verdicts replace it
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
    if (!doc || !signedIn.value || aligner.status.value === 'error' || !isLatestDraft(id) || leaveToServer()) return
    const src = sourceEl(id)?.textContent ?? '' // the rendered source (the grid renders in every mode), as the view hashes it
    if (!src.trim() || !tgt.trim()) return
    latestDraft.set(id, tgt)
    if (computing.value.has(id)) return // the run in progress picks up `tgt` when it ends (afterCompute)
    computing.value = new Set(computing.value).add(id)
    try {
      await loadStored(doc.id)
      const [sh, th] = await Promise.all([sha256Hex(src), sha256Hex(tgt)])
      const row = stored.get(id)
      if (row && row.model === MODEL_ID && row.sourceHash === sh && row.targetHash === th) {
        // stored without its texts (before migration 0023), so never classified or judged: send them
        if (!row.classification) save(id, src, tgt, sh, th, { model: row.model, ...row.alignment })
        return
      }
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

  /** A draft landed (the user's, the agent's, a retranslation): align and store it now, so stored alignments keep up with edits. */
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
    void judgeStored()
    for (const c of doc.chunks) {
      for (;;) {
        // left to the server: the page asks again when it has finished
        if (gen !== passGen || document.value?.id !== doc.id || aligner.status.value === 'error' || leaveToServer()) return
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

  /** Store an alignment with its texts; the server classifies it, starts judging it, and its verdicts are waited for. */
  function save(id: number, src: string, tgt: string, sh: string, th: string, alignment: TextAlignment) {
    const body = { model: alignment.model, sourceHash: sh, targetHash: th, sourceText: src, targetText: tgt,
      alignment: { srcWords: alignment.srcWords, tgtWords: alignment.tgtWords, links: alignment.links } }
    void fetch(`/api/aligner/chunk/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(async (res) => {
            if (!res.ok) return
            const { classification, judging: started } = (await res.json()) as { classification: AlignmentClassification | null; judging?: boolean }
            if (!classification) return
            const row = stored.get(id)
            if (row) row.classification = classification
            if (started) waitForVerdicts(id, th)
            await setEntry(id, { src, tgt, alignment, classification })
            scheduleIssueIndex()
          })
          .catch(() => {})
  }

  /**
   * Typed highlights of each shown chunk's confirmed issues: omissions (source) and additions (translation) underlined,
   * the others marked on both sides; partial equivalents marked lightly when asked for.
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
        for (const i of validatedIssues(e.classification)) {
          if (i.kind === 'omission') { if (show.gaps) add('align-omission', i.src, 'src') }
          else if (i.kind === 'addition') { if (show.gaps) add('align-addition', i.tgt, 'tgt') }
          else if (show.issues) { add('align-issue', i.src, 'src'); add('align-issue', i.tgt, 'tgt') }
        }
        if (show.partial) {
          for (const g of e.classification.groups) if (g.type === 'partial') { add('align-partial', g.src, 'src'); add('align-partial', g.tgt, 'tgt') }
        }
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

  /** The confirmed issue or notable group type covering word `k` on one side of a chunk, as a short note. */
  function noteFor(e: ChunkAlignment, side: 'src' | 'tgt', k: number): { text: string; issue: boolean } | null {
    const issue = validatedIssues(e.classification).find((i) => (side === 'src' ? i.src : i.tgt).includes(k))
    if (issue) return { text: issue.message, issue: true }
    const g = e.classification.groups.find((x) => (side === 'src' ? x.src : x.tgt).includes(k))
    const note = g && isJudged(g) && TYPE_NOTE[g.type]
    return note ? { text: g.p != null ? `${note} (${Math.round(g.p * 100)}%)` : note, issue: false } : null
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
    const hits = new Set(entry.links.filter((l) => side(l) === word).map(across))
    // The hovered word plus every word on its side that shares a counterpart (美国 宇航 局 ↔ NASA): the unit being matched.
    const group = hits.size ? new Set(entry.links.filter((l) => hits.has(across(l))).map(side)) : new Set<number>()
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
      const runs = counterpartRuns(entry.links, 'tgt', wordsInRange(a.tgtWords, inEditor.from, inEditor.to))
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
    const runs = counterpartRuns(entry.links, 'src', wordsInRange(a.srcWords, start, end))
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
        for (const [f, l] of counterpartRuns(entry.links, 'src', words)) spans.push({ chunkId: id, from: a.tgtWords[f]![0], to: a.tgtWords[l]![1] })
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
    forgetVerdicts()
    scheduleIssueIndex()
    await nextTick()
    paintClassification()
  })

  onUnmounted(() => {
    passGen++
    disposed = true
    forgetVerdicts()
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

  watch([on, () => document.value?.id], ([v]) => {
    if (v) void loadJudge()
  }, { immediate: true })

  /** Confirmed issues of a chunk's current alignment (for the chunk's issue chip). */
  const chunkIssues = (chunkId: number): AlignmentIssue[] => {
    const e = byChunk.value.get(chunkId)
    return e && e.tgt === (translations.value[chunkId] ?? '') ? validatedIssues(e.classification) : []
  }

  /** Every confirmed issue of the document in reading order: aligned here, else from the stored classification. */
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
    alignmentEnabled: enabled,
    alignmentHoverNote: hoverNote,
    chunkAlignmentIssues: chunkIssues,
    judgeInfo: judge,
    judgeSignedIn: signedIn,
    /** Chunks being judged. */
    judgingChunks: judging,
    judgeError,
    judgeStored,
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
    /** Align what is still missing (the server has finished with this document). */
    alignDocument,
    refreshStoredAlignments: refreshStored,
    highlightSourceCounterparts,
  }
}
