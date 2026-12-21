<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, onUnmounted, computed, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLocalStorage } from '@vueuse/core'
import { marked } from 'marked'
import DefinePopup from '../components/dictionary/DefinePopup.vue'
import { useUser } from '../composables/useUser'
import { useTranslation, translatorLabel, type LiveRoom } from '../composables/useTranslation'
import { useSelectionToolbar } from '../composables/useSelectionToolbar'
import { useTranslationAgent } from '../composables/useTranslationAgent'
import { useAlignmentView } from '../composables/useAlignmentView'
import { useTranslationRoom } from '../composables/useTranslationRoom'
import { useProposals, type MergeInput } from '../composables/useProposals'
import ProposalCard from '../components/translation/ProposalCard.vue'
import CommentThreadCard from '../components/translation/CommentThreadCard.vue'
import { useCommentThreads } from '../composables/useCommentThreads'
import { useDisplay } from 'vuetify'
import InlineSuggestions from '../components/agent/InlineSuggestions.vue'
import TranslationEditor from '../components/translation/TranslationEditor.vue'
import StreamSwitcher from '../components/translation/StreamSwitcher.vue'
import { Text } from '@codemirror/state'
import { parseSegments } from '../../shared/translation/segments'
import type { Entity, Chunk, Document, SimilarDoc, TranslationStream } from '../types/document'
import { isTranslationNotReady, type EnrichmentRunStatus } from '../composables/translationReadiness'

type DocumentMode = 'reading' | 'translation' | 'reader'

const route = useRoute()
const router = useRouter()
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
  if (window.document.visibilityState === 'hidden') {
    flushSeen(true)
    flushAllSaves()
  }
}

function onPageHide() {
  flushSeen(true)
  flushAllSaves()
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

/** The document stream's live room: when connected, the editor edits its shared text and the room saves drafts. */
const {
  room, roomStatus, roomReadOnly, connectRoom, disconnectRoom, syncRoom, restoreInRoom, flushRoom, onRoomDraft, applyInRoom, mergeInRoom,
} = useTranslationRoom()
/**
 * Whether the editor works in the room. Set once the room has synced — after a slow start that fell back to saving
 * through the API, only once those saves are written (the room then brings them in), so nothing typed meanwhile is lost.
 */
const roomBound = ref(false)
/** Typing waits only while the editor switches into the room (a moment), never while the room is being reached. */
const roomBinding = ref(false)
/** Edits made before the room was joined (saved through the API): the room must bring them in before the editor joins. */
let editedBeforeRoom = false
const liveRoom = computed<LiveRoom | null>(() =>
  roomBound.value && room.value && (roomStatus.value === 'live' || roomStatus.value === 'reconnecting')
    ? { sync: syncRoom, restore: restoreInRoom, flush: flushRoom }
    : null)

const {
  translationMode,
  translations,
  currentDraftIndices,
  focusedChunkId,
  saveStatus,
  comparison,
  restoreError,
  draftMenuOpen,
  scheduleSave,
  flushSave,
  flushAllSaves,
  settleSaves,
  resetTranslations,
  applyRoomDraft,
  startCompare,
  closeCompare,
  onDraftChanged,
  shownDraftMeta,
  restoreDraft,
  retranslating,
  retranslated,
  watchRetranslation,
} = useTranslation(document, computeOverview, documentMode, liveRoom, userId)

/**
 * Where a draft in the history sits in the tree, when it is not simply the next step of the stream on screen: written in
 * another stream (what this one follows or was forked from), or from an earlier draft than the one before it.
 */
function draftNote(chunk: Chunk, i: number): string {
  const list = chunk.translationDrafts ?? []
  const d = list[i]
  if (!d) return ''
  const here = currentStream.value?.id ?? null
  if (d.mergeParentId != null) return 'merged in'
  if ((d.streamId ?? null) !== here) {
    const s = d.streamId == null ? 'Main' : streams.value.find((x) => x.id === d.streamId)?.name ?? 'another stream'
    return `in ${s}`
  }
  const prev = list[i - 1]
  if (d.parentId != null && prev?.id != null && d.parentId !== prev.id) {
    const parentIndex = list.findIndex((x) => x.id === d.parentId)
    if (parentIndex >= 0) return `from draft ${parentIndex + 1}`
  }
  return ''
}

const comparedChunk = computed(() => document.value?.chunks.find((c) => c.id === comparison.value?.chunkId) ?? null)
const comparedMeta = computed(() => {
  const c = comparedChunk.value, cmp = comparison.value
  return c && cmp ? c.translationDrafts?.find((d) => d.draftNumber === c.availableTranslationDrafts[cmp.draftIndex - 1]) ?? null : null
})

/** Compare → "Restore draft N": make draft N the passage's text again, as a new draft. */
function restoreComparedDraft() {
  const c = comparedChunk.value, i = comparison.value?.draftIndex
  if (c && i != null) void restoreDraft(c, i)
}

// ── Translation streams ───────────────────────────────────────────────────────

/** The stream asked for in the URL (?stream=<id>; absent = main). */
function requestedStreamId(): number | null {
  const n = Number(route.query.stream)
  return Number.isInteger(n) && n > 0 ? n : null
}
const streams = ref<TranslationStream[]>([])
const currentStream = computed(() => document.value?.translationStream ?? null)
/** A human-only practice stream: AI drafts and the agent's translation suggestions stay out of it. */
const practicing = computed(() => currentStream.value?.kind === 'human')

async function loadStreams() {
  const id = route.params.id
  try {
    const res = await fetch(`/api/library/document/${id}/streams`)
    streams.value = res.ok ? await res.json() as TranslationStream[] : []
  } catch {
    streams.value = []
  }
}

function selectStream(streamId: number | null) {
  void router.replace({ query: { ...route.query, stream: streamId ?? undefined } })
}

async function createStream(s: { name: string; kind: 'human' | 'ai'; from: 'main' | null }, done: (error: string | null) => void) {
  try {
    const res = await fetch(`/api/library/document/${route.params.id}/streams`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s),
    })
    const data = await res.json() as TranslationStream & { error?: string }
    if (!res.ok) return done(data.error ?? 'Could not create the stream')
    streams.value = [...streams.value, data]
    done(null)
    selectStream(data.id)
  } catch {
    done('Could not create the stream')
  }
}

