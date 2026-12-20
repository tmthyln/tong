<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch, nextTick } from 'vue'
import { useRoute } from 'vue-router'
import { useLocalStorage } from '@vueuse/core'
import { marked } from 'marked'
import DefinePopup from '../components/dictionary/DefinePopup.vue'
import { useUser } from '../composables/useUser'
import { useTranslation, translatorLabel } from '../composables/useTranslation'
import { useSelectionToolbar } from '../composables/useSelectionToolbar'
import { useTranslationAgent } from '../composables/useTranslationAgent'
import { useAlignmentView } from '../composables/useAlignmentView'
import InlineSuggestions from '../components/agent/InlineSuggestions.vue'
import type { Entity, Chunk, Document, SimilarDoc } from '../types/document'
import { isTranslationNotReady, type EnrichmentRunStatus } from '../composables/translationReadiness'

type DocumentMode = 'reading' | 'translation' | 'reader'

const route = useRoute()
const { userId, userType } = useUser()
/** The public user can read but not save: drafts are shown read-only. */
const canEdit = computed(() => userType.value !== 'public')
const { recordAction: recordAgentAction } = useTranslationAgent()
const documentMode = useLocalStorage<DocumentMode>('pref:documentMode', 'reading')
const document = ref<Document | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
let gridResizeObserver: ResizeObserver | null = null
let chunkObserver: IntersectionObserver | null = null
const observedChunks = new Set<number>()
const pendingSeen = new Set<number>()
let seenFlushTimer: ReturnType<typeof setTimeout> | null = null

function flushSeen(useBeacon = false) {
  if (seenFlushTimer) {
    clearTimeout(seenFlushTimer)
    seenFlushTimer = null
  }
  if (pendingSeen.size === 0) return
  const chunkIds = [...pendingSeen]
  pendingSeen.clear()
  const body = JSON.stringify({ chunkIds })
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon('/api/library/chunks/seen', new Blob([body], { type: 'application/json' }))
  } else {
    fetch('/api/library/chunks/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    })
  }
}

function scheduleSeen(chunkId: number) {
  pendingSeen.add(chunkId)
  if (document.value) {
    recordAgentAction({ type: 'chunk_seen', documentId: document.value.id, chunkId, at: new Date().toISOString() })
  }
  if (seenFlushTimer) clearTimeout(seenFlushTimer)
  seenFlushTimer = setTimeout(() => flushSeen(false), 1500)
}

function onVisibilityChange() {
  if (window.document.visibilityState === 'hidden') flushSeen(true)
}

function onPageHide() {
  flushSeen(true)
}

const documentTitle = computed(() => {
  if (!document.value) return ''
  return document.value.title || document.value.filename
})

function translatorStatus(chunk: Chunk): 'none' | 'ai' | 'self' | 'other' {
  const t = chunk.translationTranslator
  if (!t) return 'none'
  if (t.startsWith('ai:') || t.startsWith('mt:')) return 'ai'
  if (t === userId.value) return 'self'
  return 'other'
}

// Summary for the header chip: distinct entities (document-scoped parents plus
// chunk-scoped orphans grouped by text) and their total mentions across chunks.
const entitySummary = computed<{ distinct: number; total: number }>(() => {
  const doc = document.value
  if (!doc) return { distinct: 0, total: 0 }
  const docEntityIds = new Set(doc.entities.map(e => e.id))
  const seen = new Set<string>()
  let total = 0
  for (const chunk of doc.chunks) {
    for (const e of chunk.entities) {
      let key: string
      if (e.parentId != null) {
        if (!docEntityIds.has(e.parentId)) continue
        key = `parent:${e.parentId}`
      } else {
        const text = e.extractedText || e.label || ''
        if (!text) continue
        key = `orphan:${text}`
      }
      seen.add(key)
      total++
    }
  }
  return { distinct: seen.size, total }
})

// Set of entity IDs that are the first occurrence of their identity key across all chunks
const firstOccurrenceEntityIds = computed<Set<number>>(() => {
  const doc = document.value
  if (!doc) return new Set()
  const seen = new Set<string>()
  const ids = new Set<number>()
  for (const chunk of doc.chunks) {
    for (const entity of chunk.entities) {
      const key = entity.parentId != null
        ? `parent:${entity.parentId}`
        : `orphan:${entity.extractedText}`
      if (!seen.has(key)) {
        seen.add(key)
        ids.add(entity.id)
      }
    }
  }
  return ids
})

// Map from entity id → entity, built from document-level and all chunks
const entityById = computed<Map<number, Entity>>(() => {
  const map = new Map<number, Entity>()
  for (const e of document.value?.entities ?? []) {
    map.set(e.id, e)
  }
  for (const chunk of document.value?.chunks ?? []) {
    for (const e of chunk.entities) {
      map.set(e.id, e)
    }
  }
  return map
})

type RelDisplay = { key: string; edgeLabel: string; otherName: string }

// Map from parent entity ID → display-ready relationships
const docRelsByEntityId = computed<Map<number, RelDisplay[]>>(() => {
  const map = new Map<number, RelDisplay[]>()
  for (const rel of document.value?.relationships ?? []) {
    const fromEntry: RelDisplay = { key: `${rel.id}:from`, edgeLabel: rel.edgeType, otherName: rel.toLabel ?? '?' }
    const toEntry: RelDisplay   = { key: `${rel.id}:to`, edgeLabel: rel.edgeReverseName ?? `← ${rel.edgeType}`, otherName: rel.fromLabel ?? '?' }
    if (!map.has(rel.fromEntityId)) map.set(rel.fromEntityId, [])
    if (!map.has(rel.toEntityId))   map.set(rel.toEntityId, [])
    map.get(rel.fromEntityId)!.push(fromEntry)
    map.get(rel.toEntityId)!.push(toEntry)
  }
  return map
})

// Map from chunk entity ID → display-ready relationships
const chunkRelsByEntityId = computed<Map<number, RelDisplay[]>>(() => {
  const map = new Map<number, RelDisplay[]>()
  for (const rel of document.value?.chunkRelationships ?? []) {
    const fromEntry: RelDisplay = { key: `${rel.id}:from`, edgeLabel: rel.edgeType, otherName: rel.toText ?? '?' }
    const toEntry: RelDisplay   = { key: `${rel.id}:to`, edgeLabel: rel.edgeReverseName ?? `← ${rel.edgeType}`, otherName: rel.fromText ?? '?' }
    if (!map.has(rel.fromEntityId)) map.set(rel.fromEntityId, [])
    if (!map.has(rel.toEntityId))   map.set(rel.toEntityId, [])
    map.get(rel.fromEntityId)!.push(fromEntry)
    map.get(rel.toEntityId)!.push(toEntry)
  }
  return map
})

function getEntityRels(entity: Entity): RelDisplay[] {
  if (entity.parentId != null) return docRelsByEntityId.value.get(entity.parentId) ?? []
  return chunkRelsByEntityId.value.get(entity.id) ?? []
}

function renderChunk(chunk: Chunk): string {
  const entities = chunk.entities
    .filter((e): e is Entity & { startIndex: number; endIndex: number; extractedText: string } =>
      e.startIndex != null && e.endIndex != null && e.extractedText != null
    )
    .sort((a, b) => a.startIndex - b.startIndex)

  if (entities.length === 0) {
    return marked(chunk.content) as string
  }

  // Build content with entity underline spans inserted
  // Process from end to start to preserve indices
  let content = chunk.content
  for (let i = entities.length - 1; i >= 0; i--) {
    const e = entities[i]!
    const tooltip = e.label ? `${e.entityType}: ${e.label}` : e.entityType
    const before = content.slice(0, e.startIndex)
    const text = content.slice(e.startIndex, e.endIndex)
    const after = content.slice(e.endIndex)
    content = `${before}<span class="entity-underline" data-entity-id="${e.id}" title="${tooltip.replace(/"/g, '&quot;')}">${text}</span>${after}`
  }

  return marked(content) as string
}

