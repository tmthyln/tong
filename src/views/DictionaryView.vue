<script setup lang="ts">
// Dictionary: four ways to search CC-CEDICT.
//   Basic      single entries by Chinese, pinyin or English (with wildcards and filters)
//   Advanced   ranked sequences of words covering a phrase or sentence
//   Structure  single characters by parts, layout, strokes or radical
//   Meaning    entries for a described meaning, or near-synonyms of a word (AI + meaning index)
// The query lives in the URL (?mode=&q=…) so searches can be shared and revisited.
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { useRoute, useRouter, type LocationQuery } from 'vue-router'
import { parseQuery } from '../../shared/dictionary/query'
import QueryUnderstanding from '../components/dictionary/QueryUnderstanding.vue'
import SyntaxHelp from '../components/dictionary/SyntaxHelp.vue'
import BasicResults from '../components/dictionary/BasicResults.vue'
import SequenceResults from '../components/dictionary/SequenceResults.vue'
import StructurePanel, { type StructureState } from '../components/dictionary/StructurePanel.vue'
import MeaningResults from '../components/dictionary/MeaningResults.vue'
import type { BasicSearchResponse, SequenceResponse, DictionaryStats, MeaningResponse, MeaningKind } from '../types/dictionary'

type Mode = 'basic' | 'advanced' | 'structure' | 'meaning'
const MODE_VALUES = ['basic', 'advanced', 'structure', 'meaning'] as const
const MEANING_KINDS: Array<{ value: MeaningKind; label: string }> = [
  { value: 'any', label: 'All' },
  { value: 'char', label: 'Characters' },
  { value: 'word', label: 'Words' },
  { value: 'idiom', label: 'Idioms' },
]

const route = useRoute()
const router = useRouter()

const MODES: Array<{ value: Mode; label: string; icon: string; blurb: string }> = [
  { value: 'basic', label: 'Basic', icon: 'mdi-magnify', blurb: 'Look up a word by Chinese, pinyin or English.' },
  { value: 'advanced', label: 'Advanced', icon: 'mdi-text-search-variant', blurb: 'Split a phrase or sentence into dictionary words — Chinese, pinyin, English or a mix.' },
  { value: 'structure', label: 'Structure', icon: 'mdi-shape-outline', blurb: 'Find a single character by its parts, layout, strokes or radical.' },
  { value: 'meaning', label: 'Meaning', icon: 'mdi-lightbulb-on-outline', blurb: 'Describe what you mean in English or Chinese — or enter a word to find similar ones.' },
]

const PLACEHOLDER: Record<'basic' | 'advanced' | 'meaning', string> = {
  basic: '水 · shui3 · water · 水* · ?3?4',
  advanced: '我去图书馆 · woaini · 喝[water]',
  meaning: 'afraid of his wife · cheerful · 高兴',
}

