<script setup lang="ts">
// Search-by-meaning results: AI suggestions found in CC-CEDICT (and, for a short
// English query, entries CEDICT defines with it) first; then "Related" entries from
// the meaning index — less precise, so folded away when the main list is long
// enough. In "similar" mode the word itself is pinned on top.
import { computed, ref, watch } from 'vue'
import DictEntryCard from './DictEntryCard.vue'
import type { MeaningResponse, MeaningResult } from '../../types/dictionary'

const props = defineProps<{ response: MeaningResponse; query: string }>()
const emit = defineEmits<{ lookup: [text: string]; includeNames: [] }>()

const own = computed(() => props.response.results.filter((r) => r.source === 'query'))
const main = computed(() => props.response.results.filter((r) => r.source === 'ai' || r.source === 'definition'))
const related = computed(() => props.response.results.filter((r) => r.source === 'related'))

/** Related is open by default only when the main list is short (or the AI is unavailable). */
const relatedOpen = ref(false)
watch(() => props.response, () => { relatedOpen.value = main.value.length < 3 }, { immediate: true })

function key(r: MeaningResult) { return `${r.source}-${r.id}` }
</script>

<template>
  <div>
    <v-alert v-if="response.degraded && response.results.length" type="info" variant="tonal" density="compact" class="mb-3">
      AI suggestions are unavailable right now; showing related entries from the meaning index only.
    </v-alert>

    <template v-if="own.length">
      <div class="section-label text-caption text-medium-emphasis">Similar to</div>
      <DictEntryCard v-for="e in own" :key="key(e)" :entry="e" :query-text="query" no-similar class="mb-2 own" @lookup="emit('lookup', $event)" />
    </template>

    <template v-if="main.length">
      <div v-if="own.length" class="section-label text-caption text-medium-emphasis">Near-synonyms</div>
      <DictEntryCard v-for="e in main" :key="key(e)" :entry="e" :query-text="query" class="mb-2" @lookup="emit('lookup', $event)" />
    </template>

    <div v-if="response.hiddenNames" class="text-body-2 text-medium-emphasis mb-3">
      {{ response.hiddenNames === 1 ? '1 name' : `${response.hiddenNames} names` }} hidden —
      <a class="link" href="#" @click.prevent="emit('includeNames')">include names</a>
    </div>

    <template v-if="related.length">
      <button type="button" class="related-toggle section-label text-caption text-medium-emphasis" :aria-expanded="relatedOpen" @click="relatedOpen = !relatedOpen">
        <v-icon size="14" :icon="relatedOpen ? 'mdi-chevron-down' : 'mdi-chevron-right'" />
        Related ({{ related.length }})
        <span class="related-note">from the meaning index — less precise</span>
      </button>
      <template v-if="relatedOpen">
        <DictEntryCard v-for="e in related" :key="key(e)" :entry="e" :query-text="query" dense class="mb-1 related" @lookup="emit('lookup', $event)" />
      </template>
    </template>

    <div v-if="main.length || related.length" class="text-caption text-medium-emphasis mt-4 mb-6">
      <v-icon icon="mdi-creation-outline" size="14" class="mr-1" />
      Suggested by an AI model and checked against CC-CEDICT; related entries come from the meaning index.
    </div>
  </div>
</template>

<style scoped>
.section-label { margin: 12px 0 6px 2px; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
.related-toggle { display: flex; align-items: center; gap: 4px; background: none; border: 0; padding: 0; cursor: pointer; }
.related-toggle:hover, .related-toggle:focus-visible { color: rgb(var(--v-theme-primary)); }
.related-note { text-transform: none; letter-spacing: 0; font-weight: 400; margin-left: 6px; opacity: 0.8; }
.own { background: rgba(var(--v-theme-primary), 0.05); }
.related { border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 0; }
.link { color: rgb(var(--v-theme-primary)); }
</style>