// ── Scrollbar overview ────────────────────────────────────────────────────────

function resolveThemeColor(varName: string): string {
  const raw = getComputedStyle(window.document.documentElement).getPropertyValue(varName).trim()
  return `rgba(${raw}, 0.65)`
}

function updateScrollbarStyle(segments: Array<{ topPct: number; bottomPct: number; color: string }> | null) {
  const id = 'tong-chunk-scrollbar'
  let styleEl = window.document.getElementById(id) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = window.document.createElement('style')
    styleEl.id = id
    window.document.head.appendChild(styleEl)
  }
  if (!segments || segments.length === 0) {
    styleEl.textContent = ''
    return
  }
  const sorted = [...segments].sort((a, b) => a.topPct - b.topPct)
  const stops: string[] = []
  let lastEnd = 0
  for (const seg of sorted) {
    const start = Math.max(seg.topPct, lastEnd)
    if (start > lastEnd) stops.push(`transparent ${lastEnd.toFixed(3)}% ${start.toFixed(3)}%`)
    stops.push(`${seg.color} ${start.toFixed(3)}% ${seg.bottomPct.toFixed(3)}%`)
    lastEnd = seg.bottomPct
  }
  if (lastEnd < 100) stops.push(`transparent ${lastEnd.toFixed(3)}% 100%`)
  const gradient = `linear-gradient(to bottom, ${stops.join(', ')})`
  // The page's own scrollbar only (html::): unscoped, every inner scroller (menus, diff panels) got the gradient.
  styleEl.textContent = [
    'html::-webkit-scrollbar { width: 12px; }',
    `html::-webkit-scrollbar-track { background: ${gradient}; }`,
    'html::-webkit-scrollbar-thumb { background: rgba(100,100,100,0.9); border-radius: 6px; border: 2px solid rgba(255,255,255,0.35); }',
    'html::-webkit-scrollbar-thumb:hover { background: rgba(60,60,60,0.95); border-radius: 6px; border: 2px solid rgba(255,255,255,0.35); }',
  ].join('\n')
}

// ── Composables ───────────────────────────────────────────────────────────────

const {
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
  shownDraftMeta,
  viewingOlderDraft,
  restoreDraft,
  showLatestDraft,
  retranslating,
  retranslated,
  watchRetranslation,
} = useTranslation(document, computeOverview, documentMode)

/** Compare → "Restore draft N": leave compare without saving its editor, open draft N and make it the latest. */
async function restoreComparedDraft(chunk: Chunk) {
  const i = compareState.value[chunk.id]?.draftIndex
  if (i == null) return
  delete compareState.value[chunk.id]
  await loadDraft(chunk, i)
  restoreDraft(chunk)
}

/** The hover note stays on screen near the right edge (it is up to 360px wide). */
const viewportWidth = () => window.innerWidth

const formatDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString() : '')

const {
  toolbar,
  toolbarRef,
  toolbarStyle,
  activeEntityId,
  activeParentId,
  activeEntityInfo,
  onHeaderPointerDown,
  onContentMouseUp,
  onContentClick,
  onContentDblClick,
  lookupInDictionary,
  reclamp,
  summarizeEntity,
  openPrefTranslation,
  setPreferredTranslation,
  openEntityCreate,
  createEntity,
  deleteEntity,
  markFailed,
} = useSelectionToolbar(document, entityById, fetchDocument, watchRetranslation)

const judgeMenuOpen = ref(false)

const {
  alignmentEnabled,
  alignmentOn,
  toggleAlignment,
  editingChunkId,
  alignmentComputing,
  isAligned,
  alignerStatus,
  alignerProgress,
  alignerDevice,
  alignerError,
  onAlignmentMouseMove,
  onAlignmentMouseLeave,
  startEdit,
  stopEdit,
  registerAlignmentSource,
  alignmentHoverNote,
  chunkAlignmentIssues,
  refreshStoredAlignments,
  judgeInfo,
  judgeSignedIn,
  judgeLocalEstimate,
  judgeBusy,
  alignAllProgress,
  startJudge,
  loadJudge,
  alignInBackground,
  alignmentMarks,
  setAlignmentMark,
  documentIssues,
  goToIssue,
  flashIssue,
  judgeOutcome,
  highlightSourceCounterparts,
} = useAlignmentView(document, translations, translationMode, (chunkId) => {
  const chunk = document.value?.chunks.find((c) => c.id === chunkId)
  return !chunk || !viewingOlderDraft(chunk)
})
// A clicked entity's mentions are highlighted in the source: highlight their counterparts in the drafts too.
watch([activeEntityId, activeParentId], async () => {
  await nextTick()
  highlightSourceCounterparts(activeEntityId.value == null ? null
    : () => [...window.document.querySelectorAll('.entity-underline--highlighted, .entity-underline--highlighted-solo')])
})

// Opening the Check meaning menu refreshes the server's estimate (the background pass may have aligned more since).
watch(judgeMenuOpen, (open) => { if (open) void loadJudge() })
const judgeSnackbar = computed({
  get: () => judgeOutcome.value != null,
  set: (v: boolean) => { if (!v) judgeOutcome.value = null },
})
/** Chunks with a draft (the meaning check covers these). */
const draftedChunks = computed(() => document.value?.chunks.filter((c) => (translations.value[c.id] ?? c.translation ?? '').trim()).length ?? 0)

/**
 * Probably nothing new to judge (the server's estimate counts stored alignments, which may predate an edit not yet
 * re-aligned): said in the menu, but Run stays available — the server answers "nothing to judge" if so.
 */
const nothingToJudge = computed(() => {
  const info = judgeInfo.value
  return !!info && judgeSignedIn.value && info.estimate.groups === 0 && info.estimate.chunks >= draftedChunks.value
})

/**
 * The issue last navigated to, by identity: the list changes as chunks align on screen (stored issues are replaced by
 * freshly classified ones), and a position would then point at another issue.
 */
const currentIssue = ref<{ chunkId: number; message: string } | null>(null)
const issueCursor = computed(() => {
  const c = currentIssue.value
  return c ? documentIssues.value.findIndex((d) => d.chunkId === c.chunkId && d.issue.message === c.message) : -1
})
function stepIssue(delta: number) {
  const list = documentIssues.value
  if (!list.length) return
  let i = issueCursor.value
  if (i < 0 && currentIssue.value) {
    // the issue went away: continue from where it was in reading order
    const order = document.value?.chunks.map((c) => c.id) ?? []
    const at = order.indexOf(currentIssue.value.chunkId)
    const nextIdx = list.findIndex((d) => order.indexOf(d.chunkId) > at)
    i = (nextIdx < 0 ? list.length : nextIdx) - (delta > 0 ? 1 : 0)
  }
  const target = list[((i < 0 && delta < 0 ? 0 : i) + delta + list.length) % list.length]!
  currentIssue.value = { chunkId: target.chunkId, message: target.issue.message }
  void goToIssue(target)
}

// Human and agent edits are aligned (and stored) automatically; MT drafts only when shown in the alignment view.
onDraftChanged((chunkId, content) => void alignInBackground(chunkId, content))

const similarDocs = ref<SimilarDoc[] | null>(null)
const similarLoading = ref(false)

const enrichments = ref<EnrichmentRunStatus[] | null>(null)
const translationNotReady = computed(
  () => enrichments.value !== null && isTranslationNotReady(enrichments.value)
)

async function fetchEnrichments() {
  const id = route.params.id
  if (!id) return
  try {
    const response = await fetch(`/api/library/document/${id}/enrichments`)
    if (response.ok) {
      const data = await response.json()
      enrichments.value = data.enrichments
    }
  } catch {
    // non-critical — fail silently
  }
}

// ── Document fetch ────────────────────────────────────────────────────────────