// ── State (initialised from the URL) ─────────────────────────────────────────
const q0 = route.query
const str = (v: LocationQuery[string] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ''
const mode = ref<Mode>(MODE_VALUES.find((m) => m === str(q0.mode)) ?? 'basic')
const query = ref(str(q0.q))
const parseKind = (v: string): MeaningKind => MEANING_KINDS.find((k) => k.value === v)?.value ?? 'any'
const meaningKind = ref<MeaningKind>(parseKind(str(q0.k)))
const meaningNames = ref(str(q0.n) === '1')
const structure = ref<StructureState>({
  components: str(q0.c),
  pattern: str(q0.p),
  mode: str(q0.m) === 'contains' ? 'contains' : 'exact',
  strokes: str(q0.s),
  radical: Number(str(q0.r)) || null,
  variants: str(q0.v) !== '0',
  all: str(q0.all) === '1',
})
const showHelp = ref(false)

/** Modes whose query is parsed by the shared query language. */
const textMode = computed<'basic' | 'advanced' | null>(() => (mode.value === 'basic' || mode.value === 'advanced' ? mode.value : null))
/** Modes with a search box. */
const searchMode = computed<'basic' | 'advanced' | 'meaning' | null>(() => (mode.value === 'structure' ? null : mode.value))
const parsed = computed(() => parseQuery(query.value, textMode.value ?? 'basic'))

// Keep the URL in step: typing replaces the history entry; deliberate jumps
// (a tab, a cross-reference, "Words with …", an example) push one, so Back returns.
let pushNext = false
function navigate(fn: () => void) {
  pushNext = true
  fn()
}

function urlQuery(): Record<string, string> {
  const next: Record<string, string> = { mode: mode.value }
  if (query.value.trim()) next.q = query.value
  if (mode.value === 'structure') {
    const s = structure.value
    if (s.components) next.c = s.components
    if (s.pattern) next.p = s.pattern
    if (s.pattern && s.mode === 'contains') next.m = 'contains'
    if (s.strokes) next.s = s.strokes
    if (s.radical) next.r = String(s.radical)
    if (!s.variants) next.v = '0'
    if (s.all) next.all = '1'
  }
  if (mode.value === 'meaning') {
    if (meaningKind.value !== 'any') next.k = meaningKind.value
    if (meaningNames.value) next.n = '1'
  }
  return next
}

watch([mode, query, structure, meaningKind, meaningNames], () => {
  const next = urlQuery()
  if (JSON.stringify(next) === JSON.stringify(route.query)) return
  if (pushNext) router.push({ query: next })
  else router.replace({ query: next })
  pushNext = false
}, { deep: true })

// Back / forward: restore the state the URL describes.
watch(() => route.query, (q) => {
  if (JSON.stringify(q) === JSON.stringify(urlQuery())) return
  mode.value = MODE_VALUES.find((m) => m === str(q.mode)) ?? 'basic'
  query.value = str(q.q)
  meaningKind.value = parseKind(str(q.k))
  meaningNames.value = str(q.n) === '1'
  structure.value = {
    components: str(q.c), pattern: str(q.p), mode: str(q.m) === 'contains' ? 'contains' : 'exact',
    strokes: str(q.s), radical: Number(str(q.r)) || null, variants: str(q.v) !== '0', all: str(q.all) === '1',
  }
})

// ── Text search (basic / advanced) ────────────────────────────────────────────
const basic = ref<BasicSearchResponse | null>(null)
const advanced = ref<SequenceResponse | null>(null)
const meaning = ref<MeaningResponse | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)
const basicLimit = ref(50)
let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0

function schedule(delay = 250) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(runText, delay)
}

