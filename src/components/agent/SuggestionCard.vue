<script setup lang="ts">
import { computed, ref } from 'vue'
import { diffWords } from 'diff'
import { useRoute } from 'vue-router'
import { useTranslationAgent } from '@/composables/useTranslationAgent'
import type { Suggestion } from '@/types/agent'

const props = defineProps<{
  suggestion: Suggestion
  /** The chunk's draft on screen (inline cards): the proposal is shown as changes to it. */
  currentDraft?: string | null
  /** Show where the suggestion applies, with a link to it (the panel lists every document's suggestions). */
  showLocation?: boolean
}>()

const { resolveSuggestion } = useTranslationAgent()
const route = useRoute()

const busy = ref(false)
const error = ref<string | null>(null)
// Editable copy for translation suggestions.
const editedTranslation = ref(
  props.suggestion.payload.kind === 'translation' ? props.suggestion.payload.translation : '',
)
const editing = ref(false)
const answer = ref('')

async function run(action: 'accept' | 'dismiss' | 'answer', payload?: { translation?: string; answer?: string }) {
  busy.value = true
  error.value = null
  const r = await resolveSuggestion(props.suggestion.id, action, payload)
  busy.value = false
  if (!r) error.value = 'The agent is not reachable. Try again in a moment.'
  else if (!r.ok) error.value = r.error
}

const accept = () =>
  run('accept', props.suggestion.payload.kind === 'translation' ? { translation: editedTranslation.value } : undefined)
const dismiss = () => run('dismiss')
const answerQuestion = (text: string) => run('answer', { answer: text })

/** A proposal much shorter than the draft it replaces is usually a phrase, not a translation of the passage. */
const muchShorter = computed(() => {
  const base = props.currentDraft?.trim() ?? ''
  return base.length >= 40 && editedTranslation.value.trim().length < base.length * 0.5
})

/**
 * The proposal as word changes to the current draft (removed / added / kept runs) — not when it replaces nearly all of
 * it: a wall of struck-through text would bury the proposal (the warning says what accepting does).
 */
const diff = computed(() => {
  const base = props.currentDraft?.trim()
  if (props.suggestion.payload.kind !== 'translation' || !base || muchShorter.value) return null
  return diffWords(base, editedTranslation.value).map((c) => ({ text: c.value, type: c.added ? 'added' : c.removed ? 'removed' : 'same' }))
})


const location = computed(() => {
  const s = props.suggestion
  if (s.documentId == null) return null
  const here = route.name === 'document' || route.path.startsWith('/document/')
    ? Number(route.params.id) === s.documentId : false
  return {
    to: s.chunkId != null ? `/document/${s.documentId}?chunk=${s.chunkId}` : `/document/${s.documentId}`,
    label: here ? (s.chunkId != null ? 'Show passage' : 'This document') : `Document ${s.documentId}`,
  }
})

const KIND_META: Record<Suggestion['kind'], { icon: string; label: string; color: string; accept: string }> = {
  translation: { icon: 'mdi-translate', label: 'Suggested new draft', color: 'primary', accept: 'Replace draft' },
  'entity-create': { icon: 'mdi-plus-circle-outline', label: 'New entity', color: 'success', accept: 'Create entity' },
  'entity-delete': { icon: 'mdi-delete-outline', label: 'Delete entity', color: 'error', accept: 'Delete entity' },
  question: { icon: 'mdi-help-circle-outline', label: 'Question', color: 'info', accept: '' },
}
</script>