async function fetchSimilarDocs() {
  const id = route.params.id
  if (!id) return
  similarLoading.value = true
  try {
    const response = await fetch(`/api/library/document/${id}/similar`)
    if (response.ok) {
      similarDocs.value = await response.json()
    }
  } catch {
    // non-critical — fail silently
  } finally {
    similarLoading.value = false
  }
}

async function fetchDocument() {
  const id = route.params.id
  if (!id) {
    error.value = 'No document ID provided'
    return
  }

  loading.value = true
  error.value = null

  try {
    const response = await fetch(`/api/library/document/${id}`)
    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to fetch document')
    }
    document.value = await response.json()
    if (document.value) {
      recordAgentAction({ type: 'document_opened', documentId: document.value.id, at: new Date().toISOString() })
    }
    if (translationMode.value) {
      await nextTick()
      computeOverview()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load document'
  } finally {
    loading.value = false
  }
}

function computeOverview() {
  if (!translationMode.value || !document.value) {
    updateScrollbarStyle(null)
    return
  }
  const totalHeight = window.document.documentElement.scrollHeight
  if (totalHeight === 0) return
  const segments: Array<{ topPct: number; bottomPct: number; color: string }> = []
  for (const chunk of document.value.chunks) {
    const status = translatorStatus(chunk)
    let colorVar: string
    if (status === 'ai') colorVar = '--v-theme-warning'
    else if (status === 'self') colorVar = '--v-theme-success'
    else if (status === 'other') colorVar = '--v-theme-primary'
    else continue
    const el = window.document.querySelector<HTMLElement>(`[data-chunk-id="${chunk.id}"]`)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    const topPct = (rect.top + window.scrollY) / totalHeight * 100
    segments.push({ topPct, bottomPct: topPct + rect.height / totalHeight * 100, color: resolveThemeColor(colorVar) })
  }
  updateScrollbarStyle(segments)
}

watch(translationMode, async (val) => {
  if (!val) {
    updateScrollbarStyle(null)
    gridResizeObserver?.disconnect()
    gridResizeObserver = null
    return
  }
  await nextTick()
  computeOverview()
  const grid = window.document.querySelector<HTMLElement>('.translation-grid')
  if (grid) {
    gridResizeObserver = new ResizeObserver(computeOverview)
    gridResizeObserver.observe(grid)
  }
})

function clickAnnotation(chunkId: number, entityId: number) {
  const chunkEl = window.document.querySelector<HTMLElement>(`[data-chunk-id="${chunkId}"]`)
  if (!chunkEl) return
  const span = chunkEl.querySelector<HTMLElement>(`.entity-underline[data-entity-id="${entityId}"]`)
  span?.click()
}

function observeChunks() {
  if (!chunkObserver) return
  const els = window.document.querySelectorAll<HTMLElement>('[data-chunk-id]')
  for (const el of els) {
    const chunkId = Number(el.getAttribute('data-chunk-id'))
    if (!observedChunks.has(chunkId)) {
      observedChunks.add(chunkId)
      chunkObserver.observe(el)
    }
  }
}

/** Deep link from the wiki's evidence inspector: /document/:id?chunk=<chunkId> scrolls to and flashes the chunk. */
function revealLinkedChunk() {
  const id = Number(route.query.chunk)
  if (!id) return
  const el = window.document.querySelector<HTMLElement>(`[data-chunk-id="${id}"]`)
  if (!el) return
  // Instant, and again once late content (drafts, annotations) has shifted the layout.
  el.scrollIntoView({ block: 'center' })
  setTimeout(() => el.scrollIntoView({ block: 'center' }), 400)
  el.classList.add('chunk-flash')
  setTimeout(() => el.classList.remove('chunk-flash'), 2400)
}

// A "Show passage" link to this document (agent panel) only changes the query.
watch(() => route.query.chunk, () => revealLinkedChunk())

watch(document, async (val) => {
  if (!val) return
  observedChunks.clear()
  await nextTick()
  observeChunks()
  revealLinkedChunk()
})

onMounted(() => {
  window.addEventListener('resize', computeOverview)
  window.document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)

  chunkObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const chunkId = Number((entry.target as HTMLElement).getAttribute('data-chunk-id'))
        chunkObserver!.unobserve(entry.target)
        scheduleSeen(chunkId)
      }
    },
    { threshold: 0.5 }
  )

  fetchDocument()
  fetchSimilarDocs()
  fetchEnrichments()
})

onUnmounted(() => {
  window.removeEventListener('resize', computeOverview)
  window.document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', onPageHide)
  flushSeen(true)
  gridResizeObserver?.disconnect()
  chunkObserver?.disconnect()
  chunkObserver = null
  observedChunks.clear()
  window.document.getElementById('tong-chunk-scrollbar')?.remove()
})
</script>