async function runText() {
  const m = searchMode.value
  const q = query.value.trim()
  if (!m) return
  if (!q || (m !== 'meaning' && parsed.value.errors.length)) {
    seq++
    basic.value = null
    advanced.value = null
    meaning.value = null
    error.value = null
    loading.value = false
    return
  }
  const my = ++seq
  loading.value = true
  error.value = null
  try {
    if (m === 'basic') {
      const res = await fetch(`/api/dictionary/search?limit=${basicLimit.value}&q=${encodeURIComponent(q)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as BasicSearchResponse
      if (my === seq) basic.value = data
    } else if (m === 'meaning') {
      const params = new URLSearchParams({ q })
      if (meaningKind.value !== 'any') params.set('kind', meaningKind.value)
      if (meaningNames.value) params.set('names', '1')
      const res = await fetch(`/api/dictionary/meaning?${params}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as MeaningResponse
      if (my === seq) meaning.value = data
    } else {
      const res = await fetch(`/api/dictionary/segment?limit=12&q=${encodeURIComponent(q)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as SequenceResponse
      if (my === seq) advanced.value = data
    }
  } catch (e) {
    if (my === seq) error.value = e instanceof Error ? e.message : 'Search failed'
  } finally {
    if (my === seq) { loading.value = false; loadingMore.value = false }
  }
}

// Meaning search — and Advanced with a description slot ("[afraid of his wife]") —
// calls an AI model: wait for a real pause in typing.
const DESCRIPTION_SLOT = /\[[^\]]*\S\s+\S+\s+\S/
watch(query, (q) => {
  basicLimit.value = 50
  schedule(mode.value === 'meaning' || (mode.value === 'advanced' && DESCRIPTION_SLOT.test(q)) ? 700 : 250)
})
watch([meaningKind, meaningNames], () => { if (mode.value === 'meaning') schedule(0) })
watch(mode, (m) => {
  basic.value = null
  advanced.value = null
  meaning.value = null
  error.value = null
  if (m !== 'structure') schedule(0)
})

function showMore() {
  basicLimit.value = 200
  loadingMore.value = true
  schedule(0)
}

function lookup(text: string) {
  navigate(() => { mode.value = 'basic'; query.value = text })
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function tryExample(q: string) {
  navigate(() => { query.value = q })
  showHelp.value = false
}

function setMode(m: Mode) {
  if (m !== mode.value) navigate(() => { mode.value = m })
}

/** Basic → Meaning, carrying the English reading over (without en:, quotes or def: syntax). */
function searchByMeaning() {
  const text = parsed.value.english ?? query.value.replace(/^\s*(en|py):/i, '').replace(/["“”\[\]［］]/g, '').trim()
  navigate(() => { mode.value = 'meaning'; query.value = text })
}
const hasEnglishReading = computed(() => textMode.value === 'basic' && !!parsed.value.english)
/** Basic found nothing: offer the Meaning tab for English and for Chinese (read as a description there). */
const offerMeaning = computed(() => hasEnglishReading.value || (textMode.value === 'basic' && parsed.value.hasHanzi))

// Focus the search box when switching to a text mode.
const field = ref<{ focus: () => void } | null>(null)
watch(mode, (m) => { if (m !== 'structure') nextTick(() => field.value?.focus()) })

const basicEmpty = computed(() => !!basic.value && basic.value.groups.every((g) => !g.results.length))
const advancedEmpty = computed(() => !!advanced.value && !advanced.value.segmentations.length)
const meaningEmpty = computed(() => !!meaning.value && !meaning.value.results.length)
const multiPosition = computed(() => (parsed.value.patterns[0]?.filter((t) => t.kind !== 'star').length ?? 0) > 1)

// ── Data status ───────────────────────────────────────────────────────────────
const stats = ref<DictionaryStats | null>(null)
onMounted(async () => {
  if (searchMode.value && query.value.trim()) schedule(0)
  try {
    const res = await fetch('/api/dictionary/stats')
    if (res.ok) stats.value = await res.json() as DictionaryStats
  } catch { /* hints are optional */ }
})
</script>

<template>
  <div class="w-100 pa-4 d-flex flex-column align-center">
    <div class="dict-page">
      <h1 class="text-h4 mb-4">Dictionary</h1>

      <v-alert v-if="stats && !stats.entries" type="warning" variant="tonal" density="compact" class="mb-3">
        The dictionary is empty. Load CC-CEDICT under <router-link to="/settings">Settings → Dictionary</router-link>.
      </v-alert>
      <v-alert v-else-if="stats && !stats.wordFrequencies && mode !== 'structure'" type="info" variant="tonal" density="compact" class="mb-3">
        Results aren't ranked by how common words are yet. Load frequencies under
        <router-link to="/settings">Settings → Character Structure</router-link>.
      </v-alert>

      <v-tabs :model-value="mode" density="compact" color="primary" class="mb-1" show-arrows @update:model-value="setMode($event as Mode)">
        <v-tab v-for="m in MODES" :key="m.value" :value="m.value" :prepend-icon="m.icon">{{ m.label }}</v-tab>
      </v-tabs>
      <div class="text-body-2 text-medium-emphasis mb-3 pl-1">{{ MODES.find((m) => m.value === mode)?.blurb }}</div>

      <!-- ── Basic / Advanced / Meaning ───────────────────────────────────── -->
      <template v-if="searchMode">
        <v-text-field
          ref="field"
          v-model="query"
          variant="outlined"
          density="comfortable"
          :placeholder="PLACEHOLDER[searchMode]"
          prepend-inner-icon="mdi-magnify"
          clearable
          autofocus
          hide-details
          class="mb-2 query-field"
          spellcheck="false"
          autocomplete="off"
          @keydown.enter="schedule(0)"
          @click:clear="query = ''"
        >
          <template #append-inner>
            <v-progress-circular v-if="loading" indeterminate size="18" width="2" class="mr-1" />
            <v-btn
              :icon="showHelp ? 'mdi-help-circle' : 'mdi-help-circle-outline'"
              :color="showHelp ? 'primary' : undefined"
              variant="text"
              size="small"
              density="compact"
              :aria-label="searchMode === 'meaning' ? 'Examples' : 'Search syntax'"
              @click="showHelp = !showHelp"
            />
          </template>
        </v-text-field>

        <QueryUnderstanding v-if="textMode && query.trim()" :parsed="parsed" class="mb-3" />

        <div v-if="searchMode === 'meaning'" class="d-flex flex-wrap align-center ga-2 mb-3">
          <v-chip
            v-for="k in MEANING_KINDS"
            :key="k.value"
            size="small"
            label
            :variant="meaningKind === k.value ? 'flat' : 'outlined'"
            :color="meaningKind === k.value ? 'primary' : undefined"
            role="button"
            :aria-pressed="meaningKind === k.value"
            @click="meaningKind = k.value"
          >
            {{ k.label }}
          </v-chip>
          <v-chip
            v-if="meaningKind === 'any'"
            size="small"
            label
            :variant="meaningNames ? 'flat' : 'outlined'"
            :color="meaningNames ? 'primary' : undefined"
            :prepend-icon="meaningNames ? 'mdi-check' : undefined"
            role="button"
            :aria-pressed="meaningNames"
            @click="meaningNames = !meaningNames"
          >
            Include names
          </v-chip>
        </div>

        <v-expand-transition>
          <SyntaxHelp v-if="showHelp || !query.trim()" :mode="searchMode" @try="tryExample" />
        </v-expand-transition>

        <v-alert v-if="error" type="error" variant="tonal" class="mb-4" :text="error" />

        <!-- Basic -->
        <template v-else-if="textMode === 'basic' && basic">
          <div v-if="basicEmpty" class="text-center py-8 text-medium-emphasis">
            <v-icon icon="mdi-magnify-remove-outline" size="44" class="mb-2 text-disabled" />
            <div class="text-body-1 mb-2">No single entry matches.</div>
            <div v-if="offerMeaning" class="text-body-2 mb-2">
              Describe it in other words —
              <v-btn variant="tonal" size="small" color="primary" class="ml-1" prepend-icon="mdi-lightbulb-on-outline" @click="searchByMeaning">search by meaning</v-btn>
            </div>
            <div v-if="multiPosition" class="text-body-2">
              It may be several words —
              <v-btn variant="tonal" size="small" color="primary" class="ml-1" @click="setMode('advanced')">split it with Advanced</v-btn>
            </div>
            <div v-else-if="!offerMeaning" class="text-body-2">Check the spelling, or open the <a class="link" @click="showHelp = true">syntax guide</a>.</div>
          </div>
          <BasicResults v-else :class="{ stale: loading && !loadingMore }" :groups="basic.groups" :query="query" :english-term="parsed.english" :loading-more="loadingMore" @lookup="lookup" @more="showMore" @meaning="searchByMeaning" />
        </template>

        <!-- Advanced -->
        <template v-else-if="textMode === 'advanced' && advanced">
          <div v-if="advancedEmpty" class="text-center py-8 text-medium-emphasis">
            <v-icon icon="mdi-magnify-remove-outline" size="44" class="mb-2 text-disabled" />
            <div class="text-body-1">No dictionary words found in this text.</div>
          </div>
          <SequenceResults v-else :segmentations="advanced.segmentations" :query="advanced.query" @lookup="lookup" />
        </template>

        <!-- Meaning -->
        <template v-else-if="searchMode === 'meaning' && (meaning || loading)">
          <div v-if="loading" class="d-flex align-center ga-2 mb-2 text-caption text-medium-emphasis" role="status">
            <v-progress-linear indeterminate color="primary" height="2" class="flex-grow-1" />
            <span class="text-no-wrap">Asking the AI…</span>
          </div>
          <template v-if="meaning">
            <v-alert v-if="meaning.error" type="warning" variant="tonal" class="mb-4" :text="meaning.error" />
            <div v-if="meaningEmpty && !meaning.error" class="text-center py-8 text-medium-emphasis" :class="{ stale: loading }">
              <v-icon icon="mdi-magnify-remove-outline" size="44" class="mb-2 text-disabled" />
              <div class="text-body-1 mb-2">Nothing close in meaning.</div>
              <div class="text-body-2">Try describing it differently<template v-if="meaningKind !== 'any'">, or show <a class="link" @click="meaningKind = 'any'">all kinds</a></template>.</div>
            </div>
            <MeaningResults
              v-else-if="!meaningEmpty"
              :class="{ stale: loading }"
              :response="meaning"
              :query="query.trim()"
              @lookup="lookup"
              @include-names="meaningNames = true"
            />
          </template>
        </template>
      </template>

      <!-- ── Structure ────────────────────────────────────────────────────── -->
      <StructurePanel v-else v-model="structure" @lookup="lookup" />
    </div>
  </div>
</template>

<style>
/* A real CJK face where available (the browser fallback can mix weights). */
.dict-page :lang(zh) {
  font-family: 'Noto Sans SC', 'Noto Sans CJK SC', 'Source Han Sans SC', 'PingFang SC', 'Microsoft YaHei', 'Hiragino Sans GB', sans-serif;
}
</style>

<style scoped>
.dict-page { width: 100%; max-width: 820px; }
.query-field :deep(input) { font-size: 1.15rem; }
.link { cursor: pointer; color: rgb(var(--v-theme-primary)); }
/* Results being replaced by a search in flight. */
.stale { opacity: 0.5; transition: opacity 0.15s; }
</style>
