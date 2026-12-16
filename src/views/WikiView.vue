<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUser } from '@/composables/useUser'
import { TYPE_COLORS, useWiki, type CandidateItem, type ScopeOverview, type ScopeSummary } from '@/composables/useWiki'
import ReviewItem from '@/components/wiki/ReviewItem.vue'
import { STRATEGIES, type ContextStrategy, type WikiConfig } from '../../shared/wiki/types'

const route = useRoute()
const router = useRouter()
const api = useWiki()
const { userType } = useUser()
const canEdit = computed(() => userType.value !== 'public')

const scopes = ref<ScopeSummary[]>([])
const overview = ref<ScopeOverview | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const tab = ref<'pages' | 'suggested' | 'changes' | 'settings'>('pages')

const scopeId = computed(() => {
  const n = Number(route.params.scopeId)
  return Number.isFinite(n) && n > 0 ? n : null
})

async function loadScopes() {
  scopes.value = await api.listScopes()
  if (!scopeId.value) {
    const first = scopes.value.find((s) => s.documents > 0) ?? scopes.value[0]
    if (first) router.replace({ name: 'wiki-scope', params: { scopeId: first.id } })
  }
}

async function load(quiet = false) {
  if (!scopeId.value) return
  if (!quiet) loading.value = true
  error.value = null
  try {
    overview.value = await api.scope(scopeId.value)
    if (!quiet) configDraft.value = { ...overview.value.config }
    if (!quiet && overview.value.pages.length === 0) tab.value = 'suggested'
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}


// Poll while pages are being generated.
let timer: ReturnType<typeof setInterval> | null = null
const busy = computed(
  () =>
    (overview.value?.pages.some((p) => p.status === 'pending' || p.status === 'generating') ||
      overview.value?.reviews.some((r) => r.status === 'pending' || r.status === 'applying')) ??
    false,
)
watch(busy, (b) => {
  if (b && !timer) timer = setInterval(() => load(true), 5000)
  if (!b && timer) {
    clearInterval(timer)
    timer = null
  }
})
onBeforeUnmount(() => timer && clearInterval(timer))

// ── pages ──
const pageQuery = ref('')
const pages = computed(() => {
  const q = pageQuery.value.trim().toLowerCase()
  return (overview.value?.pages ?? []).filter((p) => !q || p.title.toLowerCase().includes(q) || (p.preferredTranslation ?? '').toLowerCase().includes(q))
})
const statusColor: Record<string, string> = { ready: 'success', failed: 'error', pending: 'grey', generating: 'primary' }

// ── suggestions ──
const candQuery = ref('')
const showIneligible = ref(false)
const selected = ref<number[]>([])
const candidates = computed(() => {
  const q = candQuery.value.trim().toLowerCase()
  return (overview.value?.candidates ?? []).filter(
    (c) => (showIneligible.value || c.eligible) && (!q || c.label.includes(q) || (c.preferredTranslation ?? '').toLowerCase().includes(q) || c.type.toLowerCase().includes(q)),
  )
})
const generating = ref(false)
function toggle(c: CandidateItem) {
  const i = selected.value.indexOf(c.entityId)
  if (i >= 0) selected.value.splice(i, 1)
  else selected.value.push(c.entityId)
}
function selectTop(n: number) {
  selected.value = candidates.value.filter((c) => c.eligible && !c.pageId).slice(0, n).map((c) => c.entityId)
}
async function generateSelected() {
  if (!scopeId.value || selected.value.length === 0) return
  generating.value = true
  try {
    await api.createPages(scopeId.value, selected.value)
    selected.value = []
    tab.value = 'pages'
    await load(true)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    generating.value = false
  }
}

// ── changes (reviews) ──
const reviewing = ref(false)
const reviewMessage = ref<string | null>(null)
const showResolved = ref(false)
const reviews = computed(() =>
  (overview.value?.reviews ?? []).filter((r) => showResolved.value || !['dismissed', 'applied', 'assessed'].includes(r.status) || r.decision === 'suggest'),
)
const queuedCount = computed(() => (overview.value?.reviews ?? []).filter((r) => r.status === 'queued' || r.status === 'pending' || r.status === 'applying').length)
const queuedByPage = computed(() => {
  const m = new Map<number, number>()
  for (const r of overview.value?.reviews ?? []) if (r.pageId && (r.status === 'queued' || r.status === 'pending')) m.set(r.pageId, (m.get(r.pageId) ?? 0) + 1)
  return m
})
async function reviewNow() {
  if (!scopeId.value) return
  reviewing.value = true
  reviewMessage.value = null
  try {
    const r = await api.reviewNow(scopeId.value)
    reviewMessage.value =
      r.status === 'reviewed'
        ? `${r.changes?.added ?? 0} added, ${r.changes?.changed ?? 0} changed, ${r.changes?.removed ?? 0} removed facts; ${r.reviewIds.length} page${r.reviewIds.length === 1 ? '' : 's'} to review.`
        : r.status === 'initialized'
          ? 'Took a first snapshot of the graph; later changes will be reviewed against it.'
          : 'No graph changes since the last review.'
    await load(true)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    reviewing.value = false
  }
}
async function applyReview(id: number) {
  await api.applyReview(id)
  await load(true)
}
async function dismissReview(id: number) {
  await api.dismissReview(id)
  await load(true)
}
async function createSuggested(entityId: number) {
  if (!scopeId.value) return
  await api.createPages(scopeId.value, [entityId])
  await load(true)
}

// ── settings ──
const configDraft = ref<WikiConfig | null>(null)
const savingConfig = ref(false)
const strategyHelp: Record<ContextStrategy, string> = {
  mentions: 'No graph: passages mentioning the subject, spread across documents',
  semantic: 'No graph: passages nearest to the subject by embedding similarity',
  'kg-1hop': 'Graph: the subject’s relations and their evidence passages first',
  'kg-2hop': 'Graph: also relations among the subject’s neighbours',
  'kg-cover': 'Graph: the passages that cover the most facts and documents per character (default)',
  'kg-crawl': 'Graph: crawl outward, going deeper in directions that stay semantically close to the subject',
  agentic: 'Agentic: start small, then the writer requests text/semantic searches and graph crawls',
}
const strategyItems = STRATEGIES.map((s) => ({ title: s, value: s, subtitle: strategyHelp[s] }))
const typeItems = computed(() => [...new Set((overview.value?.candidates ?? []).map((c) => c.type))].sort())
async function saveConfig() {
  if (!scopeId.value || !configDraft.value) return
  savingConfig.value = true
  try {
    const cfg = await api.saveConfig(scopeId.value, configDraft.value)
    configDraft.value = { ...cfg }
    await load(true)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    savingConfig.value = false
  }
}

loadScopes().catch((e) => (error.value = String(e)))
watch(
  scopeId,
  () => {
    selected.value = []
    load()
  },
  { immediate: true },
)
</script>

<template>
  <div class="wiki-index">
    <div class="d-flex align-center flex-wrap ga-4 mb-2">
      <h1 class="text-h4">Wiki</h1>
      <v-select
        :model-value="scopeId"
        :items="scopes"
        item-title="name"
        item-value="id"
        label="Knowledge scope"
        density="compact"
        hide-details
        variant="outlined"
        style="max-width: 320px"
        @update:model-value="(id: number) => router.push({ name: 'wiki-scope', params: { scopeId: id } })"
      >
        <template #item="{ props, item }">
          <v-list-item v-bind="props" :subtitle="`${item.raw.documents} documents · ${item.raw.pages} pages`" />
        </template>
      </v-select>
      <span v-if="overview" class="text-medium-emphasis text-body-2">
        {{ overview.stats.entities }} entities · {{ overview.stats.relations }} relations · {{ overview.stats.documents }} documents
      </span>
      <v-progress-circular v-if="busy" indeterminate size="18" width="2" color="primary" />
    </div>
    <p class="text-medium-emphasis text-body-2 mb-4">
      Pages are generated from the knowledge graph and the source text. Every sentence cites the passages it is based on; click a citation to inspect the evidence.
    </p>

    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = null">{{ error }}</v-alert>
    <v-alert v-if="!loading && scopes.length === 0" type="info" variant="tonal">
      No knowledge scopes yet. Create one under <router-link to="/knowledge-scopes">Knowledge Scopes</router-link> and assign documents to it.
    </v-alert>

    <template v-if="overview">
      <v-tabs v-model="tab" color="primary" density="compact" class="mb-4">
        <v-tab value="pages">Pages ({{ overview.pages.length }})</v-tab>
        <v-tab value="suggested">Suggested</v-tab>
        <v-tab value="changes">Changes<v-badge v-if="queuedCount" :content="queuedCount" color="warning" inline /></v-tab>
        <v-tab value="settings">Settings</v-tab>
      </v-tabs>

      <v-window v-model="tab">
        <v-window-item value="pages">
          <v-text-field v-model="pageQuery" prepend-inner-icon="mdi-magnify" label="Filter pages" density="compact" hide-details variant="outlined" class="mb-3" style="max-width: 360px" />
          <div v-if="pages.length === 0" class="text-medium-emphasis pa-4">
            No pages yet. Pick entities under <a href="#" @click.prevent="tab = 'suggested'">Suggested</a> to generate them.
          </div>
          <v-list v-else density="compact" class="page-list">
            <v-list-item
              v-for="p in pages"
              :key="p.id"
              :to="{ name: 'wiki-page', params: { scopeId: p.knowledgeScopeId, pageId: p.id } }"
              :data-testid="`wiki-page-${p.id}`"
            >
              <template #prepend>
                <v-chip :color="TYPE_COLORS[p.entityType] ?? 'grey'" size="x-small" label class="mr-3 type-chip">{{ p.entityType }}</v-chip>
              </template>
              <v-list-item-title>
                <span class="zh">{{ p.title }}</span>
                <span v-if="p.preferredTranslation" class="text-medium-emphasis ml-2">{{ p.preferredTranslation }}</span>
              </v-list-item-title>
              <template #append>
                <div class="d-flex align-center ga-2">
                  <v-chip v-if="p.staleSections" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-update">{{ p.staleSections }} stale</v-chip>
                  <v-chip v-if="queuedByPage.get(p.id)" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-source-branch">review</v-chip>
                  <v-chip v-if="p.openTalk" size="x-small" color="info" variant="tonal" prepend-icon="mdi-forum-outline" :title="`${p.openTalk} open talk thread(s)`">{{ p.openTalk }}</v-chip>
                  <v-chip v-if="p.orphaned" size="x-small" color="error" variant="tonal">entity gone</v-chip>
                  <v-chip v-if="p.status !== 'ready'" size="x-small" :color="statusColor[p.status]" variant="tonal">
                    <v-progress-circular v-if="p.status === 'generating'" indeterminate size="10" width="1" class="mr-1" />{{ p.status }}
                  </v-chip>
                </div>
              </template>
            </v-list-item>
          </v-list>
        </v-window-item>

        <v-window-item value="suggested">
          <div class="d-flex align-center flex-wrap ga-3 mb-3">
            <v-text-field v-model="candQuery" prepend-inner-icon="mdi-magnify" label="Filter entities" density="compact" hide-details variant="outlined" style="max-width: 300px" />
            <v-switch v-model="showIneligible" label="Show below threshold" density="compact" hide-details color="primary" />
            <v-spacer />
            <span v-if="!canEdit" class="text-caption text-medium-emphasis" data-testid="wiki-readonly-hint">Read-only: sign in to generate pages</span>
            <v-btn variant="text" size="small" @click="selectTop(10)">Select top 10</v-btn>
            <v-btn
              color="primary"
              :disabled="!canEdit || selected.length === 0"
              :loading="generating"
              prepend-icon="mdi-auto-fix"
              data-testid="wiki-generate-selected"
              @click="generateSelected"
            >
              Generate {{ selected.length || '' }} page{{ selected.length === 1 ? '' : 's' }}
            </v-btn>
          </div>
          <p class="text-caption text-medium-emphasis mb-2">
            Ranked by salience (mentions, documents, graph degree). Entities below the threshold or of excluded types can still get a page.
          </p>
          <v-table density="compact" class="cand-table">
            <thead>
              <tr>
                <th style="width: 36px"></th>
                <th>Entity</th>
                <th>Type</th>
                <th class="text-right">Mentions</th>
                <th class="text-right">Documents</th>
                <th class="text-right">Links</th>
                <th class="text-right">Salience</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in candidates" :key="c.entityId" :class="{ dim: !c.eligible }" @click="!c.pageId && toggle(c)">
                <td>
                  <v-checkbox-btn v-if="!c.pageId" :model-value="selected.includes(c.entityId)" density="compact" @click.stop="toggle(c)" />
                </td>
                <td>
                  <span class="zh">{{ c.label }}</span>
                  <span v-if="c.preferredTranslation" class="text-medium-emphasis ml-2">{{ c.preferredTranslation }}</span>
                </td>
                <td><v-chip :color="TYPE_COLORS[c.type] ?? 'grey'" size="x-small" label>{{ c.type }}</v-chip></td>
                <td class="text-right">{{ c.mentions }}</td>
                <td class="text-right">{{ c.documents }}</td>
                <td class="text-right">{{ c.degree }}</td>
                <td class="text-right">{{ c.salience.toFixed(1) }}</td>
                <td>
                  <v-btn v-if="c.pageId" size="x-small" variant="text" :to="{ name: 'wiki-page', params: { scopeId: overview.scope.id, pageId: c.pageId } }" @click.stop>open</v-btn>
                </td>
              </tr>
            </tbody>
          </v-table>
        </v-window-item>

        <v-window-item value="changes">
          <div class="d-flex align-center flex-wrap ga-3 mb-2">
            <v-btn color="primary" variant="tonal" prepend-icon="mdi-source-branch-sync" :loading="reviewing" :disabled="!canEdit" @click="reviewNow">Review changes now</v-btn>
            <v-switch v-model="showResolved" label="Show resolved" density="compact" hide-details color="primary" />
            <span class="text-caption text-medium-emphasis">Policy: {{ overview.config.reviewPolicy }} · checked every 10 minutes and when this page opens</span>
          </div>
          <v-alert v-if="reviewMessage" type="info" variant="tonal" density="compact" class="mb-2" closable @click:close="reviewMessage = null">{{ reviewMessage }}</v-alert>
          <p class="text-caption text-medium-emphasis mb-2">
            When documents are imported or entities change, every page the change touches is reviewed: nothing, a revision (integrate the changes) or a rewrite.
          </p>
          <div v-if="reviews.length === 0" class="text-medium-emphasis pa-4">No open reviews.</div>
          <ReviewItem
            v-for="r in reviews"
            :key="r.id"
            :review="r"
            :page-link="r.pageId ? { name: 'wiki-page', params: { scopeId: overview.scope.id, pageId: r.pageId } } : null"
            :can-edit="canEdit"
            @apply="applyReview(r.id)"
            @dismiss="dismissReview(r.id)"
            @create-page="createSuggested"
          />
        </v-window-item>

        <v-window-item value="settings">
          <v-card v-if="configDraft" variant="outlined" class="pa-4" max-width="760">
            <v-select v-model="configDraft.language" :items="[{ title: 'English', value: 'en' }, { title: '中文', value: 'zh' }]" label="Article language" density="compact" class="mb-2" />
            <v-select v-model="configDraft.strategy" :items="strategyItems" label="Context strategy" density="compact" class="mb-2">
              <template #item="{ props, item }">
                <v-list-item v-bind="props" :subtitle="item.raw.subtitle" />
              </template>
            </v-select>
            <v-text-field v-model="configDraft.model" label="Model" placeholder="@cf/deepseek-ai/deepseek-v4.1-flash-1214 (default; @cf/google/gemma-4-26b-a4b-it is ~3.5× cheaper)" density="compact" class="mb-2" persistent-placeholder />
            <v-textarea
              v-model="configDraft.steering"
              label="Steering instructions (all pages)"
              placeholder="e.g. Write like a fan wiki for readers of the novel. Avoid spoilers beyond chapter 5. Focus on the cultivation system."
              rows="3"
              auto-grow
              density="compact"
              class="mb-2"
              persistent-placeholder
            />
            <v-select
              v-model="configDraft.reviewPolicy"
              :items="[
                { title: 'Apply every review decision', value: 'auto' },
                { title: 'Apply revisions; ask before rewrites', value: 'revise-only' },
                { title: 'Ask before any change', value: 'manual' },
              ]"
              label="When the graph changes"
              density="compact"
              class="mb-2"
            />
            <v-select v-model="configDraft.excludedTypes" :items="typeItems" label="Entity types never suggested" multiple chips closable-chips density="compact" class="mb-2" />
            <div class="d-flex">
              <v-spacer />
              <v-btn color="primary" :disabled="!canEdit" :loading="savingConfig" @click="saveConfig">Save</v-btn>
            </div>
          </v-card>
        </v-window-item>
      </v-window>
    </template>
    <v-progress-linear v-else-if="loading" indeterminate color="primary" />
  </div>
</template>

<style scoped>
.wiki-index {
  max-width: 1160px;
  margin: 0 auto;
  padding: 20px 32px 80px;
}
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.type-chip {
  min-width: 92px;
  justify-content: center;
}
.cand-table tbody tr {
  cursor: pointer;
}
.cand-table tr.dim td {
  opacity: 0.55;
}
</style>