<template>
  <div class="w-100 pa-4 document-page">
    <v-progress-linear v-if="loading" indeterminate />

    <v-alert v-if="error" type="error" class="mb-4">
      {{ error }}
    </v-alert>

    <template v-if="document">
      <div class="d-flex align-center mb-4 document-header">
        <v-btn icon="mdi-arrow-left" variant="text" to="/library" title="Back to the library" />
        <h1 class="text-h4 ml-2" :title="documentTitle">{{ documentTitle }}</h1>
        <template v-if="documentMode === 'translation'">
          <span v-if="alignmentOn && alignerStatus === 'loading'" class="aligner-status mr-2">
            <template v-if="alignerProgress < 0.99">Loading aligner {{ Math.round(alignerProgress * 100) }}%</template>
            <template v-else>Starting aligner…</template>
          </span>
          <span v-else-if="alignmentOn && alignerStatus === 'error'" class="aligner-status text-error mr-2" :title="alignerError ?? ''">
            Aligner unavailable
          </span>
          <span v-else-if="alignmentOn && judgeBusy === 'aligning' && alignAllProgress" class="aligner-status mr-2">
            Aligning chunks {{ alignAllProgress.done }}/{{ alignAllProgress.total }}…
          </span>
          <span v-else-if="alignmentOn && judgeBusy === 'judging'" class="aligner-status mr-2">
            Checking meaning…
          </span>
          <span v-else-if="alignmentOn && alignmentComputing.size > 0" class="aligner-status mr-2">
            Aligning {{ alignmentComputing.size }} chunk{{ alignmentComputing.size === 1 ? '' : 's' }}…
          </span>
          <div v-if="alignmentOn && documentIssues.length" class="issue-nav mr-1" role="group" aria-label="Translation issues">
            <v-btn icon="mdi-chevron-up" size="x-small" variant="text" title="Previous issue" @click="stepIssue(-1)" />
            <button type="button" class="issue-nav-label" title="Go to the next issue" @click="stepIssue(1)">
              <v-icon size="14" icon="mdi-alert-outline" />
              <template v-if="issueCursor >= 0">{{ issueCursor + 1 }}/</template>{{ documentIssues.length }} issue{{ documentIssues.length === 1 ? '' : 's' }}
            </button>
            <v-btn icon="mdi-chevron-down" size="x-small" variant="text" title="Next issue" @click="stepIssue(1)" />
          </div>
          <v-menu v-if="alignmentOn" :close-on-content-click="false" location="bottom end">
            <template #activator="{ props }">
              <v-btn v-bind="props" icon="mdi-format-underline" variant="text" class="mr-1" title="Alignment marks: what they mean, and which to show" />
            </template>
            <v-card max-width="380" class="pa-3 marks-card">
              <div class="text-subtitle-2 mb-1">Alignment marks</div>
              <div class="text-body-2 text-medium-emphasis mb-2">
                Hover a word to highlight its counterparts on the other side; select a stretch to highlight all of theirs.
              </div>
              <label class="marks-row">
                <input type="checkbox" aria-label="Show issues" :checked="alignmentMarks.issues" @change="setAlignmentMark('issues', ($event.target as HTMLInputElement).checked)">
                <span class="mark-sample mark-sample--issue">word</span>
                <span>Issues: possible mistranslations (Check meaning), numbers or names rendered differently, untranslated text</span>
              </label>
              <label class="marks-row">
                <input type="checkbox" aria-label="Show words with no counterpart" :checked="alignmentMarks.gaps" @change="setAlignmentMark('gaps', ($event.target as HTMLInputElement).checked)">
                <span class="mark-sample mark-sample--gap">word</span>
                <span>No counterpart on the other side: possible omission (source) or addition (translation). Often fine.</span>
              </label>
              <label class="marks-row">
                <input type="checkbox" aria-label="Show partial equivalents" :checked="alignmentMarks.partial" @change="setAlignmentMark('partial', ($event.target as HTMLInputElement).checked)">
                <span class="mark-sample mark-sample--partial">word</span>
                <span>Partial equivalent: more general or specific, or a nuance lost (after Check meaning)</span>
              </label>
              <div class="marks-row marks-row--static">
                <span class="mark-sample mark-sample--entity">名字</span>
                <span>Named entity (click for its actions)</span>
              </div>
            </v-card>
          </v-menu>
          <v-menu v-if="alignmentOn" v-model="judgeMenuOpen" :close-on-content-click="false" location="bottom end">
            <template #activator="{ props }">
              <v-btn v-bind="props" icon="mdi-scale-balance" variant="text" class="mr-1" :loading="!!judgeBusy" title="Check meaning: mistranslation judge" />
            </template>
            <v-card max-width="380" class="pa-3 judge-card">
              <div class="text-subtitle-2 mb-1">Check meaning</div>
              <div class="text-body-2 mb-2">
                A decision model ({{ judgeInfo?.judge?.label ?? 'GLiDE 27B' }}) judges every aligned word group of this document for mistranslations; flagged ones,
                and the alignment checks' issues, go to the translation agent. Chunks not yet aligned are aligned first.
              </div>
              <v-alert v-if="!judgeSignedIn" type="info" variant="tonal" density="compact" class="text-body-2 mb-2">
                Sign in (account menu, top right) to run the check: it stores its results and spends on your account.
                While signed out, alignments are shown but not saved.
              </v-alert>
              <div class="text-body-2 mb-2">
                <template v-if="judgeSignedIn && judgeInfo && nothingToJudge">
                  All {{ judgeInfo.estimate.chunks }} aligned chunk{{ judgeInfo.estimate.chunks === 1 ? ' has' : 's have' }} been judged; drafts edited since are aligned and judged when you run it again.
                </template>
                <template v-else-if="judgeSignedIn && judgeInfo">
                  {{ judgeInfo.estimate.groups }} groups to judge in {{ judgeInfo.estimate.chunks }} aligned chunk{{ judgeInfo.estimate.chunks === 1 ? '' : 's' }}
                  ≈ ${{ judgeInfo.estimate.usd.toFixed(3) }}<template v-if="draftedChunks > judgeInfo.estimate.chunks">, plus {{ draftedChunks - judgeInfo.estimate.chunks }} chunk{{ draftedChunks - judgeInfo.estimate.chunks === 1 ? '' : 's' }} still to align</template>
                </template>
                <template v-else-if="judgeLocalEstimate.chunks || !judgeInfo">
                  {{ judgeLocalEstimate.groups }} groups to judge in {{ judgeLocalEstimate.chunks }} chunk{{ judgeLocalEstimate.chunks === 1 ? '' : 's' }} aligned so far
                  ≈ ${{ judgeLocalEstimate.usd.toFixed(3) }}<template v-if="judgeLocalEstimate.pendingChunks">, plus {{ judgeLocalEstimate.pendingChunks }} chunk{{ judgeLocalEstimate.pendingChunks === 1 ? '' : 's' }} still to align</template>
                </template>
                <template v-else>
                  {{ judgeInfo.estimate.groups }} groups to judge in {{ judgeInfo.estimate.chunks }} aligned chunk{{ judgeInfo.estimate.chunks === 1 ? '' : 's' }}
                  ≈ ${{ judgeInfo.estimate.usd.toFixed(3) }}
                </template>
                <template v-if="!nothingToJudge">(cap ${{ judgeInfo?.capUsd ?? 1 }} per run)</template>
              </div>
              <div v-if="judgeInfo?.run" class="text-caption mb-2">
                Last run {{ new Date(judgeInfo.run.startedAt).toLocaleString() }}: {{ judgeInfo.run.status }}<template v-if="judgeInfo.run.summary">
                  · {{ judgeInfo.run.summary.groupsJudged }} groups · {{ judgeInfo.run.summary.mistranslations }} possible mistranslation{{ judgeInfo.run.summary.mistranslations === 1 ? '' : 's' }}
                  · ${{ (judgeInfo.run.summary.usd ?? 0).toFixed(3) }}<template v-if="judgeInfo.run.summary.truncated"> · stopped at the cap</template></template>
                <template v-if="judgeInfo.run.error"> · {{ judgeInfo.run.error }}</template>
              </div>
              <div v-if="judgeInfo?.error" class="text-caption text-error mb-2">{{ judgeInfo.error }}</div>
              <v-btn color="primary" size="small" :variant="nothingToJudge ? 'tonal' : 'flat'" :disabled="!!judgeBusy || !judgeSignedIn" @click="judgeMenuOpen = false; startJudge()">Run</v-btn>
            </v-card>
          </v-menu>
          <v-btn
            icon="mdi-vector-link"
            :variant="alignmentEnabled ? 'tonal' : 'text'"
            :color="alignmentEnabled ? 'primary' : undefined"
            class="mr-2"
            :title="alignmentEnabled
              ? `Hide word alignment${alignerDevice ? ` (aligner on ${alignerDevice === 'webgpu' ? 'GPU' : 'CPU'})` : ''}`
              : 'Show word alignment (downloads a 190 MB model once)'"
            @click="toggleAlignment"
          />
        </template>
        <v-btn-toggle v-model="documentMode" mandatory variant="outlined" rounded="lg">
          <v-btn value="reading"     icon="mdi-book-open-variant"  title="Read" />
          <v-btn value="translation" icon="mdi-translate"          title="Translate" />
          <v-btn value="reader"      icon="mdi-card-text-outline"  title="Reader" />
        </v-btn-toggle>
      </div>

      <v-alert
        v-if="documentMode === 'translation' && translationNotReady"
        type="warning"
        variant="tonal"
        class="mb-4"
      >
        Initial translation drafts are still being generated for this document. Some chunks may not have a translation yet.
      </v-alert>

      <div v-if="entitySummary.distinct" class="mb-4">
        <v-chip size="small" variant="tonal" color="blue" prepend-icon="mdi-tag-multiple-outline">
          {{ entitySummary.distinct }} {{ entitySummary.distinct === 1 ? 'entity' : 'entities' }}
          found {{ entitySummary.total }} {{ entitySummary.total === 1 ? 'time' : 'times' }}
        </v-chip>
      </div>

      <!-- Reading / Translation view (unified) -->
      <div
        class="translation-layout"
        :class="{ 'translation-layout--reading': documentMode === 'reading' }"
        @mouseup="onContentMouseUp"
        @dblclick="onContentDblClick"
        @click="onContentClick"
        @mousemove="onAlignmentMouseMove"
        @mouseleave="onAlignmentMouseLeave"
      >
        <v-card class="translation-text-card" />
        <div class="translation-grid">
          <template v-for="(chunk, chunkIndex) in document.chunks" :key="chunk.id">
            <div
              class="document-content translation-chunk-text"
              :class="{
                'translation-chunk-text--active': focusedChunkId === chunk.id,
                'translation-chunk-text--ai':    translationMode && translatorStatus(chunk) === 'ai',
                'translation-chunk-text--self':  translationMode && translatorStatus(chunk) === 'self',
                'translation-chunk-text--other': translationMode && translatorStatus(chunk) === 'other',
              }"
              :data-chunk-id="chunk.id"
              :ref="(el) => registerAlignmentSource(chunk.id, el as Element | null)"
              v-html="renderChunk(chunk)"
            />
            <div v-if="documentMode === 'translation'" class="translation-chunk-input" :data-chunk-id="chunk.id">
              <!-- An older draft opened from the history -->
              <div v-if="viewingOlderDraft(chunk) && !compareState[chunk.id]" class="older-draft-bar" role="status">
                <v-icon size="small" icon="mdi-history" />
                <span>Viewing older draft {{ currentDraftIndices[chunk.id] }} of {{ chunk.availableTranslationDrafts.length }}. Edits are saved as a new draft.</span>
                <v-spacer />
                <v-btn size="x-small" variant="text" @click="restoreDraft(chunk)">Restore as latest</v-btn>
                <v-btn size="x-small" variant="text" @click="showLatestDraft(chunk)">Back to latest</v-btn>
              </div>
              <!-- Compare mode: side-by-side diff -->
              <template v-if="compareState[chunk.id]">
                <div class="diff-view">
                  <div class="diff-panel">
                    <div class="diff-panel-header">Draft {{ compareState[chunk.id]!.draftIndex }}</div>
                    <div class="diff-content" v-html="compareState[chunk.id]!.oldHtml"></div>
                  </div>
                  <div class="diff-panel">
                    <div class="diff-panel-header">Draft {{ currentDraftIndices[chunk.id] }} (editing)</div>
                    <div
                      contenteditable="true"
                      class="diff-content diff-content--editable"
                      :ref="(el) => { diffEditorRefs[chunk.id] = el as HTMLElement | null }"
                      @input="onDiffInput(chunk.id, $event)"
                    />
                  </div>
                </div>
                <div class="diff-exit-row">
                  <v-btn
                    v-if="canEdit"
                    size="small"
                    variant="text"
                    density="compact"
                    prepend-icon="mdi-history"
                    @click="restoreComparedDraft(chunk)"
                  >Restore draft {{ compareState[chunk.id]!.draftIndex }}</v-btn>
                  <v-btn size="small" variant="text" density="compact" @click="exitCompare(chunk.id)">Done</v-btn>
                </div>
              </template>

              <!-- Alignment view: the draft as text, word-aligned to the source; click to edit -->
              <div
                v-else-if="alignmentOn && editingChunkId !== chunk.id && translations[chunk.id]"
                class="aligned-draft"
                :class="{ 'aligned-draft--pending': !isAligned(chunk.id) }"
                :data-chunk-id="chunk.id"
                title="Click to edit"
                tabindex="0"
                aria-describedby="aligned-draft-hint"
                @click="startEdit(chunk.id, $event)"
                @keydown.enter.self.prevent="startEdit(chunk.id)"
                @keydown.space.self.prevent="startEdit(chunk.id)"
              >{{ translations[chunk.id] }}</div>

              <!-- Normal mode: textarea -->
              <template v-else>
                <v-textarea
                  v-model="translations[chunk.id]"
                  variant="outlined"
                  hide-details
                  auto-grow
                  rows="3"
                  :readonly="!canEdit"
                  :aria-label="`Translation of passage ${chunkIndex + 1}`"
                  :placeholder="canEdit ? 'Translation…' : 'No translation yet'"
                  @focus="focusedChunkId = chunk.id"
                  @blur="focusedChunkId = null; flushSave(chunk.id); stopEdit(chunk.id)"
                  @input="scheduleSave(chunk.id)"
                  @keydown.esc="($event.target as HTMLElement).blur()"
                />
              </template>

              <!-- Below-box meta row -->
              <div v-if="chunk.availableTranslationDrafts.length > 0 || chunk.translationTranslator || saveStatus[chunk.id] || retranslating.has(chunk.id) || (alignmentOn && chunkAlignmentIssues(chunk.id).length)" class="translation-meta-row">
                <span v-if="shownDraftMeta(chunk).translator" class="translation-draft-label" :title="shownDraftMeta(chunk).translator ?? ''">
                  {{ translatorLabel(shownDraftMeta(chunk).translator, userId) }}<template v-if="shownDraftMeta(chunk).dateLastModified"> · {{ formatDate(shownDraftMeta(chunk).dateLastModified) }}</template>
                </span>
                <span v-if="retranslated[chunk.id] && !retranslating.has(chunk.id)" class="translation-save-status">
                  Retranslated with your preferred term ·
                  <button type="button" class="inline-link" @click="startCompare(chunk, retranslated[chunk.id]!)">compare with draft {{ retranslated[chunk.id] }}</button>
                </span>
                <span v-if="retranslating.has(chunk.id)" class="translation-save-status">
                  <v-progress-circular indeterminate size="12" width="2" class="mr-1" />Retranslating with your preferred term…
                </span>
                <span v-if="!canEdit && focusedChunkId === chunk.id" class="translation-save-status text-medium-emphasis">Sign in to edit translations</span>
                <span v-if="saveStatus[chunk.id] === 'saving'" class="translation-save-status">Saving…</span>
                <span v-else-if="saveStatus[chunk.id] === 'saved'" class="translation-save-status text-success">Saved</span>
                <span v-else-if="saveStatus[chunk.id] === 'error'" class="translation-save-status text-error" role="alert">
                  Not saved
                  <v-btn size="x-small" variant="text" color="error" @click="scheduleSave(chunk.id); flushSave(chunk.id)">Retry</v-btn>
                </span>
                <v-menu v-if="alignmentOn && chunkAlignmentIssues(chunk.id).length" open-on-hover open-on-click location="top">
                  <template #activator="{ props }">
                    <v-chip v-bind="props" size="x-small" color="error" variant="tonal" prepend-icon="mdi-alert-outline" class="alignment-issue-chip" link>
                      {{ chunkAlignmentIssues(chunk.id).length }} issue{{ chunkAlignmentIssues(chunk.id).length === 1 ? '' : 's' }}
                    </v-chip>
                  </template>
                  <v-list density="compact" max-width="420">
                    <v-list-item
                      v-for="(issue, k) in chunkAlignmentIssues(chunk.id)"
                      :key="k"
                      class="alignment-issue-line"
                      prepend-icon="mdi-crosshairs-gps"
                      @click="flashIssue(chunk.id, issue)"
                    >{{ issue.message }}</v-list-item>
                  </v-list>
                </v-menu>
                <div v-if="chunk.availableTranslationDrafts.length > 0" class="translation-draft-label">
                  <v-menu v-model="draftMenuOpen[chunk.id]" location="bottom end">
                    <template #activator="{ props }">
                      <button v-bind="props" type="button" class="draft-picker-trigger" :title="'Draft history'">
                        <v-icon size="14" icon="mdi-history" />
                        Draft {{ currentDraftIndices[chunk.id] }} of {{ chunk.availableTranslationDrafts.length }}
                      </button>
                    </template>
                    <v-list density="compact" nav max-width="460">
                      <v-list-item
                        v-for="i in chunk.availableTranslationDrafts.length"
                        :key="i"
                        :active="currentDraftIndices[chunk.id] === i"
                        class="draft-history-item"
                        @click="loadDraft(chunk, i); draftMenuOpen[chunk.id] = false"
                      >
                        <v-list-item-title>
                          Draft {{ i }}<span v-if="i === chunk.availableTranslationDrafts.length" class="text-medium-emphasis"> (latest)</span>
                          <template v-if="chunk.translationDrafts?.[i - 1]">
                            <span class="text-medium-emphasis"> · {{ translatorLabel(chunk.translationDrafts[i - 1]!.translator, userId) }}<template v-if="chunk.translationDrafts[i - 1]!.dateLastModified"> · {{ formatDate(chunk.translationDrafts[i - 1]!.dateLastModified) }}</template></span>
                          </template>
                        </v-list-item-title>
                        <v-list-item-subtitle v-if="chunk.translationDrafts?.[i - 1]?.preview" class="draft-history-preview">{{ chunk.translationDrafts[i - 1]!.preview }}</v-list-item-subtitle>
                        <template #append>
                          <v-btn
                            icon="mdi-compare"
                            size="x-small"
                            variant="text"
                            :title="`Compare draft ${i} with the draft on screen`"
                            @click.stop="startCompare(chunk, i)"
                          />
                        </template>
                      </v-list-item>
                    </v-list>
                  </v-menu>
                </div>
              </div>
            </div>
            <div v-else-if="documentMode === 'reader'" class="reader-chunk-annotation">
              <template v-if="chunk.entities.some(e => firstOccurrenceEntityIds.has(e.id))">
                <div
                  v-for="entity in chunk.entities.filter(e => firstOccurrenceEntityIds.has(e.id))"
                  :key="entity.id"
                  class="reader-annotation-item"
                  :data-entity-id="entity.id"
                  @click="clickAnnotation(chunk.id, entity.id)"
                >
                  <div class="reader-annotation-header">
                    <span class="reader-annotation-text">{{ entity.extractedText }}</span>
                    <span v-if="entity.label || entity.preferredTranslation" class="reader-annotation-label">
                      {{ entity.preferredTranslation || entity.label }}
                    </span>
                    <span class="reader-annotation-type">{{ entity.entityType }}</span>
                  </div>
                  <div v-if="getEntityRels(entity).length" class="reader-annotation-rels">
                    <span v-for="rel in getEntityRels(entity)" :key="rel.key" class="reader-annotation-rel">
                      <span class="reader-annotation-rel-edge">{{ rel.edgeLabel }}</span>
                      <span class="reader-annotation-rel-other">{{ rel.otherName }}</span>
                    </span>
                  </div>
                </div>
              </template>
            </div>
            <InlineSuggestions
              :chunk-id="chunk.id"
              :current-draft="translations[chunk.id] ?? chunk.translation"
              :show-translations="documentMode === 'translation'"
              class="inline-suggestions-row"
            />
          </template>
        </div>
      </div>
    </template>

    <div v-if="similarDocs || similarLoading" class="mt-8">
      <div class="text-subtitle-1 text-medium-emphasis mb-3">Similar Documents</div>
      <div v-if="similarLoading" class="d-flex ga-3">
        <v-skeleton-loader v-for="i in 4" :key="i" type="card" width="220" />
      </div>
      <div v-else-if="similarDocs?.length" class="d-flex flex-wrap ga-3">
        <v-card
          v-for="doc in similarDocs"
          :key="doc.id"
          :to="`/document/${doc.id}`"
          variant="outlined"
          class="similar-doc-card"
        >
          <v-card-title class="text-body-1">{{ doc.title || doc.filename }}</v-card-title>
          <v-card-text class="text-body-2 text-medium-emphasis">
            <span class="similar-doc-snippet">{{ doc.snippet }}</span>
          </v-card-text>
        </v-card>
      </div>
    </div>
  </div>

  <span id="aligned-draft-hint" class="d-sr-only">Translation draft, word-aligned to the source. Press Enter to edit it.</span>

  <v-snackbar v-model="judgeSnackbar" :color="judgeOutcome?.error ? 'error' : undefined" :timeout="judgeOutcome?.error ? -1 : 8000" location="bottom">
    {{ judgeOutcome?.text }}
    <template #actions>
      <v-btn v-if="!judgeOutcome?.error && documentIssues.length" variant="text" @click="judgeSnackbar = false; stepIssue(1)">Show first</v-btn>
      <v-btn variant="text" @click="judgeSnackbar = false">Close</v-btn>
    </template>
  </v-snackbar>

  <!-- ── Selection toolbar (teleported to body) ───────────────────────────── -->
  <Teleport to="body">
    <div
      v-if="alignmentHoverNote"
      class="alignment-note"
      :class="{ 'alignment-note--issue': alignmentHoverNote.issue }"
      :style="{ left: `${Math.max(8, Math.min(alignmentHoverNote.x + 14, viewportWidth() - 372))}px`, top: `${alignmentHoverNote.y + 18}px` }"
    >{{ alignmentHoverNote.text }}</div>

    <div v-if="toolbar.show" ref="toolbarRef" class="selection-toolbar" :style="toolbarStyle">

      <!-- Actions mode: just the button row -->
      <v-card v-if="toolbar.mode === 'actions'" elevation="8" rounded="lg" class="pa-1">
        <div v-if="activeEntityId != null && activeEntityInfo" class="entity-info px-2 pt-1">
          <span class="entity-info-type">{{ activeEntityInfo.type }}</span>
          <span v-if="activeEntityInfo.label && activeEntityInfo.label !== toolbar.text">{{ activeEntityInfo.label }}</span>
          <span v-if="activeEntityInfo.preferredTranslation">→ <strong>{{ activeEntityInfo.preferredTranslation }}</strong></span>
          <span v-else class="text-medium-emphasis">no preferred translation</span>
          <span class="text-medium-emphasis">· {{ activeEntityInfo.mentions }} mention{{ activeEntityInfo.mentions === 1 ? '' : 's' }}</span>
        </div>
        <div v-if="toolbar.notice" class="toolbar-notice px-2 py-1" role="status">
          <v-icon size="small" icon="mdi-check" color="success" /> {{ toolbar.notice }}
        </div>
        <div v-else-if="toolbar.confirmDelete" class="d-flex align-center ga-1 px-2 py-1" role="alert">
          <span class="text-body-2">
            <template v-if="activeEntityInfo?.cascades">Delete “{{ toolbar.text }}” and all {{ activeEntityInfo.mentions }} of its mentions in this document?</template>
            <template v-else>Delete this entity mention “{{ toolbar.text }}”?</template>
          </span>
          <v-btn size="small" variant="text" @click="toolbar.confirmDelete = false">Cancel</v-btn>
          <v-btn size="small" variant="flat" color="error" :loading="toolbar.loading" @click="deleteEntity">Delete</v-btn>
        </div>
        <template v-else>
        <v-btn
          size="small"
          variant="text"
          prepend-icon="mdi-book-search-outline"
          @click="lookupInDictionary"
        >
          Define
        </v-btn>
        <v-btn
          size="small"
          variant="text"
          prepend-icon="mdi-close-circle-outline"
          :loading="toolbar.failLoading"
          title="Mark as not known in your lexicon (for review)"
          @click="markFailed"
        >
          Don't know
        </v-btn>
        <v-btn
          v-if="activeEntityId != null"
          size="small"
          variant="text"
          prepend-icon="mdi-information-outline"
          @click="summarizeEntity"
        >
          Summarize
        </v-btn>
        <v-btn
          v-if="activeEntityId != null"
          size="small"
          variant="text"
          prepend-icon="mdi-translate"
          @click="openPrefTranslation"
        >
          {{ activeEntityInfo?.preferredTranslation ? 'Change translation' : 'Set translation' }}
        </v-btn>
        <v-btn
          v-if="activeEntityId == null && toolbar.chunkId != null && !toolbar.selectionOverlapsEntity"
          size="small"
          variant="text"
          prepend-icon="mdi-tag-plus-outline"
          @click="openEntityCreate"
        >
          Create entity
        </v-btn>
        <v-btn
          v-if="activeEntityId != null"
          size="small"
          variant="text"
          color="error"
          prepend-icon="mdi-delete-outline"
          @click="deleteEntity"
        >
          Delete entity
        </v-btn>
        </template>
        <div v-if="toolbar.error" class="text-caption text-error px-2 pb-1" role="alert">{{ toolbar.error }}</div>
      </v-card>

      <!-- Entity-create mode: create entity from selected text -->
      <v-card v-else-if="toolbar.mode === 'entity-create'" elevation="8" rounded="lg" style="width: 320px;">
        <div class="d-flex align-center px-3 pt-2 pb-1 popup-header" @pointerdown="onHeaderPointerDown">
          <span class="text-body-1 font-weight-medium">{{ toolbar.text }}</span>
          <v-spacer />
          <v-btn icon="mdi-close" variant="text" size="x-small" @click="toolbar.show = false" @pointerdown.stop />
        </div>
        <v-divider />
        <div class="pa-3">
          <div v-if="toolbar.createEntityLoading && toolbar.createEntityTypes.length === 0" class="d-flex justify-center py-3">
            <v-progress-circular indeterminate color="primary" size="24" />
          </div>
          <v-select
            v-else
            v-model="toolbar.createEntityType"
            :items="toolbar.createEntityTypes"
            label="Entity type"
            density="compact"
            variant="outlined"
            hide-details
          />
          <div v-if="toolbar.error" class="text-caption text-error mt-2">{{ toolbar.error }}</div>
        </div>
        <v-divider />
        <div class="px-3 py-2 d-flex justify-end">
          <v-btn
            size="small"
            variant="text"
            :loading="toolbar.createEntityLoading"
            :disabled="!toolbar.createEntityType"
            @click="createEntity"
          >
            Create
          </v-btn>
        </div>
      </v-card>

      <!-- Entity-pref mode: set preferred translation -->
      <v-card v-else-if="toolbar.mode === 'entity-pref'" elevation="8" rounded="lg" style="width: 320px;">
        <div class="d-flex align-center px-3 pt-2 pb-1 popup-header" @pointerdown="onHeaderPointerDown">
          <span class="text-body-1 font-weight-medium">{{ toolbar.text }}</span>
          <v-spacer />
          <v-btn icon="mdi-close" variant="text" size="x-small" @click="toolbar.show = false" @pointerdown.stop />
        </div>
        <v-divider />
        <div class="pa-3">
          <v-text-field
            v-model="toolbar.prefTransInput"
            label="Preferred English translation"
            density="compact"
            variant="outlined"
            hide-details
            autofocus
            @keydown.enter="setPreferredTranslation"
          />
          <div v-if="toolbar.prefTransQueued != null" class="text-caption text-success mt-2" role="status">
            Saved. Retranslating {{ toolbar.prefTransQueued }} passage{{ toolbar.prefTransQueued === 1 ? '' : 's' }}; each new draft appears when it is ready.
          </div>
          <div v-else class="text-caption text-medium-emphasis mt-2">
            Saving retranslates the passage{{ (activeEntityInfo?.mentions ?? 0) === 1 ? '' : 's' }} that mention{{ (activeEntityInfo?.mentions ?? 0) === 1 ? 's' : '' }} it with this term, as new AI drafts. Earlier drafts, yours included, stay in the draft history.
          </div>
          <div v-if="toolbar.error" class="text-caption text-error mt-2">{{ toolbar.error }}</div>
        </div>
        <v-divider />
        <div class="px-3 py-2 d-flex justify-end">
          <v-btn
            size="small"
            variant="text"
            :loading="toolbar.prefTransLoading"
            :disabled="!toolbar.prefTransInput.trim()"
            @click="setPreferredTranslation"
          >
            Save
          </v-btn>
        </div>
      </v-card>

      <!-- Entity mode: in-context entity summary -->
      <v-card v-else-if="toolbar.mode === 'entity'" elevation="8" rounded="lg" style="width: 320px;">
        <div class="d-flex align-center px-3 pt-2 pb-1 popup-header" @pointerdown="onHeaderPointerDown">
          <span class="text-body-1 font-weight-medium">{{ toolbar.text }}</span>
          <v-spacer />
          <v-btn icon="mdi-close" variant="text" size="x-small" @click="toolbar.show = false" @pointerdown.stop />
        </div>
        <v-divider />

        <div v-if="toolbar.entitySummaryLoading" class="d-flex justify-center py-5">
          <v-progress-circular indeterminate color="primary" size="24" />
        </div>

        <v-alert
          v-else-if="toolbar.error"
          type="error"
          variant="tonal"
          density="compact"
          class="ma-2"
          :text="toolbar.error"
        />

        <div v-else-if="toolbar.entitySummary" class="text-body-2 pa-3">
          {{ toolbar.entitySummary }}
        </div>
      </v-card>

      <!-- Dictionary mode: Define runs dictionary → context → AI (DefinePopup.vue) -->
      <DefinePopup
        v-else
        :term="toolbar.text"
        :before="toolbar.before"
        :after="toolbar.after"
        :document-id="document?.id ?? null"
        :chunk-id="toolbar.chunkId"
        @close="toolbar.show = false"
        @drag-start="onHeaderPointerDown"
        @resize="reclamp"
      />

    </div>
  </Teleport>

