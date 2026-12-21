import { ref, computed, watch, onUnmounted } from 'vue'
import type { Ref } from 'vue'
import { diffWords } from 'diff'
import type { Change } from 'diff'
import type { Chunk, Document, DraftMeta } from '../types/document'
import { useTranslationAgent } from './useTranslationAgent'

type DocumentMode = 'reading' | 'translation' | 'reader'

/** A translator id as people read it: you, the AI or MT model, or another user's name. */
export function translatorLabel(translator: string | null | undefined, me: string | null | undefined): string {
  if (!translator) return ''
  if (translator === me) return 'You'
  if (translator === 'ai:agent') return 'Translation agent'
  if (translator.startsWith('ai:')) return `AI (${translator.slice(3)})`
  if (translator.startsWith('mt:')) return `MT (${translator.slice(3)})`
  return translator.replace(/^(user|test):/, '')
}

/** How long an open document keeps checking for drafts retranslated in the background (term preferences). */
const RETRANSLATE_POLL_MS = 4000
const RETRANSLATE_TIMEOUT_MS = 3 * 60_000

/** An earlier draft of a passage shown against the text in the editor (from the history). */
export interface DraftComparison {
  chunkId: number
  draftIndex: number
  /** The earlier draft's text. */
  text: string
  /** Word diff from the earlier draft to the current text. */
  parts: Change[]
}

/** The live room, when connected: it saves passages itself (useTranslationRoom). */
export interface LiveRoom {
  /** Drafts were written elsewhere: bring them in. */
  sync(chunkIds: number[]): Promise<boolean>
  /** False when it was not restored (offline, refused). */
  restore(chunkId: number, draftNumber: number): Promise<boolean>
  flush(): Promise<void>
}

/** A draft the room saved or brought in (RoomDraftEvent). */
export interface RoomDraft {
  chunkId: number
  draftNumber: number
  translator: string
  dateLastModified: string | null
  created: boolean
  content: string
  source: 'checkpoint' | 'd1'
}

/** How long "Saving…" waits for the room's word before going quiet (typed and undone: nothing to save). */
const LIVE_SAVE_QUIET_MS = 15_000

