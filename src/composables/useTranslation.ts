import { ref, computed, watch, onUnmounted, nextTick } from 'vue'
import type { Ref } from 'vue'
import { diffWords } from 'diff'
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

interface CompareEntry {
  draftIndex: number
  oldHtml: string
}

export function useTranslation(
  document: Ref<Document | null>,
  computeOverview: () => void,
  documentMode: Ref<DocumentMode>,
) {
  const translationMode = computed(() => documentMode.value === 'translation')
  const translations = ref<Record<number, string>>({})
  const currentDraftIndices = ref<Record<number, number>>({})
  const focusedChunkId = ref<number | null>(null)
  const saveTimers = ref<Record<number, ReturnType<typeof setTimeout>>>({})
  const saveStatus = ref<Record<number, 'saving' | 'saved' | 'error'>>({})
  const compareState = ref<Record<number, CompareEntry | null>>({})
  const draftMenuOpen = ref<Record<number, boolean>>({})
  const diffEditorRefs: Record<number, HTMLElement | null> = {}

  const { recordAction, onDraftApplied } = useTranslationAgent()

  /** Listeners for a chunk's draft changed by the user (saved) or the agent (suggestion accepted): not MT drafts. */
  const draftChangeListeners = new Set<(chunkId: number, content: string) => void>()
  function onDraftChanged(fn: (chunkId: number, content: string) => void) {
    draftChangeListeners.add(fn)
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

  /** The draft number on screen for a chunk (the latest unless an older one was opened from the history). */
  function shownDraftNumber(chunk: Chunk): number | null {
    return chunk.availableTranslationDrafts[(currentDraftIndices.value[chunk.id] ?? 0) - 1] ?? null
  }

  /** Who wrote the draft on screen and when. */
  function shownDraftMeta(chunk: Chunk): { translator: string | null; dateLastModified: string | null } {
    const n = shownDraftNumber(chunk)
    const meta = chunk.translationDrafts?.find((d) => d.draftNumber === n)
    if (meta) return meta
    return { translator: chunk.translationTranslator, dateLastModified: chunk.translationDateLastModified }
  }

  /** An older draft is on screen (opened from the history); saving it makes it the newest draft. */
  function viewingOlderDraft(chunk: Chunk): boolean {
    const n = chunk.availableTranslationDrafts.length
    return n > 0 && (currentDraftIndices.value[chunk.id] ?? n) < n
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
  function saveTranslation(chunkId: number): Promise<void> {
    const next = (saveChains.get(chunkId) ?? Promise.resolve()).then(() => saveNow(chunkId))
    saveChains.set(chunkId, next)
    void next.finally(() => { if (saveChains.get(chunkId) === next) saveChains.delete(chunkId) })
    return next
  }

  async function saveNow(chunkId: number) {
    saveStatus.value[chunkId] = 'saving'
    const content = translations.value[chunkId] ?? ''
    const chunk = document.value?.chunks.find(c => c.id === chunkId)
    // the draft the edit started from: an older one is saved as a new draft, never over the latest
    const baseDraft = chunk ? shownDraftNumber(chunk) : null
    try {
      const res = await fetch(`/api/library/chunk/${chunkId}/translation`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, baseDraft }),
      })
      // 401: signed out or the test session expired — the edit is not saved, and the user must know (not silently dropped)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { draftNumber: number; translator: string; dateLastModified: string; created: boolean }

      if (chunk) {
        addDraft(chunk, { ...data, content })
        // Only if the same draft is still open (typing on is fine): had the user opened another draft meanwhile, marking
        // it as the saved one would make the next edit overwrite the saved draft.
        if (shownDraftNumber(chunk) === baseDraft) {
          currentDraftIndices.value[chunkId] = chunk.availableTranslationDrafts.indexOf(data.draftNumber) + 1
        }
      }
      computeOverview()

      const documentId = document.value?.id
      if (documentId != null) {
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
    if (saveTimers.value[chunkId]) clearTimeout(saveTimers.value[chunkId])
    delete saveStatus.value[chunkId]
    saveTimers.value[chunkId] = setTimeout(() => {
      delete saveTimers.value[chunkId]
      saveTranslation(chunkId)
    }, 3000)
  }

  function flushSave(chunkId: number) {
    if (!saveTimers.value[chunkId]) return
    clearTimeout(saveTimers.value[chunkId])
    delete saveTimers.value[chunkId]
    saveTranslation(chunkId)
  }

  /** Per chunk, the newest draft load asked for: an older request answering late must not overwrite it. */
  const loadTokens = new Map<number, number>()
  async function loadDraft(chunk: Chunk, draftIndex: number) {
    const token = (loadTokens.get(chunk.id) ?? 0) + 1
    loadTokens.set(chunk.id, token)
    // unsaved edits are saved (as a draft) before another draft replaces them on screen
    if (saveTimers.value[chunk.id]) flushSave(chunk.id)
    await saveChains.get(chunk.id)
    delete compareState.value[chunk.id]
    const draftNumber = chunk.availableTranslationDrafts[draftIndex - 1]
    if (draftNumber === undefined) return
    const res = await fetch(`/api/library/chunk/${chunk.id}/translation?draft=${draftNumber}`)
    if (!res.ok || loadTokens.get(chunk.id) !== token) return
    const data = await res.json() as { content: string }
    if (loadTokens.get(chunk.id) !== token) return
    translations.value[chunk.id] = data.content
    currentDraftIndices.value[chunk.id] = draftIndex
  }

  function buildDiffHtml(oldText: string, newText: string): { oldHtml: string; newHtml: string } {
    const changes = diffWords(oldText, newText)
    let oldHtml = ''
    let newHtml = ''
    for (const change of changes) {
      const esc = change.value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
      if (change.removed) {
        oldHtml += `<span class="diff-removed">${esc}</span>`
      } else if (change.added) {
        newHtml += `<span class="diff-added">${esc}</span>`
      } else {
        oldHtml += esc
        newHtml += esc
      }
    }
    return { oldHtml, newHtml }
  }

  async function startCompare(chunk: Chunk, draftIndex: number) {
    delete retranslated.value[chunk.id]
    const draftNumber = chunk.availableTranslationDrafts[draftIndex - 1]
    if (draftNumber === undefined) return
    const res = await fetch(`/api/library/chunk/${chunk.id}/translation?draft=${draftNumber}`)
    if (!res.ok) return
    const data = await res.json() as { content: string }
    const { oldHtml, newHtml } = buildDiffHtml(data.content, translations.value[chunk.id] ?? '')
    compareState.value[chunk.id] = { draftIndex, oldHtml }
    draftMenuOpen.value[chunk.id] = false
    await nextTick()
    const el = diffEditorRefs[chunk.id]
    if (el) el.innerHTML = newHtml
  }

  function exitCompare(chunkId: number) {
    const el = diffEditorRefs[chunkId]
    if (el) translations.value[chunkId] = el.textContent ?? ''
    delete compareState.value[chunkId]
    flushSave(chunkId) // edits made in the diff editor
  }

  /** Make the older draft on screen the newest draft (a copy: the history keeps every draft). */
  function restoreDraft(chunk: Chunk) {
    if (saveTimers.value[chunk.id]) clearTimeout(saveTimers.value[chunk.id])
    delete saveTimers.value[chunk.id]
    void saveTranslation(chunk.id)
  }

  /** Leave an older draft for the newest one. */
  function showLatestDraft(chunk: Chunk) {
    void loadDraft(chunk, chunk.availableTranslationDrafts.length)
  }

  function onDiffInput(chunkId: number, event: Event) {
    translations.value[chunkId] = (event.target as HTMLElement).textContent ?? ''
    scheduleSave(chunkId)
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
    if (!chunk) return
    addDraft(chunk, d)
    if (d.chunkId in translations.value && !saveTimers.value[d.chunkId] && !compareState.value[d.chunkId]) {
      translations.value[d.chunkId] = d.content
      currentDraftIndices.value[d.chunkId] = chunk.availableTranslationDrafts.indexOf(d.draftNumber) + 1
    }
    computeOverview()
    for (const fn of draftChangeListeners) fn(d.chunkId, d.content)
  })

  /**
   * Chunks being retranslated in the background (a preferred term was set): poll their drafts and show each new one
   * as it lands, unless the user is editing that chunk, comparing, or looking at an older draft.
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
    for (const id of chunkIds) {
      const chunk = document.value?.chunks.find(c => c.id === id)
      if (chunk) awaitingDraft.set(id, { last: Math.max(0, ...chunk.availableTranslationDrafts), until: Date.now() + RETRANSLATE_TIMEOUT_MS })
    }
    retranslating.value = new Set(awaitingDraft.keys())
    // one poll loop: a poll in progress schedules the next itself
    if (!retranslateTimer && !polling && awaitingDraft.size) retranslateTimer = setTimeout(pollRetranslation, RETRANSLATE_POLL_MS)
  }
  async function pollRetranslation() {
    retranslateTimer = null
    if (disposed) return
    polling = true
    for (const [id, { last, until }] of awaitingDraft) {
      const chunk = document.value?.chunks.find(c => c.id === id)
      if (!chunk || Date.now() > until) { awaitingDraft.delete(id); continue }
      try {
        const res = await fetch(`/api/library/chunk/${id}/drafts`)
        if (!res.ok) continue
        const { latest } = await res.json() as { latest: { draftNumber: number; content: string; translator: string; dateLastModified: string | null } | null }
        // the retranslation is an AI draft: a draft the user saved meanwhile is not it
        if (!latest || latest.draftNumber <= last || !/^(ai|mt):/.test(latest.translator)) continue
        const wasLatest = !viewingOlderDraft(chunk)
        const previous = currentDraftIndices.value[id] ?? chunk.availableTranslationDrafts.length
        addDraft(chunk, latest)
        if (wasLatest && id in translations.value && !saveTimers.value[id] && !compareState.value[id] && focusedChunkId.value !== id) {
          translations.value[id] = latest.content
          currentDraftIndices.value[id] = chunk.availableTranslationDrafts.length
          if (previous > 0) retranslated.value[id] = previous
        }
        awaitingDraft.delete(id)
      } catch { /* offline: try again next time */ }
    }
    polling = false
    if (disposed) return
    retranslating.value = new Set(awaitingDraft.keys())
    computeOverview()
    if (awaitingDraft.size) retranslateTimer = setTimeout(pollRetranslation, RETRANSLATE_POLL_MS)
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
    compareState,
    draftMenuOpen,
    diffEditorRefs,
    scheduleSave,
    flushSave,
    loadDraft,
    startCompare,
    exitCompare,
    onDiffInput,
    onDraftChanged,
    shownDraftNumber,
    shownDraftMeta,
    viewingOlderDraft,
    restoreDraft,
    showLatestDraft,
    retranslating,
    retranslated,
    watchRetranslation,
  }
}