</template>

<style scoped>
.document-page {
  padding-bottom: 96px !important; /* room to scroll the last passage clear of the agent button */
}

/* The mode switch, alignment tools and issue navigation stay reachable while scrolling a long document. */
.document-header {
  position: sticky;
  top: var(--v-layout-top, 64px);
  z-index: 5;
  background: rgb(var(--v-theme-background));
  margin: -16px -16px 16px !important;
  padding: 8px 16px;
}

.document-header h1 {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 0;
}

/* the tools keep their size; the title gives way (ellipsis, full title on hover) */
.document-header > :not(h1) {
  flex: none;
}

@media (max-width: 1100px) {
  .document-header h1 {
    font-size: 1.5rem !important;
  }
  .document-header .aligner-status {
    max-width: 110px;
  }
}

.document-content {
  font-size: 1.1rem;
  line-height: 1.8;
}

.document-content :deep(p) {
  margin-bottom: 1em;
}

.document-content :deep(h1),
.document-content :deep(h2),
.document-content :deep(h3) {
  margin-top: 1.5em;
  margin-bottom: 0.5em;
}

.translation-layout {
  position: relative;
}

/* Card sits behind the left column, stretched to full height of the layout */
.translation-text-card {
  position: absolute !important;
  left: 0;
  top: 0;
  bottom: 0;
  width: calc(50% - 8px); /* left column of 1fr 1fr grid with 16px column-gap */
  pointer-events: none;
  z-index: 0;
}