export function useTranslation(
  document: Ref<Document | null>,
  computeOverview: () => void,
  documentMode: Ref<DocumentMode>,
  live: Ref<LiveRoom | null> = ref(null),
  me: Ref<string | null> = ref(null),
) {
  const translationMode = computed(() => documentMode.value === 'translation')
  const translations = ref<Record<number, string>>({})
  const currentDraftIndices = ref<Record<number, number>>({})
  const focusedChunkId = ref<number | null>(null)
  const saveTimers = ref<Record<number, ReturnType<typeof setTimeout>>>({})
  const saveStatus = ref<Record<number, 'saving' | 'saved' | 'error'>>({})
  const comparison = ref<DraftComparison | null>(null)
  /** Why the last Restore did not happen (shown in the compare dialog). */
  const restoreError = ref<string | null>(null)
  const draftMenuOpen = ref<Record<number, boolean>>({})

  const { recordAction, onDraftApplied } = useTranslationAgent()

  /** Listeners for a chunk's new draft, whoever wrote it: saved by the user, accepted from the agent, retranslated. */
  const draftChangeListeners = new Set<(chunkId: number, content: string) => void>()
  function onDraftChanged(fn: (chunkId: number, content: string) => void) {
    draftChangeListeners.add(fn)
  }

  /** The stream the document shows (null = main): saves and background drafts belong to it. */
  const streamId = () => document.value?.translationStream?.id ?? null

  /** Forget the texts on screen (another stream is about to be shown); call `settleSaves` first. */
  function resetTranslations() {
    // timers left from the old stream (“Saving…” quieting down) must not save anything into the new one
    for (const t of Object.values(saveTimers.value)) clearTimeout(t)
    saveTimers.value = {}
    translations.value = {}
    currentDraftIndices.value = {}
    saveStatus.value = {}
    retranslated.value = {}
  }

  function initTranslations() {
    if (!document.value) return
    for (const chunk of document.value.chunks) {
      if (!(chunk.id in translations.value)) {
        translations.value[chunk.id] = chunk.translation ?? ''
        currentDraftIndices.value[chunk.id] = chunk.availableTranslationDrafts.length || 1
      }
    }
  }

  /** The draft the editor's text builds on: the passage's latest. */
  function shownDraftNumber(chunk: Chunk): number | null {
    return chunk.availableTranslationDrafts[(currentDraftIndices.value[chunk.id] ?? 0) - 1] ?? null
  }

  /** Who wrote the latest draft and when. */
  function shownDraftMeta(chunk: Chunk): { translator: string | null; dateLastModified: string | null } {
    const n = shownDraftNumber(chunk)
    const meta = chunk.translationDrafts?.find((d) => d.draftNumber === n)
    if (meta) return meta
    return { translator: chunk.translationTranslator, dateLastModified: chunk.translationDateLastModified }
  }

  /** Record a draft written for `chunk` (saved, accepted from the agent, retranslated) as its newest. */
  function addDraft(chunk: Chunk, d: { draftNumber: number; translator: string; dateLastModified: string | null; content: string }) {
    const meta: DraftMeta = { draftNumber: d.draftNumber, translator: d.translator, dateLastModified: d.dateLastModified, preview: d.content.slice(0, 120) }
    if (!chunk.availableTranslationDrafts.includes(d.draftNumber)) chunk.availableTranslationDrafts.push(d.draftNumber)
    const list = (chunk.translationDrafts ??= [])
    const i = list.findIndex((x) => x.draftNumber === d.draftNumber)
    if (i >= 0) list[i] = meta
    else list.push(meta)
    chunk.translation = d.content
    chunk.translationDraftNumber = d.draftNumber
    chunk.translationTranslator = d.translator
    chunk.translationDateLastModified = d.dateLastModified
  }

  /**
   * Saves of a chunk run one after another: each reads the content and the draft it edits when it starts, so a save
   * queued behind another builds on the draft that one wrote instead of starting a second new draft from the same base.
   */
  const saveChains = new Map<number, Promise<void>>()
  /** `fromDraft`: the draft the text was taken from, when not the latest (a restore): it is saved as a new draft. */
  function saveTranslation(chunkId: number, fromDraft?: number): Promise<void> {
    const next = (saveChains.get(chunkId) ?? Promise.resolve()).then(() => saveNow(chunkId, fromDraft))
    saveChains.set(chunkId, next)
    void next.finally(() => { if (saveChains.get(chunkId) === next) saveChains.delete(chunkId) })
    return next
  }

  async function saveNow(chunkId: number, fromDraft?: number) {
    saveStatus.value[chunkId] = 'saving'
    const content = translations.value[chunkId] ?? ''
    const chunk = document.value?.chunks.find(c => c.id === chunkId)
    // the draft the edit started from: an older one is saved as a new draft, never over the latest
    const shown = chunk ? shownDraftNumber(chunk) : null
    const baseDraft = fromDraft ?? shown
    // typed and undone, or changed back: nothing to save (and no identical draft to add)
    if (chunk && fromDraft == null && shown != null && shown === chunk.translationDraftNumber && content === (chunk.translation ?? '')) {
      delete saveStatus.value[chunkId]
      return
    }
    const stream = streamId()
    try {
      const res = await fetch(`/api/library/chunk/${chunkId}/translation`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(stream == null ? { content, baseDraft } : { content, baseDraft, streamId: stream }),
        keepalive: true, // a save flushed as the page closes still arrives
      })
      // 401: signed out or the test session expired — the edit is not saved, and the user must know (not silently dropped)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { draftNumber: number; translator: string; dateLastModified: string; created: boolean }

      if (chunk) {
        addDraft(chunk, { ...data, content })
        // Only if no other draft was recorded as the latest meanwhile (a retranslation landing).
        if (shownDraftNumber(chunk) === shown) {
          currentDraftIndices.value[chunkId] = chunk.availableTranslationDrafts.indexOf(data.draftNumber) + 1
        }
      }
      computeOverview()

      const documentId = document.value?.id
      // practice in another stream is not the agent's business
      if (documentId != null && stream == null) {
        recordAction({ type: 'translation_saved', documentId, chunkId, draftNumber: data.draftNumber, at: new Date().toISOString() })
      }

      saveStatus.value[chunkId] = 'saved'
      for (const fn of draftChangeListeners) fn(chunkId, content)
      setTimeout(() => {
        if (saveStatus.value[chunkId] === 'saved') delete saveStatus.value[chunkId]
      }, 2000)
    } catch {
      saveStatus.value[chunkId] = 'error'
    }
  }

  function scheduleSave(chunkId: number) {
    delete retranslated.value[chunkId]
    if (live.value) {
      // the room saves typed text itself; show it pending until the room reports the draft
      if (saveTimers.value[chunkId]) clearTimeout(saveTimers.value[chunkId])
      saveStatus.value[chunkId] = 'saving'
      saveTimers.value[chunkId] = setTimeout(() => {
        delete saveTimers.value[chunkId]
        if (saveStatus.value[chunkId] === 'saving') delete saveStatus.value[chunkId]
      }, LIVE_SAVE_QUIET_MS)
      return
    }
    if (saveTimers.value[chunkId]) clearTimeout(saveTimers.value[chunkId])
    delete saveStatus.value[chunkId]
    saveTimers.value[chunkId] = setTimeout(() => {
      delete saveTimers.value[chunkId]
      saveTranslation(chunkId)
    }, 3000)
  }

  function flushSave(chunkId: number) {
    if (live.value) {
      void live.value.flush()
      return
    }
    if (!saveTimers.value[chunkId]) return
    clearTimeout(saveTimers.value[chunkId])
    delete saveTimers.value[chunkId]
    saveTranslation(chunkId)
  }

  /** Save every passage with pending edits now (the editor lost focus, the page is hidden). */
  function flushAllSaves() {
    if (live.value) {
      if (Object.keys(saveTimers.value).length) void live.value.flush()
      return
    }
    for (const id of Object.keys(saveTimers.value)) flushSave(Number(id))
  }

  /** Save pending edits and wait for every save in flight (before the document switches stream). */
  async function settleSaves() {
    if (live.value) await live.value.flush()
    flushAllSaves()
    await Promise.allSettled([...saveChains.values()])
  }

  async function fetchDraft(chunkId: number, draftNumber: number): Promise<string | null> {
    const res = await fetch(`/api/library/chunk/${chunkId}/translation?draft=${draftNumber}`)
    if (!res.ok) return null
    return ((await res.json()) as { content: string }).content
  }

  /** Show an earlier draft against the passage's current text. */
  async function startCompare(chunk: Chunk, draftIndex: number) {
    delete retranslated.value[chunk.id]
    draftMenuOpen.value[chunk.id] = false
    const draftNumber = chunk.availableTranslationDrafts[draftIndex - 1]
    if (draftNumber === undefined) return
    const text = await fetchDraft(chunk.id, draftNumber)
    if (text == null) return
    comparison.value = { chunkId: chunk.id, draftIndex, text, parts: diffWords(text, translations.value[chunk.id] ?? '') }
  }

  function closeCompare() {
    restoreError.value = null
    comparison.value = null
  }

  /** Make an earlier draft the passage's text again, as a new draft (the history keeps every draft). */
  async function restoreDraft(chunk: Chunk, draftIndex: number) {
    const draftNumber = chunk.availableTranslationDrafts[draftIndex - 1]
    if (draftNumber === undefined || draftIndex === chunk.availableTranslationDrafts.length) return
    const text = comparison.value?.chunkId === chunk.id && comparison.value.draftIndex === draftIndex
      ? comparison.value.text
      : await fetchDraft(chunk.id, draftNumber)
    if (text == null) return
    if (live.value) {
      // the room saves pending edits, writes the restore as a new draft and shows it to every open editor
      restoreError.value = null
      if (!(await live.value.restore(chunk.id, draftNumber))) {
        restoreError.value = 'Not restored: the live document is not connected. Try again in a moment.'
        return
      }
      if (comparison.value?.chunkId === chunk.id) comparison.value = null
      delete retranslated.value[chunk.id]
      return
    }
    if (saveTimers.value[chunk.id]) clearTimeout(saveTimers.value[chunk.id])
    delete saveTimers.value[chunk.id]
    await saveChains.get(chunk.id)
    delete retranslated.value[chunk.id]
    translations.value[chunk.id] = text
    if (comparison.value?.chunkId === chunk.id) comparison.value = null
    await saveTranslation(chunk.id, draftNumber)
  }

  watch(translationMode, val => {
    if (val) initTranslations()
  })

  watch(document, doc => {
    if (doc && translationMode.value) initTranslations()
  })

  // A translation suggestion accepted (agent panel / inline): show the new draft unless the user has unsaved edits there.
  const offDraftApplied = onDraftApplied((d) => {
    const chunk = document.value?.id === d.documentId ? document.value.chunks.find(c => c.id === d.chunkId) : undefined
    if (!chunk || streamId() != null) return // accepted drafts go to main, not the stream on screen
    if (live.value) {
      void live.value.sync([d.chunkId]) // the room brings it in for every open editor
      return
    }
    addDraft(chunk, d)
    if (d.chunkId in translations.value && !saveTimers.value[d.chunkId]) {
      translations.value[d.chunkId] = d.content
      currentDraftIndices.value[d.chunkId] = chunk.availableTranslationDrafts.indexOf(d.draftNumber) + 1
    }
    computeOverview()
    for (const fn of draftChangeListeners) fn(d.chunkId, d.content)
  })

  /**
   * Chunks being retranslated in the background (a preferred term was set): poll their drafts and show each new one
   * as it lands, unless the user is editing that chunk.
   */
  const retranslating = ref(new Set<number>())
  /** Chunks whose background retranslation was just shown → the draft index it replaced (for "compare with previous"). */
  const retranslated = ref<Record<number, number>>({})
  /** chunk id → newest draft number known when the retranslation was queued, and when to give up waiting. */
  const awaitingDraft = new Map<number, { last: number; until: number }>()
  let retranslateTimer: ReturnType<typeof setTimeout> | null = null
  let polling = false
  let disposed = false
  function watchRetranslation(chunkIds: number[]) {
    if (streamId() != null) return // retranslations are written to main
    for (const id of chunkIds) {
      const chunk = document.value?.chunks.find(c => c.id === id)
      if (chunk) awaitingDraft.set(id, { last: Math.max(0, ...chunk.availableTranslationDrafts), until: Date.now() + RETRANSLATE_TIMEOUT_MS })
    }
    retranslating.value = new Set(awaitingDraft.keys())
    // one poll loop: a poll in progress schedules the next itself
    if (!retranslateTimer && !polling && awaitingDraft.size) retranslateTimer = setTimeout(pollRetranslation, RETRANSLATE_POLL_MS)
  }
  type LatestDraft = { draftNumber: number; content: string; translator: string; dateLastModified: string | null }
  async function fetchLatest(chunkId: number): Promise<LatestDraft | null> {
    const res = await fetch(`/api/library/chunk/${chunkId}/drafts`)
    return res.ok ? ((await res.json()) as { latest: LatestDraft | null }).latest : null
  }

  /** Record a draft written elsewhere, and show it unless the user is working on that passage. */
  function showLatest(chunk: Chunk, latest: LatestDraft): boolean {
    addDraft(chunk, latest)
    if (!(chunk.id in translations.value) || saveTimers.value[chunk.id] || focusedChunkId.value === chunk.id) return false
    translations.value[chunk.id] = latest.content
    currentDraftIndices.value[chunk.id] = chunk.availableTranslationDrafts.indexOf(latest.draftNumber) + 1
    return true
  }

  /** Main's drafts of these passages were written without this page (an import, another session): bring them in. */
  async function refreshDrafts(chunkIds: number[]) {
    if (streamId() != null) return
    if (live.value) {
      await live.value.sync(chunkIds) // the room brings them in for every open editor
      return
    }
    for (const id of chunkIds) {
      try {
        const latest = await fetchLatest(id)
        const chunk = document.value?.chunks.find((c) => c.id === id)
        if (!latest || !chunk || streamId() != null) continue
        const same = chunk.translationDraftNumber === latest.draftNumber && chunk.translation === latest.content
        showLatest(chunk, latest)
        if (!same) for (const fn of draftChangeListeners) fn(id, latest.content)
      } catch { /* offline: the next look catches up */ }
    }
    computeOverview()
  }

  async function pollRetranslation() {
    retranslateTimer = null
    if (disposed) return
    polling = true
    for (const [id, { last, until }] of awaitingDraft) {
      const chunk = document.value?.chunks.find(c => c.id === id)
      if (!chunk || Date.now() > until) { awaitingDraft.delete(id); continue }
      try {
        const latest = await fetchLatest(id)
        // the retranslation is an AI draft: a draft the user saved meanwhile is not it
        if (!latest || latest.draftNumber <= last || !/^(ai|mt):/.test(latest.translator)) continue
        const previous = currentDraftIndices.value[id] ?? chunk.availableTranslationDrafts.length
        if (live.value) {
          void live.value.sync([id])
          if (previous > 0) retranslated.value[id] = previous
          awaitingDraft.delete(id)
          continue
        }
        if (showLatest(chunk, latest) && previous > 0) retranslated.value[id] = previous
        awaitingDraft.delete(id)
        for (const fn of draftChangeListeners) fn(id, latest.content)
      } catch { /* offline: try again next time */ }
    }
    polling = false
    if (disposed) return
    retranslating.value = new Set(awaitingDraft.keys())
    computeOverview()
    if (awaitingDraft.size) retranslateTimer = setTimeout(pollRetranslation, RETRANSLATE_POLL_MS)
  }

  /** A draft the room saved (typed here or in another tab) or brought in from elsewhere. */
  function applyRoomDraft(e: RoomDraft) {
    const chunk = document.value?.chunks.find((c) => c.id === e.chunkId)
    if (!chunk) return
    addDraft(chunk, e)
    currentDraftIndices.value[e.chunkId] = chunk.availableTranslationDrafts.length
    computeOverview()
    if (e.source !== 'checkpoint') {
      // written outside the room: an accepted suggestion, a retranslation
      for (const fn of draftChangeListeners) fn(e.chunkId, e.content)
      return
    }
    if (saveTimers.value[e.chunkId]) clearTimeout(saveTimers.value[e.chunkId])
    delete saveTimers.value[e.chunkId]
    saveStatus.value[e.chunkId] = 'saved'
    setTimeout(() => { if (saveStatus.value[e.chunkId] === 'saved') delete saveStatus.value[e.chunkId] }, 2000)
    const documentId = document.value?.id
    if (documentId != null && streamId() == null && e.translator === me.value) {
      recordAction({ type: 'translation_saved', documentId, chunkId: e.chunkId, draftNumber: e.draftNumber, at: new Date().toISOString() })
    }
    for (const fn of draftChangeListeners) fn(e.chunkId, e.content)
  }

  onUnmounted(() => {
    disposed = true
    if (retranslateTimer) clearTimeout(retranslateTimer)
    offDraftApplied()
    for (const timer of Object.values(saveTimers.value)) clearTimeout(timer)
  })

  return {
    translationMode,
    translations,
    currentDraftIndices,
    focusedChunkId,
    saveStatus,
    comparison,
    draftMenuOpen,
    scheduleSave,
    flushSave,
    flushAllSaves,
    settleSaves,
    resetTranslations,
    applyRoomDraft,
    refreshDrafts,
    restoreError,
    startCompare,
    closeCompare,
    onDraftChanged,
    shownDraftNumber,
    shownDraftMeta,
    restoreDraft,
    retranslating,
    retranslated,
    watchRetranslation,
  }
}
