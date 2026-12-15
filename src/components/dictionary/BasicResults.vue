<script setup lang="ts">
// Basic search results: one section per reading of the query (Chinese / pinyin /
// English), each split into match tiers (exact, starts with, contains). English
// readings offer a jump to the Meaning tab; when nothing matched, the server's
// "close in meaning" group stands in.
import { computed, ref, watch } from 'vue'
import DictEntryCard from './DictEntryCard.vue'
import type { DictEntry, SearchGroup } from '../../types/dictionary'

const props = defineProps<{
  groups: SearchGroup[]
  query: string
  loadingMore: boolean
  /** The query's English reading (without en:, quotes or def:), for messages. */
  englishTerm?: string | null
}>()
const emit = defineEmits<{ lookup: [text: string]; more: []; meaning: [] }>()

const GROUP_LABEL: Record<SearchGroup['kind'], string> = {
  hanzi: 'Chinese',
  pinyin: 'Pinyin',
  english: 'English meaning',
  meaning: 'Similar meaning',
}

const TIER_LABEL: Record<NonNullable<DictEntry['match']>, string> = {
  exact: 'Exact match',
  prefix: 'Starting with',
  contains: 'Containing',
  definition: '',
  meaning: '',
}

const english = computed(() => props.groups.find((g) => g.kind === 'english' || g.kind === 'meaning'))
/** Few English matches, or only "close in meaning" ones: make the Meaning tab prominent. */
const meaningProminent = computed(() => !!english.value && (english.value.kind === 'meaning' || english.value.results.length < 3))

const sections = computed(() =>
  props.groups.map((g) => {
    const tiers: Array<{ tier: NonNullable<DictEntry['match']>; entries: DictEntry[] }> = []
    for (const e of g.results) {
      const tier = e.match ?? 'exact'
      const last = tiers.at(-1)
      if (last?.tier === tier) last.entries.push(e)
      else tiers.push({ tier, entries: [e] })
    }
    return { ...g, tiers }
  }),
)

const anyMore = computed(() => visibleSections.value.some((g) => g.hasMore))
const showGroupHeaders = computed(() => props.groups.length > 1)

// With several readings (pinyin + English), chips at the top show them all and filter.
const only = ref<SearchGroup['kind'] | null>(null)
watch(() => props.groups.map((g) => g.kind).join(), () => { only.value = null })
const visibleSections = computed(() => sections.value.filter((g) => !only.value || g.kind === only.value))
</script>

<template>
  <div>
    <div v-if="showGroupHeaders" class="d-flex flex-wrap align-center ga-2 mb-3">
      <span class="text-caption text-medium-emphasis">Show</span>
      <v-chip size="small" label :variant="only === null ? 'flat' : 'outlined'" :color="only === null ? 'primary' : undefined" @click="only = null">All</v-chip>
      <v-chip
        v-for="g in sections"
        :key="g.kind"
        size="small"
        label
        :variant="only === g.kind ? 'flat' : 'outlined'"
        :color="only === g.kind ? 'primary' : undefined"
        @click="only = only === g.kind ? null : g.kind"
      >
        {{ GROUP_LABEL[g.kind] }} <span class="ml-1 opacity-70">{{ g.results.length }}{{ g.hasMore ? '+' : '' }}</span>
      </v-chip>
    </div>
    <div v-if="english && english.kind === 'meaning'" class="text-body-2 text-medium-emphasis mb-3">
      No definition contains “{{ englishTerm ?? query.trim() }}”. Entries close in meaning:
    </div>
    <section v-for="g in visibleSections" :key="g.kind" class="mb-6">
      <div v-if="showGroupHeaders && !only" class="d-flex align-center ga-2 mb-2">
        <span class="text-subtitle-2">{{ GROUP_LABEL[g.kind] }}</span>
        <span class="text-caption text-medium-emphasis">{{ g.results.length }}{{ g.hasMore ? '+' : '' }}</span>
        <v-divider />
      </div>
      <div v-if="g.kind === 'english' || g.kind === 'meaning'" class="d-flex justify-end mb-1 meaning-link">
        <v-btn
          :variant="meaningProminent ? 'tonal' : 'text'"
          :color="meaningProminent ? 'primary' : undefined"
          size="small"
          prepend-icon="mdi-lightbulb-on-outline"
          append-icon="mdi-arrow-right"
          @click="emit('meaning')"
        >
          Search by meaning
        </v-btn>
      </div>
      <template v-for="t in g.tiers" :key="t.tier">
        <div v-if="TIER_LABEL[t.tier] && (g.tiers.length > 1 || t.tier !== 'exact')" class="tier-label text-caption text-medium-emphasis">
          {{ TIER_LABEL[t.tier] }}<template v-if="t.tier !== 'exact'"> “{{ query.trim() }}”</template>
        </div>
        <DictEntryCard
          v-for="e in t.entries"
          :key="e.id"
          :entry="e"
          :query-text="query.trim()"
          class="mb-2"
          @lookup="emit('lookup', $event)"
        />
      </template>
    </section>
    <div v-if="anyMore" class="d-flex justify-center mb-6">
      <v-btn variant="tonal" :loading="loadingMore" prepend-icon="mdi-chevron-down" @click="emit('more')">Show more</v-btn>
    </div>
  </div>
</template>

<style scoped>
.tier-label { margin: 10px 0 6px 2px; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
</style>