.translation-layout--reading .translation-text-card {
  width: 100%;
}

.translation-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  column-gap: 16px;
  position: relative;
  z-index: 1;
}

.translation-layout--reading .translation-grid {
  grid-template-columns: 1fr;
}

/* Inline agent suggestions span the full grid width, appearing under their chunk. */
.inline-suggestions-row {
  grid-column: 1 / -1;
}

.translation-chunk-text {
  padding: 0 20px 0 22px;
  position: relative;
}

.translation-chunk-text::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 2px;
  background: rgba(var(--v-border-color), var(--v-border-opacity));
  transition: width 0.15s ease, background 0.15s ease;
}

.translation-chunk-text--active::before {
  width: 6px;
}

.translation-chunk-text--ai::before {
  background: rgb(var(--v-theme-warning));
}

.translation-chunk-text--self::before {
  background: rgb(var(--v-theme-success));
}

.translation-chunk-text--other::before {
  background: rgb(var(--v-theme-primary));
}

.translation-grid > :first-child {
  padding-top: 16px;
}

.translation-grid > :nth-last-child(2) {
  padding-bottom: 16px;
}

.translation-layout--reading .translation-grid > :nth-last-child(2) {
  padding-bottom: 0;
}

.translation-layout--reading .translation-grid > :last-child {
  padding-bottom: 16px;
}

