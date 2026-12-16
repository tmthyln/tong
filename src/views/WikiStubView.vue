<script setup lang="ts">
/**
 * Stub page for a red link: an entity with no wiki page yet. Rendered entirely in the browser
 * (no page row exists until someone generates it), like a wiki's "this page does not exist".
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUser } from '@/composables/useUser'
import { TYPE_COLORS, useWiki, type CandidateItem, type ScopeOverview, type StubState } from '@/composables/useWiki'

const route = useRoute()
const router = useRouter()
const api = useWiki()
const { userType } = useUser()
const canEdit = computed(() => userType.value !== 'public')

const scopeId = computed(() => Number(route.params.scopeId))
const entityId = computed(() => Number(route.params.entityId))

/** What the referring page knew about the entity (history state; gone after a reload in a new tab). */
function readState(): StubState | null {
  const s = (window.history.state as { stub?: StubState } | null)?.stub
  return s && s.entityId === entityId.value ? s : null
}
const state = ref<StubState | null>(readState())
const overview = ref<ScopeOverview | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

const candidate = computed<CandidateItem | null>(() => {
  const list = overview.value?.candidates ?? []
  return (
    list.find((c) => c.entityId === entityId.value) ??
    (state.value ? (list.find((c) => c.label === state.value!.label && c.type === state.value!.type) ?? null) : null)
  )
})
const label = computed(() => candidate.value?.label ?? state.value?.label ?? null)
const type = computed(() => candidate.value?.type ?? state.value?.type ?? null)
const translation = computed(() => candidate.value?.preferredTranslation ?? state.value?.preferredTranslation ?? null)

async function load() {
  state.value = readState()
  loading.value = true
  error.value = null
  try {
    overview.value = await api.scope(scopeId.value)
    // Someone generated it in the meantime: go to the real page.
    const pageId = candidate.value?.pageId
    if (pageId) router.replace({ name: 'wiki-page', params: { scopeId: scopeId.value, pageId } })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

const generating = ref(false)
async function generate() {
  generating.value = true
  try {
    const { pageIds } = await api.createPages(scopeId.value, [candidate.value?.entityId ?? entityId.value])
    if (pageIds[0]) router.replace({ name: 'wiki-page', params: { scopeId: scopeId.value, pageId: pageIds[0] } })
    else error.value = 'This entity is no longer in the knowledge graph.'
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    generating.value = false
  }
}

watch([scopeId, entityId], load, { immediate: true })
</script>

<template>
  <div class="wiki-stub">
    <v-breadcrumbs
      class="pa-0 mb-3 crumbs"
      density="compact"
      :items="[
        { title: 'Wiki', to: { name: 'wiki' } },
        { title: overview?.scope.name ?? 'Scope', to: { name: 'wiki-scope', params: { scopeId } } },
        { title: label ?? '…', disabled: true },
      ]"
    />
    <v-alert v-if="error" type="error" variant="tonal" class="mb-3" closable @click:close="error = null">{{ error }}</v-alert>

    <header class="page-head">
      <div class="title-row">
        <h1 class="zh article-title">{{ label ?? (loading ? '…' : `Entity ${entityId}`) }}</h1>
        <span v-if="translation" class="title-sub">{{ translation }}</span>
        <v-chip v-if="type" :color="TYPE_COLORS[type] ?? 'grey'" size="small" label class="align-self-center">{{ type }}</v-chip>
      </div>
    </header>

    <v-progress-linear v-if="loading && !overview" indeterminate color="primary" />

    <div v-else class="notice" data-testid="wiki-stub">
      <p class="mb-2">
        The wiki has no page for <strong class="zh">{{ label ?? 'this entity' }}</strong> yet.
        <template v-if="candidate">
          It is mentioned {{ candidate.mentions }} time{{ candidate.mentions === 1 ? '' : 's' }} in {{ candidate.documents }}
          document{{ candidate.documents === 1 ? '' : 's' }} and has {{ candidate.degree }} link{{ candidate.degree === 1 ? '' : 's' }} in the knowledge
          graph<template v-if="!candidate.eligible">, which is below the threshold for a suggested page</template>.
        </template>
        <template v-else-if="overview">It is not among the scope’s ranked entities, so there may be little to write about.</template>
      </p>
      <div class="d-flex align-center flex-wrap ga-3">
        <v-btn color="primary" prepend-icon="mdi-auto-fix" :disabled="!canEdit" :loading="generating" data-testid="wiki-stub-generate" @click="generate">
          Generate this page
        </v-btn>
        <span v-if="!canEdit" class="text-caption text-medium-emphasis">Read-only: sign in to generate pages.</span>
        <span v-else class="text-caption text-medium-emphasis">Written from the knowledge graph and the source text; usually 20–60 s.</span>
      </div>
    </div>

    <div class="text-body-2 mt-6 d-flex flex-wrap ga-4">
      <router-link v-if="state?.from" :to="{ name: 'wiki-page', params: { scopeId, pageId: state.from.pageId } }">
        <v-icon icon="mdi-arrow-left" size="x-small" /> Back to <span class="zh">{{ state.from.title }}</span>
      </router-link>
      <router-link :to="{ name: 'wiki-scope', params: { scopeId } }">All pages in {{ overview?.scope.name ?? 'this scope' }}</router-link>
    </div>
  </div>
</template>

<style scoped>
.wiki-stub {
  max-width: 1044px;
  margin: 0 auto;
  padding: 20px 32px 80px;
}
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.crumbs {
  font-size: 0.85rem;
}
.page-head {
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  padding-bottom: 10px;
  margin-bottom: 24px;
}
.title-row {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.article-title {
  font-size: 2.1rem;
  font-weight: 600;
  line-height: 1.2;
  /* Still a red link: the page does not exist. */
  color: rgb(var(--v-theme-error));
}
.title-sub {
  font-family: Georgia, 'Noto Serif', serif;
  font-size: 1.25rem;
  color: rgba(var(--v-theme-on-surface), 0.65);
}
.notice {
  font-family: Georgia, 'Noto Serif', 'Noto Serif SC', serif;
  font-size: 1.06rem;
  line-height: 1.7;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-left: 4px solid rgba(var(--v-theme-error), 0.7);
  border-radius: 4px;
  padding: 16px 20px;
  max-width: 760px;
}
</style>