<template>
  <v-card variant="tonal" :color="KIND_META[suggestion.kind].color" class="mb-2 suggestion-card" density="compact">
    <v-card-text class="py-2">
      <div class="d-flex align-center ga-1 mb-1">
        <v-icon size="small">{{ KIND_META[suggestion.kind].icon }}</v-icon>
        <span class="text-caption font-weight-medium">{{ KIND_META[suggestion.kind].label }}</span>
        <span class="text-caption text-medium-emphasis">from the translation agent</span>
        <v-spacer />
        <router-link v-if="showLocation && location" :to="location.to" class="text-caption suggestion-location">
          {{ location.label }} <v-icon size="x-small" icon="mdi-arrow-right" />
        </router-link>
      </div>

      <!-- Translation -->
      <template v-if="suggestion.payload.kind === 'translation'">
        <div v-if="suggestion.payload.rationale" class="text-body-2 mb-1">{{ suggestion.payload.rationale }}</div>
        <v-alert v-if="muchShorter" type="warning" variant="tonal" density="compact" class="text-body-2 my-1">
          <span class="text-high-emphasis">Much shorter than the current draft: accepting replaces the whole passage's draft with this text.</span>
        </v-alert>
        <v-textarea
          v-if="editing"
          v-model="editedTranslation"
          variant="outlined"
          density="compact"
          auto-grow
          rows="2"
          hide-details
          autofocus
          label="Edit before accepting"
        />
        <div v-else class="suggestion-text" role="group" :aria-label="diff ? 'Changes to the current draft' : 'Suggested draft'">
          <template v-if="diff">
            <span v-for="(part, k) in diff" :key="k" :class="`diff-${part.type}`">{{ part.text }}</span>
          </template>
          <template v-else>{{ editedTranslation }}</template>
        </div>
        <div v-if="diff && !editing" class="text-caption text-medium-emphasis mt-1">
          <span class="diff-removed">struck through</span>: removed from the current draft · <span class="diff-added">highlighted</span>: added
        </div>
      </template>

      <!-- Entity create -->
      <template v-else-if="suggestion.payload.kind === 'entity-create'">
        <div>
          Create <strong>{{ suggestion.payload.entityType }}</strong> entity
          “<strong>{{ suggestion.payload.text }}</strong>”
        </div>
        <div v-if="suggestion.payload.rationale" class="text-caption text-medium-emphasis mt-1">
          {{ suggestion.payload.rationale }}
        </div>
      </template>

      <!-- Entity delete -->
      <template v-else-if="suggestion.payload.kind === 'entity-delete'">
        <div>Delete entity <strong>{{ suggestion.payload.label ?? suggestion.payload.entityId }}</strong> and all its mentions</div>
        <div v-if="suggestion.payload.rationale" class="text-caption text-medium-emphasis mt-1">
          {{ suggestion.payload.rationale }}
        </div>
      </template>

      <!-- Question -->
      <template v-else>
        <div class="mb-1">{{ suggestion.payload.question }}</div>
        <div v-if="suggestion.payload.options?.length" class="d-flex flex-wrap ga-1">
          <v-btn
            v-for="opt in suggestion.payload.options"
            :key="opt"
            size="x-small"
            variant="outlined"
            :disabled="busy"
            @click="answerQuestion(opt)"
          >{{ opt }}</v-btn>
        </div>
        <div v-else class="d-flex ga-1 mt-1">
          <v-text-field
            v-model="answer"
            density="compact"
            variant="outlined"
            hide-details
            placeholder="Your answer"
            @keyup.enter="answer && answerQuestion(answer)"
          />
          <v-btn size="small" :disabled="busy || !answer" @click="answerQuestion(answer)">Send</v-btn>
        </div>
      </template>

      <div v-if="error" class="text-caption text-error mt-1" role="alert">{{ error }}</div>
    </v-card-text>

    <v-card-actions class="py-1">
      <v-btn
        v-if="suggestion.payload.kind === 'translation'"
        size="small"
        variant="text"
        :prepend-icon="editing ? 'mdi-file-compare' : 'mdi-pencil-outline'"
        @click="editing = !editing"
      >{{ editing ? 'Show changes' : 'Edit' }}</v-btn>
      <v-spacer />
      <v-btn size="small" variant="text" :disabled="busy" @click="dismiss">Dismiss</v-btn>
      <v-btn
        v-if="suggestion.payload.kind !== 'question'"
        size="small"
        variant="flat"
        :loading="busy"
        @click="accept"
      >{{ KIND_META[suggestion.kind].accept }}</v-btn>
    </v-card-actions>
  </v-card>
</template>

<style scoped>
.suggestion-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 0.95rem;
  line-height: 1.55;
  padding: 6px 8px;
  border-radius: 4px;
  background: rgba(var(--v-theme-surface), 0.6);
  color: rgb(var(--v-theme-on-surface));
  max-height: 320px;
  overflow-y: auto;
}

.diff-removed {
  background: rgba(239, 68, 68, 0.18);
  text-decoration: line-through;
  color: rgba(var(--v-theme-on-surface), 0.65);
}

.diff-added {
  background: rgba(34, 197, 94, 0.22);
}

.suggestion-location {
  color: inherit;
}
</style>