// Switching stream: pending edits are saved to the stream they were typed in, then the other stream's texts load.
watch(() => route.query.stream, async () => {
  if ((document.value?.translationStream?.id ?? null) === requestedStreamId()) return
  await settleSaves()
  await fetchDocument()
})

// ── The translation editor ────────────────────────────────────────────────────

const editorRef = ref<InstanceType<typeof TranslationEditor> | null>(null)
const chunkIds = computed(() => document.value?.chunks.map((c) => c.id) ?? [])
/** Height of each passage's row (source, translation and passage rail side by side), from the editor's measurement. */
const rowHeights = ref<Record<number, number>>({})
const rowStyle = (chunkId: number) => (rowHeights.value[chunkId] ? { minHeight: `${rowHeights.value[chunkId]}px` } : undefined)
const passageClasses = computed<Record<number, string>>(() =>
  focusedChunkId.value != null ? { [focusedChunkId.value]: 'cm-passage--active' } : {})

/** Natural height of what sits beside a passage's translation: its source (with inline suggestions) or its rail. */
function sideHeight(chunkId: number): number | null {
  const src = window.document.querySelector<HTMLElement>(`[data-row-inner="${chunkId}"]`)
  const rail = window.document.querySelector<HTMLElement>(`[data-rail-inner="${chunkId}"]`)
  if (!src && !rail) return null
  return Math.max(src?.getBoundingClientRect().height ?? 0, rail?.getBoundingClientRect().height ?? 0)
}

const rowObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => editorRef.value?.remeasure())
function observeRowInner(el: unknown) {
  if (el instanceof HTMLElement) rowObserver?.observe(el)
}

function onEditorEdit(chunkId: number, text: string, local: boolean) {
  translations.value[chunkId] = text
  if (!local) return
  if (!liveRoom.value) editedBeforeRoom = true
  else if (roomStatus.value === 'reconnecting') editedOffline = true
  scheduleSave(chunkId)
}

onRoomDraft((e) => applyRoomDraft(e))

/**
 * Move the editor into the room once it has synced. What was typed before is saved through the API first and the room
 * must confirm it has read it: joining earlier would show, and then save over it, the room's older text. Tried again
 * while that fails; until then edits keep being saved through the API.
 */
const JOIN_RETRY_MS = 5000
let joining: unknown = null
async function joinRoom() {
  const h = room.value
  if (!h || roomBound.value || joining === h || roomStatus.value !== 'live') return
  // the room's passages must be this document's: never bind the editor to anything else
  const ids = parseSegments(Text.of(h.text.toString().split('\n'))).map((g) => g.chunkId)
  if (ids.join(',') !== chunkIds.value.join(',')) {
    console.warn('[room] passages do not match the document; saving directly')
    return
  }
  joining = h
  roomBinding.value = true
  let ready = true
  try {
    if (editedBeforeRoom) {
      await settleSaves()
      ready = !Object.values(saveStatus.value).includes('error') && await syncRoom()
    }
    if (room.value !== h) return // left meanwhile
    if (ready) {
      editedBeforeRoom = false
      roomBound.value = true
    }
  } finally {
    if (joining === h) {
      joining = null
      roomBinding.value = false
    }
  }
  if (!ready) setTimeout(() => void joinRoom(), JOIN_RETRY_MS)
}
watch(roomStatus, (s) => {
  if (s === 'off' || s === 'connecting') roomBound.value = false
  else if (s === 'live') void joinRoom()
})