.translation-chunk-input {
  padding: 8px 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
}

.translation-meta-row {
  margin-top: 4px;
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.translation-draft-label {
  font-size: 0.85rem;
  color: rgba(var(--v-theme-on-surface), 0.5);
  padding-left: 2px;
}

.translation-save-status {
  font-size: 0.85rem;
  padding-left: 2px;
}

.draft-picker-trigger {
  cursor: pointer;
  color: inherit;
  font: inherit;
  border-radius: 4px;
  padding: 0 4px;
}

.draft-picker-trigger:hover,
.draft-picker-trigger:focus-visible {
  background: rgba(var(--v-theme-on-surface), 0.08);
  color: rgba(var(--v-theme-on-surface), 0.87);
}

.inline-link {
  color: rgb(var(--v-theme-primary));
  text-decoration: underline;
  text-underline-offset: 2px;
  font: inherit;
}

.draft-history-preview {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.older-draft-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.85rem;
  padding: 2px 4px 2px 8px;
  margin-bottom: 4px;
  border-radius: 4px;
  background: rgba(var(--v-theme-info), 0.12);
}

.diff-view {
  display: grid;
  grid-template-columns: 1fr 1fr;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-radius: 4px;
  overflow: hidden;
}

.diff-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.diff-panel + .diff-panel {
  border-left: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}

.diff-panel-header {
  font-size: 0.72rem;
  font-weight: 500;
  letter-spacing: 0.03em;
  padding: 4px 10px;
  background: rgba(var(--v-theme-on-surface), 0.04);
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  color: rgba(var(--v-theme-on-surface), 0.5);
}

.diff-content {
  padding: 10px;
  font-size: 1rem;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  min-height: 80px;
}

.diff-content--editable {
  outline: none;
  cursor: text;
}

.diff-content--editable:focus {
  background: rgba(var(--v-theme-primary), 0.03);
}

.diff-content :deep(.diff-removed) {
  background: rgba(239, 68, 68, 0.15);
  text-decoration: line-through;
  color: rgba(var(--v-theme-on-surface), 0.6);
}

.diff-content :deep(.diff-added) {
  background: rgba(34, 197, 94, 0.18);
}

.diff-exit-row {
  display: flex;
  justify-content: flex-end;
  margin-top: 2px;
}

.translation-chunk-input :deep(.v-textarea textarea) {
  font-size: 1rem;
  line-height: 1.6;
}

/* Word alignment view */
.aligner-status {
  font-size: 0.8rem;
  opacity: 0.7;
}

.aligned-draft {
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 4px;
  padding: 16px;
  min-height: 92px;
  font-size: 1rem;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  cursor: text;
}

.aligned-draft:hover {
  border-color: rgba(var(--v-theme-on-surface), 0.6);
}

.aligned-draft:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 1px;
}

