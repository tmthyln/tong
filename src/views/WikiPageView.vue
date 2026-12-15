<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { diffWords } from 'diff'
import { useUser } from '@/composables/useUser'
import { displayName, TYPE_COLORS, useWiki, type LinkTarget, type PageResponse } from '@/composables/useWiki'
import WikiInline from '@/components/wiki/WikiInline.vue'
import WikiInfobox from '@/components/wiki/WikiInfobox.vue'
import EvidencePanel, { type EvidenceTarget } from '@/components/wiki/EvidencePanel.vue'
import ReviewItem from '@/components/wiki/ReviewItem.vue'
import TalkPanel from '@/components/wiki/TalkPanel.vue'
import { plainText } from '../../shared/wiki/inline'
import type { InfoboxValue, StoredSentence, TalkKind, TalkThread, WikiRevision } from '../../shared/wiki/types'

const route = useRoute()
const router = useRouter()
const api = useWiki()
const { userType } = useUser()
const canEdit = computed(() => userType.value !== 'public')

const pageId = computed(() => Number(route.params.pageId))
const scopeId = computed(() => Number(route.params.scopeId))
const revisionParam = computed(() => (route.query.revision ? Number(route.query.revision) : null))

const data = ref<PageResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

async function load(quiet = false) {
  if (!quiet) loading.value = true
  error.value = null
  try {
    data.value = await api.page(pageId.value, revisionParam.value)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

const page = computed(() => data.value?.page ?? null)
const revision = computed(() => data.value?.revision ?? null)
const sections = computed(() => revision.value?.sections ?? [])
const isCurrent = computed(() => !revision.value || revision.value.id === page.value?.currentRevisionId)
const busy = computed(() => page.value?.status === 'pending' || page.value?.status === 'generating')

let timer: ReturnType<typeof setInterval> | null = null
watch(busy, (b) => {
  if (b && !timer) timer = setInterval(() => load(true), 4000)
  if (!b && timer) {
    clearInterval(timer)
    timer = null
  }
})
onBeforeUnmount(() => timer && clearInterval(timer))

// ── citations: numbered by first use, Wikipedia style ──
const citeNumbers = computed(() => {
  const out: Record<string, number> = {}
  let n = 0
  let u = 0
  for (const s of sections.value)
    for (const t of s.sentences)
      for (const c of t.citations) {
        if (out[c] !== undefined) continue
        out[c] = c.startsWith('U') ? ++u : ++n
      }
  return out
})
const references = computed(() => {
  const passages = new Map((revision.value?.context?.passages ?? []).map((p) => [p.id, p]))
  const uses = new Map<string, Array<{ section: number; sentence: number }>>()
  sections.value.forEach((s, si) =>
    s.sentences.forEach((t, ti) => t.citations.forEach((c) => uses.set(c, [...(uses.get(c) ?? []), { section: si, sentence: ti }]))),
  )
  return Object.entries(citeNumbers.value)
    .filter(([id]) => id.startsWith('E') && passages.has(id))
    .sort((a, b) => a[1] - b[1])
    .map(([id, n]) => ({ id, n, passage: passages.get(id)!, uses: uses.get(id) ?? [] }))
})

/** Passages the writer was given but did not cite (kept for transparency and omission checks). */
const consulted = computed(() => (revision.value?.context?.passages ?? []).filter((p) => citeNumbers.value[p.id] === undefined))
const showConsulted = ref(false)

// ── links ──
const labelToEntity = computed(() => {
  const m = new Map<string, number>()
  for (const e of revision.value?.context?.entities ?? []) if (!m.has(e.label)) m.set(e.label, e.id)
  for (const e of revision.value?.context?.entities ?? []) for (const a of e.aliases) if (!m.has(a)) m.set(a, e.id)
  for (const [id, t] of Object.entries(data.value?.links ?? {})) if (!m.has(t.label)) m.set(t.label, Number(id))
  return m
})
function resolveLink(label: string): (LinkTarget & { entityId: number }) | null {
  const id = labelToEntity.value.get(label)
  if (id === undefined) return null
  const t = data.value?.links[id]
  return t ? { ...t, entityId: id } : null
}
const creatingPage = ref<string | null>(null)
async function followLink(t: LinkTarget & { entityId: number }) {
  if (t.pageId) return router.push({ name: 'wiki-page', params: { scopeId: scopeId.value, pageId: t.pageId } })
  if (!canEdit.value) return
  if (!window.confirm(`No page for ${displayName(t.label, t.preferredTranslation)} yet. Generate one?`)) return
  creatingPage.value = t.label
  try {
    const { pageIds } = await api.createPages(scopeId.value, [t.entityId])
    if (pageIds[0]) router.push({ name: 'wiki-page', params: { scopeId: scopeId.value, pageId: pageIds[0] } })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    creatingPage.value = null
  }
}

// ── layout: sections → paragraphs (consecutive list items become one list) ──
interface Para {
  list: boolean
  items: Array<Array<{ idx: number; s: StoredSentence }>>
}
function paragraphs(sentences: StoredSentence[]): Para[] {
  const byP = new Map<number, Array<{ idx: number; s: StoredSentence }>>()
  sentences.forEach((s, idx) => byP.set(s.p, [...(byP.get(s.p) ?? []), { idx, s }]))
  const out: Para[] = []
  for (const [, items] of [...byP].sort((a, b) => a[0] - b[0])) {
    const list = !!items[0]?.s.list
    const last = out[out.length - 1]
    if (list && last?.list) last.items.push(items)
    else out.push({ list, items: [items] })
  }
  return out
}

// ── evidence panel ──
const target = ref<EvidenceTarget | null>(null)
const showMarks = ref(true)
const hoveredCite = ref<string | null>(null)
const focused = ref<string | null>(null)
const activeCitation = computed(() => (target.value?.kind === 'citation' ? target.value.id : null))
function openCitation(id: string) {
  target.value = { kind: 'citation', id }
}
function openSentence(section: number, sentence: number) {
  if (window.getSelection()?.toString()) return // selecting text to discuss, not inspecting
  target.value = { kind: 'sentence', section, sentence }
  focused.value = `${section}:${sentence}`
}
function openInfobox(label: string, value: InfoboxValue) {
  target.value = { kind: 'infobox', label, value }
}
async function focusSentence(section: number, sentence: number) {
  focused.value = `${section}:${sentence}`
  await nextTick()
  document.querySelector(`[data-sentence="${section}:${sentence}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}
function sentenceClass(si: number, idx: number, s: StoredSentence) {
  return {
    sentence: true,
    [`v-${s.verdict}`]: showMarks.value && !!s.verdict && s.verdict !== 'supported',
    hovered: hoveredCite.value !== null && s.citations.includes(hoveredCite.value),
    focused: focused.value === `${si}:${idx}`,
    'tc-added': !!tracked.value?.added.has(`${si}:${idx}`),
  }
}
const verdictCounts = computed(() => {
  const c = { supported: 0, partial: 0, unsupported: 0, uncited: 0 }
  for (const s of sections.value) for (const t of s.sentences) if (t.verdict) c[t.verdict]++
  return c
})

// ── talk ──
const talk = computed(() => data.value?.talk ?? [])
const openTalk = computed(() => talk.value.filter((t) => t.status === 'open' || t.status === 'accepted' || t.status === 'outdated'))
const noteThreads = computed(() => talk.value.filter((t) => t.status === 'open' && t.kind !== 'proposal'))
const talkOpen = computed({
  get: () => route.query.talk !== undefined,
  set: (on: boolean) => {
    const { talk: _t, ...rest } = route.query
    router.replace({ query: on ? { ...rest, talk: talkFocus.value ? String(talkFocus.value) : '' } : rest })
  },
})
const talkFocus = ref<number | null>(route.query.talk ? Number(route.query.talk) || null : null)
function openTalkPanel(threadId: number | null = null) {
  talkFocus.value = threadId
  target.value = null
  talkOpen.value = true
}
const openBySection = computed(() => {
  const m = new Map<number, number>()
  for (const t of openTalk.value) if (t.sectionOrdinal !== null) m.set(t.sectionOrdinal, (m.get(t.sectionOrdinal) ?? 0) + 1)
  return m
})
function onTalkUpdate(next: TalkThread[]) {
  if (data.value) data.value = { ...data.value, talk: next }
}
async function onIncorporated() {
  if (!isCurrent.value) await router.replace({ query: { talk: '' } })
  await load(true)
  showChanges.value = true
}
/** Scroll to the sentence a thread quotes. */
function focusQuote(section: number | null, quote: string) {
  const want = quote.replace(/\s+/g, '')
  for (const [si, sec] of sections.value.entries()) {
    if (section !== null && sec.ordinal !== section) continue
    const ti = sec.sentences.findIndex((t) => {
      const p = plainText(t.md).replace(/\s+/g, '')
      return p.includes(want.slice(0, 40)) || want.includes(p)
    })
    if (ti >= 0) return focusSentence(si, ti)
  }
}

const selection = ref<{ quote: string; section: number | null; x: number; y: number } | null>(null)
function onMouseUp() {
  const sel = window.getSelection()
  // Drop rendered citation markers ([3], [note 1]) from the quoted text.
  const quote = (sel?.toString() ?? '').replace(/\s*\[(?:note )?\d+\]/g, '').trim()
  if (!sel || !quote || sel.rangeCount === 0 || !canEdit.value) {
    selection.value = null
    return
  }
  const range = sel.getRangeAt(0)
  const host = (range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement)?.closest('[data-section]')
  const rect = range.getBoundingClientRect()
  selection.value = { quote: quote.slice(0, 500), section: host ? Number(host.getAttribute('data-section')) : null, x: rect.right, y: rect.top }
}
const threadDialog = ref(false)
const threadDraft = ref<{ kind: TalkKind; body: string; quote: string | null; section: number | null; askEditor: boolean }>({ kind: 'critique', body: '', quote: null, section: null, askEditor: true })
function startThread(section: number | null = null, quote: string | null = null) {
  threadDraft.value = { kind: 'critique', body: '', quote, section, askEditor: true }
  threadDialog.value = true
  selection.value = null
}
const savingThread = ref(false)
const talkPanel = ref<InstanceType<typeof TalkPanel> | null>(null)
async function saveThread() {
  if (!threadDraft.value.body.trim()) return
  savingThread.value = true
  try {
    const thread = await api.startThread(pageId.value, {
      revisionId: revision.value?.id,
      sectionOrdinal: threadDraft.value.section,
      quote: threadDraft.value.quote,
      kind: threadDraft.value.kind,
      body: threadDraft.value.body,
    })
    threadDialog.value = false
    await load(true)
    openTalkPanel(thread.id)
    if (threadDraft.value.askEditor) {
      await nextTick()
      await talkPanel.value?.askEditorById(thread.id)
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    savingThread.value = false
  }
}
const sectionName = (ordinal: number | null) => (ordinal === null ? null : ordinal === 0 ? 'Lead' : (sections.value.find((s) => s.ordinal === ordinal)?.heading ?? `Section ${ordinal}`))

// ── regeneration ──
const regenDialog = ref(false)
const regenMode = ref<'full' | 'feedback'>('full')
const regenInstructions = ref('')
const regenerating = ref(false)
function startRegen(mode: 'full' | 'feedback') {
  regenMode.value = mode
  regenInstructions.value = ''
  regenDialog.value = true
}
async function regenerate(mode: 'full' | 'feedback' | 'stale-sections', sectionsToRewrite?: number[]) {
  regenerating.value = true
  try {
    await api.generate(pageId.value, { mode, instructions: regenInstructions.value.trim() || undefined, sections: sectionsToRewrite })
    regenDialog.value = false
    if (!isCurrent.value) await router.replace({ query: {} })
    await load(true)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    regenerating.value = false
  }
}

// ── staleness ──
const staleByOrdinal = computed(() => new Map((data.value?.staleness?.sections ?? []).map((s) => [s.ordinal, s])))
function describeKey(k: string): string {
  if (k.startsWith('rel:')) {
    const [a, e, b] = k.slice(4).split('|')
    return `${a} —${e}→ ${b}`
  }
  if (k.startsWith('chunk:')) return `source passage #${k.slice(6)}`
  if (k.startsWith('subject:')) return `the subject’s names`
  if (k.startsWith('ent:')) return k.split(':').slice(2).join(':')
  return k
}

// ── change reviews ──
const openReviews = computed(() => (data.value?.reviews ?? []).filter((r) => ['pending', 'queued', 'applying', 'failed'].includes(r.status)))
const reviewById = computed(() => new Map((data.value?.reviews ?? []).map((r) => [r.id, r])))
const applyingReview = ref<number | null>(null)
async function applyReview(id: number) {
  applyingReview.value = id
  try {
    await api.applyReview(id)
    await load(true)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    applyingReview.value = null
  }
}
async function dismissReview(id: number) {
  await api.dismissReview(id)
  await load(true)
}
const MODE_LABEL: Record<string, string> = {
  full: 'generated',
  feedback: 'addressed talk threads',
  'stale-sections': 'rewrote stale sections',
  update: 'integrated graph changes',
  talk: 'incorporated talk proposals',
}
function revisionReason(r: { mode: string; reviewId: number | null; threadIds: number[]; steering: Record<string, string | null> }): string {
  const parts = [r.reviewId && r.mode === 'full' ? 'rewritten after a graph change' : MODE_LABEL[r.mode] ?? r.mode]
  const review = r.reviewId ? reviewById.value.get(r.reviewId) : null
  if (review?.rationale) parts.push(review.rationale)
  if (r.threadIds.length) {
    const topics = r.threadIds.map((id) => talk.value.find((t) => t.id === id)?.topic).filter(Boolean)
    parts.push(topics.length ? `talk: ${topics.map((x) => `“${x}”`).join(', ')}` : `${r.threadIds.length} talk thread${r.threadIds.length === 1 ? '' : 's'}`)
  }
  if (r.steering.once) parts.push(`“${r.steering.once}”`)
  return parts.join(' · ')
}

// ── tracked changes: this revision against the one before it ──
const showChanges = ref(false)
const previousRevision = ref<WikiRevision | null>(null)
const currentSummary = computed(() => (data.value?.revisions ?? []).find((r) => r.id === revision.value?.id) ?? null)
const previousSummary = computed(() => {
  const list = data.value?.revisions ?? []
  const i = list.findIndex((r) => r.id === revision.value?.id)
  return i >= 0 ? (list[i + 1] ?? null) : null
})
watch([showChanges, () => revision.value?.id], async ([on]) => {
  previousRevision.value = null
  if (!on || !previousSummary.value) return
  previousRevision.value = (await api.page(pageId.value, previousSummary.value.id)).revision
})
const norm = (md: string) => plainText(md).replace(/\s+/g, '')
const tracked = computed(() => {
  const prev = previousRevision.value
  if (!showChanges.value || !prev) return null
  const prevByHeading = new Map(prev.sections.map((s) => [s.heading ?? '', s]))
  const added = new Set<string>()
  const removed = new Map<number, string[]>()
  const newSections = new Set<number>()
  for (const [si, sec] of sections.value.entries()) {
    const old = prevByHeading.get(sec.heading ?? '')
    if (!old) newSections.add(si)
    const oldSet = new Set((old?.sentences ?? []).map((t) => norm(t.md)))
    const curSet = new Set(sec.sentences.map((t) => norm(t.md)))
    sec.sentences.forEach((t, ti) => !oldSet.has(norm(t.md)) && added.add(`${si}:${ti}`))
    const gone = (old?.sentences ?? []).filter((t) => !curSet.has(norm(t.md))).map((t) => plainText(t.md))
    if (gone.length) removed.set(si, gone)
  }
  const currentHeadings = new Set(sections.value.map((s) => s.heading ?? ''))
  const droppedSections = prev.sections.filter((s) => !currentHeadings.has(s.heading ?? '')).map((s) => s.heading ?? '(lead)')
  return { added, removed, newSections, droppedSections, from: prev.revisionNumber }
})

// ── steering, history, delete ──
const steeringDialog = ref(false)
const steeringDraft = ref('')
function startSteering() {
  steeringDraft.value = page.value?.steering ?? ''
  steeringDialog.value = true
}
async function saveSteering() {
  await api.updatePage(pageId.value, { steering: steeringDraft.value })
  steeringDialog.value = false
  await load(true)
}
const historyDialog = ref(false)
const diffAgainst = ref<{ revisionNumber: number; parts: Array<{ value: string; added?: boolean; removed?: boolean }> } | null>(null)
async function showDiff(revId: number) {
  const [old, cur] = await Promise.all([api.page(pageId.value, revId), api.page(pageId.value)])
  if (!old.revision || !cur.revision) return
  diffAgainst.value = { revisionNumber: old.revision.revisionNumber, parts: diffWords(old.revision.contentMd, cur.revision.contentMd) }
}
async function removePage() {
  if (!window.confirm('Delete this page with all its revisions and its talk page?')) return
  await api.deletePage(pageId.value)
  router.push({ name: 'wiki-scope', params: { scopeId: scopeId.value } })
}

const title = computed(() => data.value?.entity?.label ?? page.value?.title ?? '')
const subtitle = computed(() => data.value?.entity?.preferredTranslation ?? null)

watch(
  [pageId, revisionParam],
  () => {
    target.value = null
    load()
  },
  { immediate: true },
)
</script>

<template>
  <v-container fluid class="pa-6 wiki-page">
    <v-breadcrumbs
      class="pa-0 mb-2"
      density="compact"
      :items="[
        { title: 'Wiki', to: { name: 'wiki' } },
        { title: data?.scope?.name ?? 'Scope', to: { name: 'wiki-scope', params: { scopeId } } },
        { title: title || '…', disabled: true },
      ]"
    />
    <v-alert v-if="error" type="error" variant="tonal" class="mb-3" closable @click:close="error = null">{{ error }}</v-alert>
    <v-progress-linear v-if="loading && !data" indeterminate color="primary" />

    <template v-if="page">
      <div class="d-flex align-center flex-wrap ga-3 mb-1">
        <h1 class="zh article-title">{{ title }}</h1>
        <span v-if="subtitle" class="text-h6 text-medium-emphasis">{{ subtitle }}</span>
        <v-chip :color="TYPE_COLORS[page.entityType] ?? 'grey'" size="small" label>{{ page.entityType }}</v-chip>
        <v-spacer />
        <div class="d-flex ga-1 flex-wrap">
          <v-btn
            size="small"
            :variant="talkOpen ? 'flat' : 'tonal'"
            :color="talkOpen ? 'primary' : undefined"
            prepend-icon="mdi-forum-outline"
            :disabled="!revision"
            data-testid="wiki-talk-toggle"
            @click="talkOpen ? (talkOpen = false) : openTalkPanel()"
          >
            Talk{{ openTalk.length ? ` (${openTalk.length})` : '' }}
          </v-btn>
          <v-btn size="small" variant="tonal" prepend-icon="mdi-autorenew" :disabled="!canEdit || busy" data-testid="wiki-regenerate" @click="startRegen('full')">
            Regenerate
          </v-btn>
          <v-btn size="small" variant="text" prepend-icon="mdi-tune-variant" :disabled="!canEdit" @click="startSteering">Steering</v-btn>
          <v-btn size="small" variant="text" prepend-icon="mdi-history" :disabled="!data?.revisions.length" @click="historyDialog = true">
            History ({{ data?.revisions.length ?? 0 }})
          </v-btn>
          <v-btn size="small" variant="text" icon="mdi-delete-outline" :disabled="!canEdit" title="Delete page" @click="removePage" />
        </div>
      </div>
      <div v-if="revision" class="text-caption text-medium-emphasis mb-3">
        Revision {{ revision.revisionNumber }} · {{ new Date(revision.dateCreated).toLocaleString() }} · {{ revision.model.replace(/^@cf\//, '') }} ·
        context {{ revision.strategy }} · cites {{ references.length }} of {{ revision.context?.passages.length ?? 0 }} passages
        <span v-if="page.steering"> · page steering on</span>
        <span v-if="currentSummary"> · {{ revisionReason(currentSummary) }}</span>
        <v-btn
          v-if="previousSummary"
          size="x-small"
          :variant="showChanges ? 'tonal' : 'text'"
          :color="showChanges ? 'success' : undefined"
          prepend-icon="mdi-file-compare"
          class="ml-2"
          @click="showChanges = !showChanges"
        >
          {{ showChanges ? `Changes since revision ${previousSummary.revisionNumber}` : 'Show changes' }}
        </v-btn>
      </div>
      <div v-if="openReviews.length && isCurrent" class="reviews-card mb-3">
        <div class="text-subtitle-2"><v-icon icon="mdi-source-branch" size="small" class="mr-1" />The knowledge graph changed under this page</div>
        <ReviewItem
          v-for="r in openReviews"
          :key="r.id"
          :review="r"
          :can-edit="canEdit"
          :busy="applyingReview === r.id"
          @apply="applyReview(r.id)"
          @dismiss="dismissReview(r.id)"
        />
      </div>

      <v-alert v-if="busy" type="info" variant="tonal" density="compact" class="mb-3">
        <template #prepend><v-progress-circular indeterminate size="18" width="2" /></template>
        Generating{{ revision ? ' a new revision' : '' }}: assembling evidence, writing, then checking every citation. Usually 20–60 s.
      </v-alert>
      <v-alert v-if="page.status === 'failed'" type="error" variant="tonal" density="compact" class="mb-3">Generation failed: {{ page.error }}</v-alert>
      <v-alert v-if="!isCurrent" type="warning" variant="tonal" density="compact" class="mb-3">
        You are viewing revision {{ revision?.revisionNumber }}, not the current one.
        <template #append><v-btn size="small" variant="text" @click="router.replace({ query: {} })">Show current</v-btn></template>
      </v-alert>
      <v-alert
        v-if="isCurrent && data?.staleness && (data.staleness.sections.length || data.staleness.newFacts.length)"
        type="warning"
        variant="tonal"
        density="compact"
        icon="mdi-update"
        class="mb-3"
      >
        <span v-if="data.staleness.sections.length">
          The knowledge graph changed under {{ data.staleness.sections.length }} section{{ data.staleness.sections.length === 1 ? '' : 's' }} of this page.
        </span>
        <span v-if="data.staleness.newFacts.length">
          {{ data.staleness.newFacts.length }} new fact{{ data.staleness.newFacts.length === 1 ? '' : 's' }} about {{ title }} since this revision.
        </span>
        <template #append>
          <v-btn
            v-if="data.staleness.sections.length"
            size="small"
            variant="tonal"
            :disabled="!canEdit || busy"
            :loading="regenerating"
            @click="regenerate('stale-sections', data.staleness.sections.map((s) => s.ordinal))"
          >
            Rewrite stale sections
          </v-btn>
        </template>
      </v-alert>

      <div v-if="!revision && !busy && page.status !== 'failed'" class="text-medium-emphasis pa-6">
        This page has not been generated yet.
        <v-btn class="ml-2" color="primary" size="small" :disabled="!canEdit" @click="regenerate('full')">Generate</v-btn>
      </div>

      <v-row v-if="revision" dense>
        <v-col cols="12" :md="target ? 7 : 8" class="article-col">
          <div class="article" @mouseup="onMouseUp">
            <div class="infobox-wrap" :class="{ narrow: !!target }">
              <WikiInfobox :title="title" :subtitle="subtitle" :rows="data?.infobox ?? []" :links="data?.links ?? {}" @evidence="openInfobox" @link="followLink" />
            </div>

            <section v-for="(sec, si) in sections" :key="sec.ordinal" :data-section="sec.ordinal" class="wiki-section" :class="{ stale: staleByOrdinal.has(sec.ordinal) && isCurrent }">
              <h2 v-if="sec.heading" class="section-heading">
                {{ sec.heading }}
                <v-chip v-if="tracked?.newSections.has(si)" size="x-small" color="success" variant="tonal" class="ml-1">new section</v-chip>
                <v-btn
                  v-if="canEdit"
                  icon="mdi-comment-plus-outline"
                  size="x-small"
                  variant="text"
                  class="section-action"
                  title="Discuss this section"
                  @click="startThread(sec.ordinal)"
                />
                <v-chip
                  v-if="openBySection.get(sec.ordinal)"
                  size="x-small"
                  variant="tonal"
                  color="primary"
                  prepend-icon="mdi-forum-outline"
                  class="ml-1"
                  :title="`${openBySection.get(sec.ordinal)} open talk thread(s) about this section`"
                  @click="openTalkPanel()"
                  >{{ openBySection.get(sec.ordinal) }}</v-chip
                >
              </h2>
              <div v-if="staleByOrdinal.has(sec.ordinal) && isCurrent" class="stale-note">
                <v-icon icon="mdi-update" size="x-small" class="mr-1" />
                Facts behind this section changed:
                <span v-for="k in staleByOrdinal.get(sec.ordinal)!.removed.slice(0, 3)" :key="k" class="stale-key removed">{{ describeKey(k) }} (gone)</span>
                <span v-for="k in staleByOrdinal.get(sec.ordinal)!.changed.slice(0, 3)" :key="k" class="stale-key">{{ describeKey(k) }} (changed)</span>
                <a v-if="canEdit && !busy" href="#" class="ml-1" @click.prevent="regenerate('stale-sections', [sec.ordinal])">rewrite</a>
              </div>
              <div v-if="tracked?.removed.get(si)" class="tc-removed">
                <div v-for="(t, ti) in tracked.removed.get(si)" :key="ti">{{ t }}</div>
              </div>
              <template v-for="(para, pi) in paragraphs(sec.sentences)" :key="pi">
                <ul v-if="para.list">
                  <li v-for="(item, ii) in para.items" :key="ii">
                    <span
                      v-for="{ idx, s } in item"
                      :key="idx"
                      :data-sentence="`${si}:${idx}`"
                      :class="sentenceClass(si, idx, s)"
                      @click="openSentence(si, idx)"
                      ><WikiInline
                        :md="s.md"
                        :cite-numbers="citeNumbers"
                        :resolve-link="resolveLink"
                        :active-citation="activeCitation"
                        @cite="openCitation"
                        @link="followLink"
                      />{{ ' ' }}</span
                    >
                  </li>
                </ul>
                <p v-else>
                  <template v-for="item in para.items">
                    <span
                      v-for="{ idx, s } in item"
                      :key="idx"
                      :data-sentence="`${si}:${idx}`"
                      :class="sentenceClass(si, idx, s)"
                      @click="openSentence(si, idx)"
                      ><WikiInline
                        :md="s.md"
                        :cite-numbers="citeNumbers"
                        :resolve-link="resolveLink"
                        :active-citation="activeCitation"
                        @cite="openCitation"
                        @link="followLink"
                      />{{ ' ' }}</span
                    >
                  </template>
                </p>
              </template>
            </section>

            <div v-if="tracked?.droppedSections.length" class="tc-removed mt-3">
              Sections removed since revision {{ tracked.from }}: {{ tracked.droppedSections.join(', ') }}
            </div>
            <section class="references">
              <h2 class="section-heading">Sources</h2>
              <ol>
                <li
                  v-for="r in references"
                  :key="r.id"
                  :value="r.n"
                  :class="{ active: activeCitation === r.id }"
                  @mouseenter="hoveredCite = r.id"
                  @mouseleave="hoveredCite = null"
                >
                  <span class="backlinks">
                    <a v-for="(u, ui) in r.uses" :key="ui" href="#" @click.prevent="focusSentence(u.section, u.sentence)">{{ r.uses.length > 1 ? String.fromCharCode(97 + (ui % 26)) : '^' }}</a>
                  </span>
                  <a href="#" class="zh" @click.prevent="openCitation(r.id)">《{{ r.passage.documentTitle }}》 passage {{ r.passage.chunkOrder + 1 }}</a>
                  <span class="snippet zh">{{ r.passage.text.slice(0, 60) }}{{ r.passage.text.length > 60 ? '…' : '' }}</span>
                </li>
              </ol>
              <div v-if="consulted.length" class="consulted">
                <a href="#" class="text-caption" @click.prevent="showConsulted = !showConsulted">
                  {{ showConsulted ? '▾' : '▸' }} Consulted, not cited ({{ consulted.length }})
                </a>
                <p v-if="showConsulted" class="text-caption text-medium-emphasis mt-1 mb-1">
                  The writer saw these passages but cited none of them. They don't support anything on the page; check them for facts the page leaves out.
                </p>
                <ul v-if="showConsulted">
                  <li v-for="p in consulted" :key="p.id">
                    <a href="#" class="zh" @click.prevent="openCitation(p.id)">《{{ p.documentTitle }}》 passage {{ p.chunkOrder + 1 }}</a>
                    <span class="snippet zh">{{ p.text.slice(0, 60) }}{{ p.text.length > 60 ? '…' : '' }}</span>
                  </li>
                </ul>
              </div>
            </section>
          </div>
        </v-col>

        <v-col cols="12" :md="target ? 5 : 4">
          <div class="side">
            <EvidencePanel
              v-if="target"
              :target="target"
              :context="revision.context"
              :sections="sections"
              :cite-numbers="citeNumbers"
              :subject-id="data?.entity?.id ?? revision.context?.subjectId ?? null"
              :links="data?.links ?? {}"
              :scope-id="scopeId"
              @close="target = null"
              @focus="focusSentence"
            />
            <TalkPanel
              v-else-if="talkOpen"
              ref="talkPanel"
              :page-id="pageId"
              :revision="isCurrent ? revision : null"
              :talk="talk"
              :can-edit="canEdit"
              :busy="busy"
              :cite-numbers="citeNumbers"
              :resolve-link="resolveLink"
              :focus-thread-id="talkFocus"
              @close="talkOpen = false"
              @update="onTalkUpdate"
              @incorporated="onIncorporated"
              @regenerate="startRegen('feedback')"
              @cite="openCitation"
              @quote="focusQuote"
              @link="followLink"
              @error="(m) => (error = m)"
            />
            <template v-else>
              <v-card variant="outlined" class="pa-4 mb-3">
                <div class="text-subtitle-2 mb-2">Checking this page</div>
                <p class="text-body-2 mb-2">Click a sentence or a citation to see the source passages behind it. ◆ in the infobox shows the graph evidence for a value.</p>
                <div class="legend text-body-2">
                  <div><span class="sentence v-unsupported">wavy red</span> not supported by its citations ({{ verdictCounts.unsupported }})</div>
                  <div><span class="sentence v-partial">wavy amber</span> partly supported ({{ verdictCounts.partial }})</div>
                  <div><span class="sentence v-uncited">dotted</span> no citation ({{ verdictCounts.uncited }})</div>
                  <div class="text-medium-emphasis">{{ verdictCounts.supported }} sentences fully supported</div>
                </div>
                <v-switch v-model="showMarks" label="Show verification marks" density="compact" hide-details color="primary" class="mt-1" />
              </v-card>
              <v-card variant="outlined" class="pa-4 mb-3">
                <div class="d-flex align-center mb-2">
                  <div class="text-subtitle-2">Talk</div>
                  <span class="text-caption text-medium-emphasis ml-2">{{ openTalk.length }} open</span>
                  <v-spacer />
                  <v-btn size="small" variant="tonal" prepend-icon="mdi-forum-outline" @click="openTalkPanel()">Open talk</v-btn>
                </div>
                <p v-if="!openTalk.length" class="text-body-2 text-medium-emphasis">
                  Select text in the article to discuss it, or use a section’s
                  <v-icon icon="mdi-comment-plus-outline" size="x-small" /> button. The editor agent answers with evidence and can propose a change.
                </p>
                <a v-for="t in openTalk.slice(0, 4)" :key="t.id" href="#" class="talk-peek text-body-2" @click.prevent="openTalkPanel(t.id)">
                  <v-icon :icon="t.author?.startsWith('agent:') ? 'mdi-robot-outline' : 'mdi-account-outline'" size="x-small" class="mr-1" />{{ t.topic }}
                  <v-chip v-if="t.status === 'accepted'" size="x-small" color="success" label class="ml-1">accepted</v-chip>
                </a>
              </v-card>
              <v-card v-if="revision.context?.research?.length || revision.context?.crawl?.length || revision.notes" variant="outlined" class="pa-4">
                <div v-if="revision.context?.research?.length">
                  <div class="text-caption text-medium-emphasis">How the writer researched this page</div>
                  <div v-for="(r, i) in revision.context.research" :key="i" class="research-step">
                    <span class="text-caption text-medium-emphasis">#{{ r.round }}</span>
                    <code>{{ r.tool }}</code>
                    <span class="zh">{{ Object.values(r.args).join(' · ') }}</span>
                    <span v-if="r.passageIds.length">
                      →
                      <a v-for="id in r.passageIds" :key="id" href="#" class="mr-1" @click.prevent="openCitation(id)">{{ citeNumbers[id] ? `[${citeNumbers[id]}]` : id }}</a>
                    </span>
                    <span v-else class="text-caption text-medium-emphasis"> → {{ r.note ?? 'nothing new' }}</span>
                    <div v-if="r.reason" class="text-caption text-medium-emphasis">{{ r.reason }}</div>
                  </div>
                </div>
                <div v-if="revision.context?.crawl?.length" class="mt-3">
                  <div class="text-caption text-medium-emphasis">Graph crawl ({{ revision.context.crawl.length }} entities; ○ = boundary, has its own page)</div>
                  <div class="crawl">
                    <span v-for="n in [...revision.context.crawl].sort((a, b) => b.priority - a.priority).slice(0, 24)" :key="n.id" class="zh" :title="`depth ${n.depth} · similarity ${n.similarity}`">
                      {{ n.expanded ? '' : '○' }}{{ data?.links[n.id]?.label ?? n.id }}<sub>{{ n.depth }}</sub>
                    </span>
                  </div>
                </div>
                <div v-if="revision.notes" class="mt-3">
                  <div class="text-caption text-medium-emphasis">Generator’s notes on this revision</div>
                  <div class="text-body-2 notes">{{ revision.notes }}</div>
                </div>
              </v-card>
            </template>
          </div>
        </v-col>
      </v-row>
    </template>

    <!-- Floating "comment on selection" button -->
    <v-btn
      v-if="selection"
      class="selection-btn"
      size="small"
      color="primary"
      prepend-icon="mdi-comment-plus-outline"
      :style="{ left: `${selection.x + 6}px`, top: `${selection.y - 40}px` }"
      @mousedown.prevent
      @click="startThread(selection.section, selection.quote)"
    >
      Discuss
    </v-btn>

    <v-dialog v-model="threadDialog" max-width="560">
      <v-card title="Start a talk thread">
        <v-card-text>
          <div v-if="threadDraft.quote" class="quote mb-3">“{{ threadDraft.quote }}”</div>
          <div v-else-if="threadDraft.section !== null" class="text-caption text-medium-emphasis mb-2">About section “{{ sectionName(threadDraft.section) }}”</div>
          <v-btn-toggle v-model="threadDraft.kind" mandatory density="compact" color="primary" class="mb-3">
            <v-btn value="critique">Critique</v-btn>
            <v-btn value="question">Question</v-btn>
            <v-btn value="discussion">Discussion</v-btn>
          </v-btn-toggle>
          <v-textarea
            v-model="threadDraft.body"
            :label="threadDraft.kind === 'critique' ? 'What is wrong or missing?' : threadDraft.kind === 'question' ? 'What should the page answer?' : 'What do you want to discuss?'"
            rows="3"
            auto-grow
            autofocus
            data-testid="wiki-thread-body"
          />
          <v-checkbox v-model="threadDraft.askEditor" label="Ask the editor agent to answer (and propose a change if needed)" density="compact" hide-details />
          <p class="text-caption text-medium-emphasis">
            The editor checks your point against the source passages (Chinese terms you mention help it find them). Nothing changes on the page until a
            proposal is accepted and incorporated, or the page is regenerated around open threads.
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="threadDialog = false">Cancel</v-btn>
          <v-btn color="primary" :loading="savingThread" :disabled="!threadDraft.body.trim()" data-testid="wiki-thread-save" @click="saveThread">Post</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="regenDialog" max-width="560">
      <v-card :title="regenMode === 'feedback' ? `Regenerate around ${noteThreads.length} open talk thread${noteThreads.length === 1 ? '' : 's'}` : 'Regenerate page'">
        <v-card-text>
          <p class="text-body-2 mb-3">
            <template v-if="regenMode === 'feedback'">
              Revises the current text to address every open critique, question and discussion (with the replies) as editor notes, keeping citation
              numbers stable. Unlike incorporating a proposal, you don’t see the change before it lands.
            </template>
            <template v-else>Writes a fresh revision from the current graph and passages. The current revision stays in the history.</template>
          </p>
          <v-textarea v-model="regenInstructions" label="Instructions for this run (optional)" placeholder="e.g. Shorter lead; add a section on his training" rows="2" auto-grow persistent-placeholder />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="regenDialog = false">Cancel</v-btn>
          <v-btn color="primary" :loading="regenerating" data-testid="wiki-regenerate-confirm" @click="regenerate(regenMode)">Generate</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="steeringDialog" max-width="560">
      <v-card title="Page steering">
        <v-card-text>
          <v-textarea
            v-model="steeringDraft"
            label="Instructions for every regeneration of this page"
            placeholder="e.g. Focus on his relationship with his father. Keep the lead to two sentences."
            rows="3"
            auto-grow
            persistent-placeholder
          />
          <p class="text-caption text-medium-emphasis">Steering shapes style and focus; it never overrides the rule that every claim must be sourced.</p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="steeringDialog = false">Cancel</v-btn>
          <v-btn color="primary" @click="saveSteering">Save</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="historyDialog" max-width="900" @after-leave="diffAgainst = null">
      <v-card title="Revision history">
        <v-card-text>
          <v-table density="compact">
            <thead>
              <tr>
                <th>#</th>
                <th>When</th>
                <th>Mode</th>
                <th>Context</th>
                <th>Why</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in data?.revisions ?? []" :key="r.id" :class="{ current: r.id === page?.currentRevisionId }">
                <td>{{ r.revisionNumber }}</td>
                <td class="text-no-wrap">{{ new Date(r.dateCreated).toLocaleString() }}</td>
                <td>{{ r.mode }}</td>
                <td>{{ r.strategy }}</td>
                <td class="text-caption">{{ revisionReason(r) }}</td>
                <td class="text-no-wrap">
                  <v-btn size="x-small" variant="text" @click="(historyDialog = false), router.push({ query: { revision: r.id } })">view</v-btn>
                  <v-btn v-if="r.id !== page?.currentRevisionId" size="x-small" variant="text" @click="showDiff(r.id)">diff → current</v-btn>
                </td>
              </tr>
            </tbody>
          </v-table>
          <div v-if="diffAgainst" class="diff mt-4">
            <div class="text-caption text-medium-emphasis mb-2">Revision {{ diffAgainst.revisionNumber }} → current</div>
            <span v-for="(p, i) in diffAgainst.parts" :key="i" :class="{ add: p.added, del: p.removed }">{{ p.value }}</span>
          </div>
        </v-card-text>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<style scoped>
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.article-title {
  font-size: 2rem;
  font-weight: 600;
  line-height: 1.2;
}
.article {
  font-family: Georgia, 'Noto Serif', 'Noto Serif SC', serif;
  font-size: 1.04rem;
  line-height: 1.7;
  max-width: 900px;
}
.infobox-wrap {
  float: right;
  width: 300px;
  margin: 0 0 16px 20px;
}
.infobox-wrap.narrow {
  width: 230px;
}
@media (max-width: 700px) {
  .infobox-wrap {
    float: none;
    width: 100%;
    margin: 0 0 16px;
  }
}
.section-heading {
  font-family: Georgia, 'Noto Serif', serif;
  font-weight: 500;
  font-size: 1.45rem;
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.15);
  margin: 22px 0 8px;
  padding-bottom: 2px;
}
.section-action {
  opacity: 0;
  transition: opacity 0.15s;
}
.section-heading:hover .section-action {
  opacity: 1;
}
.wiki-section p,
.wiki-section ul {
  margin-bottom: 0.8em;
}
.wiki-section ul {
  padding-left: 1.4em;
}
.wiki-section.stale {
  border-left: 3px solid rgb(var(--v-theme-warning));
  padding-left: 10px;
}
.stale-note {
  font-family: Roboto, sans-serif;
  font-size: 0.8rem;
  color: rgba(var(--v-theme-on-surface), 0.7);
  margin-bottom: 6px;
}
.stale-key {
  display: inline-block;
  margin: 0 4px;
  padding: 0 6px;
  border-radius: 8px;
  background: rgba(var(--v-theme-warning), 0.12);
}
.stale-key.removed {
  background: rgba(var(--v-theme-error), 0.12);
}
.sentence {
  cursor: pointer;
  border-radius: 3px;
  transition: background 0.1s;
}
.sentence:hover {
  background: rgba(var(--v-theme-primary), 0.05);
}
.sentence.hovered,
.sentence.focused {
  background: rgba(var(--v-theme-warning), 0.16);
}
.v-unsupported {
  text-decoration: underline wavy rgb(var(--v-theme-error));
  text-underline-offset: 4px;
}
.v-partial {
  text-decoration: underline wavy rgba(var(--v-theme-warning), 0.9);
  text-underline-offset: 4px;
}
.v-uncited {
  text-decoration: underline dotted rgba(var(--v-theme-on-surface), 0.5);
  text-underline-offset: 4px;
}
.tc-added {
  background: rgba(var(--v-theme-success), 0.14);
  box-shadow: inset 0 -2px 0 rgba(var(--v-theme-success), 0.6);
}
.tc-removed {
  font-size: 0.85rem;
  color: rgba(var(--v-theme-error), 0.85);
  text-decoration: line-through;
  border-left: 3px solid rgba(var(--v-theme-error), 0.5);
  padding-left: 8px;
  margin-bottom: 8px;
}
.reviews-card {
  border: 1px solid rgba(var(--v-theme-warning), 0.5);
  border-radius: 6px;
  padding: 10px 14px 4px;
  background: rgba(var(--v-theme-warning), 0.05);
}
.references {
  clear: both;
  font-size: 0.88rem;
}
.references li {
  margin-bottom: 4px;
  padding: 1px 4px;
  border-radius: 3px;
}
.references li.active {
  background: rgba(var(--v-theme-warning), 0.16);
}
.consulted ul {
  list-style: none;
  padding-left: 0.6em;
  font-size: 0.82rem;
}
.backlinks a {
  margin-right: 3px;
  font-size: 0.75rem;
  font-style: italic;
}
.snippet {
  margin-left: 8px;
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.side {
  position: sticky;
  top: 76px;
  /* Long panels (talk, evidence) scroll on their own instead of running off the screen. */
  max-height: calc(100vh - 92px);
  overflow-y: auto;
}
.legend > div {
  margin-bottom: 2px;
}
.talk-peek {
  display: block;
  padding: 4px 0;
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  color: inherit;
  text-decoration: none;
}
.talk-peek:hover {
  color: rgb(var(--v-theme-primary));
}
.quote {
  font-size: 0.86rem;
  border-left: 3px solid rgba(var(--v-theme-on-surface), 0.2);
  padding-left: 8px;
  margin: 4px 0;
  color: rgba(var(--v-theme-on-surface), 0.75);
}
.notes {
  white-space: pre-wrap;
}
.research-step {
  font-size: 0.82rem;
  padding: 3px 0;
}
.crawl {
  font-size: 0.82rem;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.selection-btn {
  position: fixed;
  z-index: 2000;
}
.diff {
  white-space: pre-wrap;
  font-size: 0.85rem;
  max-height: 50vh;
  overflow-y: auto;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-radius: 4px;
  padding: 10px;
}
.diff .add {
  background: rgba(var(--v-theme-success), 0.2);
}
.diff .del {
  background: rgba(var(--v-theme-error), 0.18);
  text-decoration: line-through;
}
tr.current td {
  font-weight: 600;
}
</style>
