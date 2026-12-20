<script setup lang="ts">
import { computed } from 'vue'
import { useTranslationAgent } from '@/composables/useTranslationAgent'
import SuggestionCard from './SuggestionCard.vue'

// Renders the agent's high-priority (surface === 'inline') pending suggestions
// anchored to a specific chunk, shown inline in the reader next to that chunk.
const props = defineProps<{
  chunkId: number
  /** The chunk's draft on screen: translation suggestions show their changes to it. */
  currentDraft?: string | null
  /** Translation suggestions only where drafts are shown (translation mode); the panel lists them all. */
  showTranslations?: boolean
}>()

const { state } = useTranslationAgent()

const inline = computed(() =>
  (state.value?.suggestions ?? []).filter(
    (s) => s.status === 'pending' && s.surface === 'inline' && s.chunkId === props.chunkId
      && (props.showTranslations || s.kind !== 'translation'),
  ),
)
</script>

<template>
  <div v-if="inline.length" class="inline-suggestions">
    <SuggestionCard v-for="s in inline" :key="s.id" :suggestion="s" :current-draft="currentDraft" />
  </div>
</template>

<style scoped>
.inline-suggestions {
  margin: 8px 0;
}
</style>