/** Edits made while the connection is lost are only in this page until it is back: say so before it is closed. */
let editedOffline = false
watch(roomStatus, () => { editedOffline = false })
function onBeforeUnload(e: BeforeUnloadEvent) {
  if (editedOffline && roomStatus.value === 'reconnecting') e.preventDefault()
}
onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
onUnmounted(() => window.removeEventListener('beforeunload', onBeforeUnload))

/** The room the editor joins: the document stream on screen, in translation mode, as the user signed in. */
watch([() => document.value?.id, () => document.value?.translationStream?.id ?? null, translationMode, userId], ([id, stream, on]) => {
  roomBound.value = false
  joining = null
  roomBinding.value = false
  if (id == null || !on) return disconnectRoom()
  connectRoom(id, stream, { id: userId.value ?? 'public', name: translatorLabel(userId.value, null) || 'Guest' })
}, { immediate: true })
/** Until the room answers (or if it can't be reached), saves go through the API. */
const editorEditable = computed(() => canEdit.value && !roomReadOnly.value && !roomBinding.value)
const editorRoom = computed(() => (liveRoom.value ? room.value : null))

// ── Agent suggestions as tracked changes ──────────────────────────────────────

// ── Comparing with another stream (merge) ─────────────────────────────────────

/** Another stream being compared with the one on screen: its passages are offered as tracked changes. */
const merging = ref<{ streamId: number | null; name: string; passages: MergeInput[] } | null>(null)
const mergeError = ref<string | null>(null)
async function startCompare_(streamId: number | null) {
  mergeError.value = null
  const name = streamId == null ? 'Main' : streams.value.find((x) => x.id === streamId)?.name ?? 'stream'
  try {
    const res = await fetch(`/api/library/document/${route.params.id}${streamId != null ? `?stream=${streamId}` : ''}`)
    if (!res.ok) throw new Error()
    const other = await res.json() as Document
    const passages: MergeInput[] = other.chunks.flatMap((c) => {
      const head = c.translationDrafts?.find((d) => d.draftNumber === c.translationDraftNumber)
      return c.translation != null && head?.id != null ? [{ chunkId: c.id, text: c.translation, draftId: head.id, label: `From ${name}` }] : []
    })
    merging.value = { streamId, name, passages }
  } catch {
    mergeError.value = `Could not load ${name}.`
  }
}
function stopMerge() {
  merging.value = null
}
// another stream on screen: the comparison was with the old one
watch(() => document.value?.translationStream?.id ?? null, () => { merging.value = null })

const {
  proposals, proposalsByChunk, editorProposals, activeProposalId, proposalBusy, acceptHunk, rejectHunk, acceptAllHunks,
  rejectAllHunks, replyToProposal, proposalReplying, proposalReplyError,
} = useProposals({
  document,
  enabled: computed(() => !currentStream.value),
  translations,
  // through the room, recorded as the agent's draft; without the room, an edit of the user's (saved as usual)
  applyAsAgent: async (chunkId, expect, text) => {
    if (liveRoom.value) return applyInRoom(chunkId, expect, text)
    if ((translations.value[chunkId] ?? '') !== expect) return false
    translations.value[chunkId] = text
    scheduleSave(chunkId)
    return true
  },
  merge: computed(() => merging.value?.passages ?? null),
  // through the room: a new draft of the user's recording the other stream's draft; without it, an ordinary edit
  applyMerge: async (chunkId, expect, text, mergeParentId) => {
    if (liveRoom.value) return mergeInRoom(chunkId, expect, text, mergeParentId)
    if ((translations.value[chunkId] ?? '') !== expect) return false
    translations.value[chunkId] = text
    scheduleSave(chunkId)
    return true
  },
})
const mergeRemaining = computed(() => proposals.value.filter((p) => p.source === 'merge'))
async function acceptAllMerges() {
  for (const p of mergeRemaining.value.slice()) await acceptAllHunks(p.id)
}
const { width: viewportW } = useDisplay()
/** Below 1280px the rail keeps icons only; cards open in a popover. */
const narrowRail = computed(() => viewportW.value < 1280)
const proposalMenuOpen = ref<Record<string, boolean>>({})
// ── Comment threads (in the live room) ────────────────────────────────────────

const {
  commentThreads, commentThreadsByChunk, commentDraft, startCommentDraft, cancelCommentDraft, submitCommentDraft, replyToComment, resolveComment, askAgentAboutComment,
} = useCommentThreads(editorRoom, document, userId)
const activeCommentId = ref<string | null>(null)
const commentMenuOpen = ref<Record<string, boolean>>({})
const askingAgent = ref(new Set<string>())
const commentError = ref<Record<string, string | null>>({})
const canComment = computed(() => !!editorRoom.value && editorEditable.value && !practicing.value)
const editorComments = computed(() => [
  ...commentThreads.value.flatMap((t) => (t.range ? [{ id: t.id, ...t.range, active: activeCommentId.value === t.id }] : [])),
  ...(commentDraft.value?.range ? [{ id: 'new', ...commentDraft.value.range, active: true }] : []),
])

