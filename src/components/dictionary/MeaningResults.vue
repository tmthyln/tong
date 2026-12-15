<script setup lang="ts">
// Search-by-meaning results: AI suggestions found in CC-CEDICT first, then
// related entries from the meaning index; in "similar" mode the word itself on top.
import { computed } from 'vue'
import DictEntryCard from './DictEntryCard.vue'
import type { MeaningResponse, MeaningResult } from '../../types/dictionary'

const props = defineProps<{ response: MeaningResponse; query: string }>()
const emit = defineEmits<{ lookup: [text: string] }>()

const own = computed(() => props.response.results.filter((r) => r.source === 'query'))
const ai = computed(() => props.response.results.filter((r) => r.source === 'ai'))
const related = computed(() => props.response.results.filter((r) => r.source === 'related'))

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

    <template v-if="ai.length">
      <div v-if="own.length" class="section-label text-caption text-medium-emphasis">Near-synonyms</div>
      <DictEntryCard v-for="e in ai" :key="key(e)" :entry="e" :query-text="query" class="mb-2" @lookup="emit('lookup', $event)" />
    </template>

    <template v-if="related.length">
      <div class="section-label text-caption text-medium-emphasis d-flex align-center ga-2">
        Related <v-divider />
      </div>
      <DictEntryCard v-for="e in related" :key="key(e)" :entry="e" :query-text="query" dense class="mb-1 related" @lookup="emit('lookup', $event)" />
    </template>

    <div v-if="ai.length || related.length" class="text-caption text-medium-emphasis mt-4 mb-6">
      <v-icon icon="mdi-creation-outline" size="14" class="mr-1" />
      Suggested by an AI model and checked against CC-CEDICT; related entries come from the meaning index.
    </div>
  </div>
</template>

<style scoped>
.section-label { margin: 12px 0 6px 2px; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
.own { background: rgba(var(--v-theme-primary), 0.05); }
.related { border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 0; }
</style>