.entity-info {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 0.85rem;
}

.entity-info-type {
  font-size: 0.7rem;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: rgba(var(--v-theme-on-surface), 0.6);
}

.toolbar-notice {
  font-size: 0.85rem;
}

.aligned-draft--pending {
  border-style: dashed;
}

.alignment-note {
  position: fixed;
  z-index: 1100;
  max-width: 360px;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 0.8rem;
  line-height: 1.35;
  pointer-events: none;
  background: rgb(var(--v-theme-surface-variant));
  color: rgb(var(--v-theme-on-surface-variant));
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.25);
}

.alignment-note--issue {
  border-left: 3px solid rgb(var(--v-theme-error));
}

.alignment-issue-line {
  font-size: 0.85rem;
}

.issue-nav {
  display: inline-flex;
  align-items: center;
  border-radius: 16px;
  background: rgba(var(--v-theme-error), 0.12);
  color: rgb(var(--v-theme-error));
}

.issue-nav-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.8rem;
  color: inherit;
  padding: 0 2px;
}

.marks-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 0.85rem;
  line-height: 1.35;
  padding: 4px 0;
  cursor: pointer;
}

.marks-row--static {
  cursor: default;
  padding-left: 21px;
}

.mark-sample {
  flex: none;
  width: 44px;
  text-align: center;
  text-underline-offset: 3px;
}

.mark-sample--issue {
  background-color: rgba(var(--v-theme-error), 0.12);
  text-decoration: underline wavy rgba(var(--v-theme-error), 0.95) 1px;
}

.mark-sample--gap {
  text-decoration: underline dotted rgba(var(--v-theme-warning), 0.9) 2px;
}

.mark-sample--partial {
  text-decoration: underline dashed rgba(var(--v-theme-info), 0.8) 1px;
}

.mark-sample--entity {
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.45);
}

/* Selection toolbar */
.selection-toolbar {
  position: fixed;
  z-index: 1000;
  pointer-events: auto;
}

.popup-header {
  cursor: grab;
  user-select: none;
}

.popup-header:active {
  cursor: grabbing;
}

.document-content :deep(.entity-underline) {
  cursor: pointer;
  /* a hairline border, not an underline: the alignment marks (dotted / dashed / wavy) are underlines */
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.45);
  padding-bottom: 1px;
}

.document-content :deep(.entity-underline:hover) {
  border-bottom-color: rgb(var(--v-theme-primary));
}

.document-content :deep(.entity-underline--highlighted) {
  background: rgba(var(--v-theme-primary), 0.35);
  outline: 1px solid rgba(var(--v-theme-primary), 0.6);
  border-radius: 2px;
}

.document-content :deep(.entity-underline--highlighted-solo) {
  background: rgba(var(--v-theme-error), 0.25);
  outline: 1px solid rgba(var(--v-theme-error), 0.5);
  border-radius: 2px;
}

.reader-chunk-annotation {
  padding: 8px 0 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-self: start;
}

.reader-annotation-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  cursor: pointer;
  padding: 3px 6px;
  border-radius: 4px;
  border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity));
  font-size: 0.9rem;
}

.reader-annotation-header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

.reader-annotation-rels {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.reader-annotation-rel {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 0.7rem;
  background: rgba(var(--v-theme-surface-variant), 0.5);
  border-radius: 4px;
  padding: 1px 5px;
  opacity: 0.85;
}

.reader-annotation-rel-edge {
  color: rgba(var(--v-theme-on-surface), 0.55);
  font-style: italic;
}

.reader-annotation-rel-other {
  color: rgba(var(--v-theme-on-surface), 0.9);
}

.reader-annotation-item:hover {
  background: rgba(var(--v-theme-primary), 0.06);
  border-left-color: rgb(var(--v-theme-primary));
}

.reader-annotation-text {
  font-weight: 500;
}

.reader-annotation-label {
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-size: 0.85rem;
}

.reader-annotation-type {
  color: rgba(var(--v-theme-on-surface), 0.4);
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-left: auto;
}

.similar-doc-card {
  flex: 1;
  min-width: 0;
}

.similar-doc-snippet {
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

</style>

<style>
/* CSS Custom Highlight API (src/aligner/dom.ts) — must stay unscoped: ::highlight() takes no attribute selector. */
::highlight(align-hover) {
  background-color: rgba(var(--v-theme-primary), 0.28);
}
::highlight(align-selection) {
  background-color: rgba(var(--v-theme-secondary), 0.35);
  text-decoration: underline solid rgba(var(--v-theme-secondary), 0.9);
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
}
::highlight(align-focus) {
  background-color: rgba(var(--v-theme-primary), 0.14);
}
::highlight(align-omission),
::highlight(align-addition) {
  text-decoration: underline dotted rgba(var(--v-theme-warning), 0.9);
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
}
::highlight(align-partial) {
  text-decoration: underline dashed rgba(var(--v-theme-info), 0.8);
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
}
::highlight(align-entity) {
  background-color: rgba(var(--v-theme-primary), 0.35);
}
::highlight(align-flash) {
  background-color: rgba(var(--v-theme-warning), 0.55);
  color: rgb(var(--v-theme-on-surface));
}
::highlight(align-issue) {
  background-color: rgba(var(--v-theme-error), 0.12);
  text-decoration: underline wavy rgba(var(--v-theme-error), 0.95);
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
}
.chunk-flash {
  animation: chunk-flash 2.4s ease-out;
  border-radius: 4px;
}
@keyframes chunk-flash {
  0%, 40% { background: rgba(var(--v-theme-warning), 0.35); }
  100% { background: transparent; }
}
</style>