function startComment(chunkId: number, from: number, to: number) {
  startCommentDraft(chunkId, from, to)
  if (narrowRail.value) commentMenuOpen.value = { ...commentMenuOpen.value, new: true }
}
function submitComment(text: string) {
  const id = submitCommentDraft(text)
  commentMenuOpen.value = { ...commentMenuOpen.value, new: false }
  if (id) activeCommentId.value = id
}
function openComment(id: string) {
  activeCommentId.value = id
  if (narrowRail.value) commentMenuOpen.value = { ...commentMenuOpen.value, [id]: true }
}
async function askAgent(id: string) {
  askingAgent.value = new Set(askingAgent.value).add(id)
  commentError.value = { ...commentError.value, [id]: null }
  try {
    const err = await askAgentAboutComment(id)
    commentError.value = { ...commentError.value, [id]: err }
  } finally {
    const s = new Set(askingAgent.value)
    s.delete(id)
    askingAgent.value = s
  }
}

/** A proposal opened from its markup or card: its card expands (a popover on narrow screens), its markup is highlighted. */
function openProposal(id: string) {
  activeProposalId.value = id
  if (narrowRail.value) proposalMenuOpen.value = { ...proposalMenuOpen.value, [id]: true }
}
const roomStatusIcon = computed(() => ({
  off: 'mdi-cloud-off-outline', connecting: 'mdi-cloud-sync-outline', live: 'mdi-cloud-check-outline',
  reconnecting: 'mdi-cloud-sync-outline', failed: 'mdi-cloud-alert-outline',
}[roomStatus.value]))
const roomStatusLabel = computed(() => ({
  off: '', connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…', failed: 'Not live',
}[roomStatus.value]))
const roomStatusTitle = computed(() => ({
  off: '',
  connecting: 'Joining the live document…',
  live: roomReadOnly.value
    ? 'Live: you see edits as they happen (read-only)'
    : 'Live: your other tabs see edits as you type; passages are saved as drafts as you go',
  reconnecting: 'Connection lost: your edits are kept and sent when it is back',
  failed: 'The live document could not be reached: edits are saved directly, without live sharing',
}[roomStatus.value]))

function onEditorFocus(chunkId: number | null) {
  focusedChunkId.value = chunkId
  if (chunkId == null) flushAllSaves()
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
  alignmentComputing,
  isAligned,
  alignerStatus,
  alignerProgress,
  alignerDevice,
  alignerError,
  onAlignmentMouseMove,
  onAlignmentMouseLeave,
  setDraftSurface,
  paintAlignmentSelection,
  repaintAlignment,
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
} = useAlignmentView(document, translations, translationMode, () => currentStream.value == null)
watch(editorRef, (ed) => setDraftSurface(ed?.surface ?? null))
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
    const stream = requestedStreamId()
    const response = await fetch(`/api/library/document/${id}${stream != null ? `?stream=${stream}` : ''}`)
    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to fetch document')
    }
    const next = await response.json() as Document
    // another stream (or document): its texts replace the ones on screen (saves were settled before the switch)
    if (document.value && (document.value.id !== next.id || (document.value.translationStream?.id ?? null) !== (next.translationStream?.id ?? null))) {
      resetTranslations()
    }
    document.value = next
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
  const grid = window.document.querySelector<HTMLElement>('.tx-columns')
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
  void loadStreams()
  fetchSimilarDocs()
  fetchEnrichments()
})

// pending edits are saved before useTranslation's own unmount clears their timers
onBeforeUnmount(() => flushAllSaves())

onUnmounted(() => {
  window.removeEventListener('resize', computeOverview)
  window.document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', onPageHide)
  flushSeen(true)
  gridResizeObserver?.disconnect()
  rowObserver?.disconnect()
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
          <StreamSwitcher
            :streams="streams"
            :current="currentStream"
            :can-create="canEdit"
            @select="selectStream"
            @create="createStream"
            @compare="startCompare_"
          />
          <span class="room-status mr-2" role="status" :title="roomStatusTitle">
            <v-icon size="16" :icon="roomStatusIcon" :color="roomStatus === 'failed' ? 'warning' : undefined" />
            <span v-if="roomStatus !== 'live'" class="room-status-label">{{ roomStatusLabel }}</span>
          </span>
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
          <v-menu v-if="alignmentOn && !currentStream" v-model="judgeMenuOpen" :close-on-content-click="false" location="bottom end">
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

      <v-alert
        v-if="documentMode === 'translation' && practicing"
        type="info"
        variant="tonal"
        density="compact"
        icon="mdi-account-edit-outline"
        class="mb-4"
      >
        Practicing in “{{ currentStream!.name }}”: AI drafts and the agent's translation suggestions are hidden here. Main is unchanged.
      </v-alert>

      <v-alert
        v-if="documentMode === 'translation' && (merging || mergeError)"
        :type="mergeError ? 'error' : 'info'"
        variant="tonal"
        density="compact"
        icon="mdi-source-merge"
        class="mb-4 merge-banner"
        role="status"
      >
        <template v-if="mergeError">{{ mergeError }}</template>
        <template v-else-if="mergeRemaining.length">
          Comparing with {{ merging!.name }}: {{ mergeRemaining.length }} passage{{ mergeRemaining.length === 1 ? '' : 's' }} differ.
          Take its changes one by one in the text, or all at once.
        </template>
        <template v-else>Nothing left to take from {{ merging!.name }}.</template>
        <template #append>
          <v-btn v-if="merging && mergeRemaining.length && editorEditable" size="small" variant="text" @click="acceptAllMerges">Take all</v-btn>
          <v-btn size="small" variant="text" @click="stopMerge(); mergeError = null">Done</v-btn>
        </template>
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
        <!-- Translation: the source passages beside one continuous editor and a rail of passage details -->
        <div v-if="documentMode === 'translation'" class="tx-columns">
          <v-card class="tx-source">
            <div v-for="chunk in document.chunks" :key="chunk.id" class="tx-row" :style="rowStyle(chunk.id)">
              <div :ref="observeRowInner" class="tx-row-inner" :data-row-inner="chunk.id">
                <div
                  class="document-content translation-chunk-text"
                  :class="{
                    'translation-chunk-text--active': focusedChunkId === chunk.id,
                    'translation-chunk-text--ai':    translatorStatus(chunk) === 'ai',
                    'translation-chunk-text--self':  translatorStatus(chunk) === 'self',
                    'translation-chunk-text--other': translatorStatus(chunk) === 'other',
                  }"
                  :data-chunk-id="chunk.id"
                  :ref="(el) => registerAlignmentSource(chunk.id, el as Element | null)"
                  v-html="renderChunk(chunk)"
                />
                <InlineSuggestions
                  v-if="!practicing"
                  :chunk-id="chunk.id"
                  :current-draft="translations[chunk.id] ?? chunk.translation"
                  :show-translations="false"
                />
              </div>
            </div>
          </v-card>
          <div class="tx-target translation-chunk-input">
            <TranslationEditor
              ref="editorRef"
              :chunk-ids="chunkIds"
              :texts="translations"
              :editable="editorEditable"
              :room="editorRoom"
              :proposals="editorProposals"
              @accept-hunk="acceptHunk"
              @reject-hunk="rejectHunk"
              @open-proposal="openProposal"
              :comments="editorComments"
              :can-comment="canComment"
              @comment="startComment"
              @open-comment="openComment"
              :passage-classes="passageClasses"
              :source-height="sideHeight"
              :label="`Translation of ${documentTitle}`"
              @edit="onEditorEdit"
              @focus-passage="onEditorFocus"
              @selection-change="paintAlignmentSelection"
              @synced="repaintAlignment"
              @rows="rowHeights = $event"
            />
          </div>
          <div class="tx-rail" aria-label="Passage details">
            <div v-for="(chunk, chunkIndex) in document.chunks" :key="chunk.id" class="tx-row" :style="rowStyle(chunk.id)">
              <div :ref="observeRowInner" class="tx-rail-inner" :data-rail-inner="chunk.id">
                <v-menu v-if="chunk.availableTranslationDrafts.length > 0" v-model="draftMenuOpen[chunk.id]" location="bottom end">
                  <template #activator="{ props }">
                    <button
                      v-bind="props"
                      type="button"
                      class="draft-picker-trigger"
                      :title="`History of passage ${chunkIndex + 1}: ${chunk.availableTranslationDrafts.length} draft${chunk.availableTranslationDrafts.length === 1 ? '' : 's'}`"
                      :aria-label="`History of passage ${chunkIndex + 1}`"
                    >
                      <v-icon size="14" icon="mdi-history" />
                      {{ chunk.availableTranslationDrafts.length }}<span class="tx-rail-label"> draft{{ chunk.availableTranslationDrafts.length === 1 ? '' : 's' }}</span>
                    </button>
                  </template>
                  <v-list density="compact" nav max-width="460">
                    <v-list-subheader>Passage {{ chunkIndex + 1 }} · open a draft to compare or restore it</v-list-subheader>
                    <v-list-item
                      v-for="i in chunk.availableTranslationDrafts.length"
                      :key="i"
                      class="draft-history-item"
                      @click="startCompare(chunk, i)"
                    >
                      <v-list-item-title>
                        Draft {{ i }}<span v-if="i === chunk.availableTranslationDrafts.length" class="text-medium-emphasis"> (latest)</span>
                        <template v-if="chunk.translationDrafts?.[i - 1]">
                          <span class="text-medium-emphasis"> · {{ translatorLabel(chunk.translationDrafts[i - 1]!.translator, userId) }}<template v-if="chunk.translationDrafts[i - 1]!.dateLastModified"> · {{ formatDate(chunk.translationDrafts[i - 1]!.dateLastModified) }}</template></span>
                          <v-chip
                            v-if="draftNote(chunk, i - 1)"
                            size="x-small"
                            variant="tonal"
                            class="ml-1"
                          >{{ draftNote(chunk, i - 1) }}</v-chip>
                        </template>
                      </v-list-item-title>
                      <v-list-item-subtitle v-if="chunk.translationDrafts?.[i - 1]?.preview" class="draft-history-preview">{{ chunk.translationDrafts[i - 1]!.preview }}</v-list-item-subtitle>
                    </v-list-item>
                  </v-list>
                </v-menu>
                <span v-if="shownDraftMeta(chunk).translator" class="tx-rail-author tx-rail-label" :title="shownDraftMeta(chunk).translator ?? ''">
                  {{ translatorLabel(shownDraftMeta(chunk).translator, userId) }}<template v-if="shownDraftMeta(chunk).dateLastModified"> · {{ formatDate(shownDraftMeta(chunk).dateLastModified) }}</template>
                </span>
                <span v-if="retranslating.has(chunk.id)" class="translation-save-status" title="Retranslating with your preferred term">
                  <v-progress-circular indeterminate size="12" width="2" /><span class="tx-rail-label"> Retranslating…</span>
                </span>
                <span v-else-if="retranslated[chunk.id]" class="translation-save-status">
                  <span class="tx-rail-label">Retranslated with your preferred term · </span>
                  <button type="button" class="inline-link" :title="`Compare with draft ${retranslated[chunk.id]}`" @click="startCompare(chunk, retranslated[chunk.id]!)">compare</button>
                </span>
                <span v-if="!canEdit && focusedChunkId === chunk.id" class="translation-save-status text-medium-emphasis">Sign in to edit</span>
                <span v-if="saveStatus[chunk.id] === 'saving'" class="translation-save-status" title="Saving…">
                  <v-icon size="14" icon="mdi-cloud-upload-outline" /><span class="tx-rail-label"> Saving…</span>
                </span>
                <span v-else-if="saveStatus[chunk.id] === 'saved'" class="translation-save-status text-success" title="Saved">
                  <v-icon size="14" icon="mdi-cloud-check-outline" /><span class="tx-rail-label"> Saved</span>
                </span>
                <span v-else-if="saveStatus[chunk.id] === 'error'" class="translation-save-status text-error" role="alert">
                  <v-icon size="14" icon="mdi-cloud-alert-outline" /> Not saved
                  <v-btn size="x-small" variant="text" color="error" @click="scheduleSave(chunk.id); flushSave(chunk.id)">Retry</v-btn>
                </span>
                <v-menu v-if="alignmentOn && chunkAlignmentIssues(chunk.id).length" open-on-hover open-on-click location="left">
                  <template #activator="{ props }">
                    <v-chip v-bind="props" size="x-small" color="error" variant="tonal" prepend-icon="mdi-alert-outline" class="alignment-issue-chip" link>
                      {{ chunkAlignmentIssues(chunk.id).length }}<span class="tx-rail-label">&nbsp;issue{{ chunkAlignmentIssues(chunk.id).length === 1 ? '' : 's' }}</span>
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
                <template v-for="p in proposalsByChunk.get(chunk.id) ?? []" :key="p.id">
                  <v-menu v-if="narrowRail" v-model="proposalMenuOpen[p.id]" location="left" :close-on-content-click="false">
                    <template #activator="{ props: menu }">
                      <v-btn
                        v-bind="menu"
                        size="x-small"
                        variant="tonal"
                        color="success"
                        class="tx-rail-proposal-btn"
                        :title="`${p.label}: ${p.replacesMost ? 'replace the passage' : `${p.hunks.length} change${p.hunks.length === 1 ? '' : 's'}`}`"
                        :aria-label="`${p.label}: suggestion for passage ${chunkIndex + 1}`"
                      ><v-icon size="14" :icon="p.source === 'merge' ? 'mdi-source-merge' : 'mdi-robot-outline'" />{{ p.replacesMost ? '' : p.hunks.length }}</v-btn>
                    </template>
                    <div class="tx-proposal-popover">
                      <ProposalCard
                        :proposal="p"
                        :compact="false"
                        :busy="proposalBusy.has(p.id)"
                        :replying="proposalReplying.has(p.id)"
                        :error="proposalReplyError[p.id] ?? null"
                        :can-edit="editorEditable"
                        @accept-all="acceptAllHunks(p.id)"
                        @reject-all="rejectAllHunks(p.id)"
                        @reply="(text, done) => replyToProposal(p.id, text).then(done)"
                        @hover="(on) => { activeProposalId = on ? p.id : (activeProposalId === p.id ? null : activeProposalId) }"
                      />
                    </div>
                  </v-menu>
                  <ProposalCard
                    v-else
                    :proposal="p"
                    :compact="focusedChunkId !== chunk.id && activeProposalId !== p.id"
                    :busy="proposalBusy.has(p.id)"
                    :replying="proposalReplying.has(p.id)"
                    :error="proposalReplyError[p.id] ?? null"
                    :can-edit="editorEditable"
                    @accept-all="acceptAllHunks(p.id)"
                    @reject-all="rejectAllHunks(p.id)"
                    @reply="(text, done) => replyToProposal(p.id, text).then(done)"
                    @open="openProposal(p.id)"
                    @hover="(on) => { activeProposalId = on ? p.id : (activeProposalId === p.id ? null : activeProposalId) }"
                  />
                </template>
                <!-- a comment being written on this passage -->
                <template v-if="commentDraft?.chunkId === chunk.id">
                  <v-menu v-if="narrowRail" v-model="commentMenuOpen.new" location="left" :close-on-content-click="false" @update:model-value="(v) => { if (!v) cancelCommentDraft() }">
                    <template #activator="{ props: menu }">
                      <v-btn v-bind="menu" size="x-small" variant="tonal" color="warning" class="tx-rail-proposal-btn" title="New comment" aria-label="New comment"><v-icon size="14" icon="mdi-comment-plus-outline" /></v-btn>
                    </template>
                    <div class="tx-proposal-popover">
                      <CommentThreadCard is-new :quote="commentDraft.quote" :compact="false" :can-edit="true" :me="userId" @submit="submitComment" @cancel="cancelCommentDraft" />
                    </div>
                  </v-menu>
                  <CommentThreadCard v-else is-new :quote="commentDraft.quote" :compact="false" :can-edit="true" :me="userId" @submit="submitComment" @cancel="cancelCommentDraft" />
                </template>
                <template v-for="t in commentThreadsByChunk.get(chunk.id) ?? []" :key="t.id">
                  <v-menu v-if="narrowRail" v-model="commentMenuOpen[t.id]" location="left" :close-on-content-click="false">
                    <template #activator="{ props: menu }">
                      <v-btn
                        v-bind="menu"
                        size="x-small"
                        variant="tonal"
                        color="warning"
                        class="tx-rail-proposal-btn"
                        :title="`Comment on “${t.quote.slice(0, 40)}”`"
                        :aria-label="`Comment on “${t.quote.slice(0, 40)}”`"
                      ><v-icon size="14" icon="mdi-comment-text-outline" />{{ t.messages.length }}</v-btn>
                    </template>
                    <div class="tx-proposal-popover">
                      <CommentThreadCard
                        :thread="t" :compact="false" :can-edit="canComment" :me="userId"
                        :can-ask="!currentStream" :asking="askingAgent.has(t.id)" :error="commentError[t.id] ?? null"
                        @reply="(text) => replyToComment(t.id, text)" @ask="askAgent(t.id)" @resolve="resolveComment(t.id)"
                        @hover="(on) => { activeCommentId = on ? t.id : (activeCommentId === t.id ? null : activeCommentId) }"
                      />
                    </div>
                  </v-menu>
                  <CommentThreadCard
                    v-else
                    :thread="t"
                    :compact="focusedChunkId !== chunk.id && activeCommentId !== t.id"
                    :can-edit="canComment"
                    :me="userId"
                    :can-ask="!currentStream"
                    :asking="askingAgent.has(t.id)"
                    :error="commentError[t.id] ?? null"
                    @reply="(text) => replyToComment(t.id, text)"
                    @ask="askAgent(t.id)"
                    @resolve="resolveComment(t.id)"
                    @open="openComment(t.id)"
                    @hover="(on) => { activeCommentId = on ? t.id : (activeCommentId === t.id ? null : activeCommentId) }"
                  />
                </template>
              </div>
            </div>
          </div>
        </div>

        <!-- Reading / reader: the source passages (with reader annotations) -->
        <template v-else>
        <v-card class="translation-text-card" />
        <div class="translation-grid">
          <template v-for="chunk in document.chunks" :key="chunk.id">
            <div
              class="document-content translation-chunk-text"
              :class="{ 'translation-chunk-text--active': focusedChunkId === chunk.id }"
              :data-chunk-id="chunk.id"
              :ref="(el) => registerAlignmentSource(chunk.id, el as Element | null)"
              v-html="renderChunk(chunk)"
            />
            <div v-if="documentMode === 'reader'" class="reader-chunk-annotation">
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
              :show-translations="false"
              class="inline-suggestions-row"
            />
          </template>
        </div>
        </template>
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

  <v-dialog :model-value="comparison != null" max-width="760" @update:model-value="(v) => { if (!v) closeCompare() }">
    <v-card v-if="comparison && comparedChunk">
      <v-card-title class="text-h6">
        Passage {{ document!.chunks.indexOf(comparedChunk) + 1 }}: draft {{ comparison.draftIndex }} → current text
      </v-card-title>
      <v-card-subtitle v-if="comparedMeta">
        Draft {{ comparison.draftIndex }} by {{ translatorLabel(comparedMeta.translator, userId) }}<template v-if="comparedMeta.dateLastModified">, {{ formatDate(comparedMeta.dateLastModified) }}</template>
      </v-card-subtitle>
      <v-card-text>
        <div class="compare-legend text-medium-emphasis">
          <span class="diff-removed">only in draft {{ comparison.draftIndex }}</span>
          <span class="diff-added">only in the current text</span>
        </div>
        <div class="compare-diff" role="document"><template v-for="(part, k) in comparison.parts" :key="k"><del v-if="part.removed" class="diff-removed">{{ part.value }}</del><ins v-else-if="part.added" class="diff-added">{{ part.value }}</ins><span v-else>{{ part.value }}</span></template></div>
        <div v-if="!comparison.parts.some((p) => p.added || p.removed)" class="text-medium-emphasis mt-2">Same as the current text.</div>
        <div v-if="restoreError" class="text-error mt-2" role="alert">{{ restoreError }}</div>
      </v-card-text>
      <v-card-actions>
        <v-btn
          v-if="canEdit && comparison.draftIndex < comparedChunk.availableTranslationDrafts.length && comparison.parts.some((p) => p.added || p.removed)"
          variant="tonal"
          prepend-icon="mdi-history"
          @click="restoreComparedDraft"
        >Restore draft {{ comparison.draftIndex }}</v-btn>
        <v-spacer />
        <v-btn variant="text" @click="closeCompare">Close</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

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

/* Translation mode: source | editor | passage rail, rows aligned by the editor (rowHeights) */
.tx-columns {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 240px;
  column-gap: 16px;
  align-items: start;
}

.tx-source,
.tx-target,
.tx-rail {
  padding: 16px 0;
}

.tx-row {
  box-sizing: border-box;
}

/* flow-root: the last paragraph's margin counts in the measured height */
.tx-row-inner,
.tx-rail-inner {
  display: flow-root;
}

.tx-rail-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  padding-top: 4px;
  font-size: 0.8rem;
  color: rgba(var(--v-theme-on-surface), 0.6);
}

.tx-rail-author {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.tx-rail .translation-save-status {
  font-size: 0.8rem;
}

/* Narrower screens: the rail keeps its icons and counts, labels go to tooltips */
@media (max-width: 1279px) {
  .tx-columns {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 52px;
    column-gap: 8px;
  }
  .tx-rail-label {
    display: none;
  }
  .tx-rail-inner {
    flex-direction: column;
    align-items: flex-start;
  }
}

.room-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.8rem;
  color: rgba(var(--v-theme-on-surface), 0.6);
}

.tx-proposal-popover {
  width: 300px;
}

.tx-rail-proposal-btn {
  min-width: 0 !important;
  padding: 0 4px !important;
}

@media (min-width: 1600px) {
  .tx-columns {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 300px;
  }
}

.compare-diff {
  font-size: 1.05rem;
  line-height: 1.8;
  white-space: pre-wrap;
}

.compare-legend {
  display: flex;
  gap: 12px;
  font-size: 0.8rem;
  margin-bottom: 8px;
}

.diff-removed {
  background: rgba(var(--v-theme-error), 0.15);
  text-decoration: line-through;
  color: rgba(var(--v-theme-on-surface), 0.7);
}

.diff-added {
  background: rgba(var(--v-theme-success), 0.2);
  text-decoration: none;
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













/* Word alignment view */
.aligner-status {
  font-size: 0.8rem;
  opacity: 0.7;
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
  background: rgba(var(--v-theme-primary), var(--align-entity-fill, 0.4));
  outline: 1px solid rgb(var(--v-theme-primary));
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
  background-color: rgba(var(--v-theme-primary), var(--align-hover-fill, 0.4));
  text-decoration: underline solid rgb(var(--v-theme-primary));
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
}
::highlight(align-selection) {
  background-color: rgba(var(--v-theme-secondary), 0.35);
  text-decoration: underline solid rgba(var(--v-theme-secondary), 0.9);
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
}
::highlight(align-focus) {
  background-color: rgba(var(--v-theme-primary), var(--align-focus-fill, 0.25));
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
  background-color: rgba(var(--v-theme-primary), var(--align-entity-fill, 0.4));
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
