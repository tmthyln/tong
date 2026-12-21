<script setup lang="ts">
/**
 * The margin card of an agent suggestion shown as tracked changes in the editor: why, how many changes are left,
 * accept or reject them all, and the conversation with the agent about it.
 */
import { computed, ref } from 'vue'
import type { Proposal } from '@/composables/useProposals'

const props = defineProps<{
  proposal: Proposal
  /** Collapsed to one line (the passage is not the one being worked on). */
  compact: boolean
  busy: boolean
  replying: boolean
  error: string | null
  canEdit: boolean
}>()

const emit = defineEmits<{
  acceptAll: []
  rejectAll: []
  reply: [text: string, done: (ok: boolean) => void]
  open: []
  hover: [on: boolean]
}>()

const draft = ref('')
const n = computed(() => props.proposal.hunks.length)
const messages = computed(() => props.proposal.suggestion?.messages ?? [])
const isMerge = computed(() => props.proposal.source === 'merge')
const icon = computed(() => (isMerge.value ? 'mdi-source-merge' : 'mdi-robot-outline'))

function send() {
  const text = draft.value.trim()
  if (!text) return
  emit('reply', text, (ok) => { if (ok) draft.value = '' })
}
</script>

<template>
  <div
    class="proposal-card"
    :class="{ 'proposal-card--compact': compact }"
    role="group"
    :aria-label="`${proposal.label}: ${n} change${n === 1 ? '' : 's'}`"
    @mouseenter="emit('hover', true)"
    @mouseleave="emit('hover', false)"
  >
    <button v-if="compact" type="button" class="proposal-card-head proposal-card-head--button" @click="emit('open')">
      <v-icon size="14" :icon="icon" />
      <span>{{ isMerge ? proposal.label : 'Agent' }}: {{ proposal.replacesMost ? 'replace passage' : `${n} change${n === 1 ? '' : 's'}` }}</span>
      <v-icon size="14" icon="mdi-chevron-down" class="ml-auto" />
    </button>
    <template v-else>
      <div class="proposal-card-head">
        <v-icon size="14" :icon="icon" />
        <span>{{ proposal.label }} · {{ proposal.replacesMost ? 'new passage' : `${n} change${n === 1 ? '' : 's'}` }}</span>
      </div>
      <p v-if="proposal.rationale" class="proposal-card-rationale">{{ proposal.rationale }}</p>
      <div v-if="proposal.replacesMost" class="proposal-card-warning" role="note">
        Much shorter than the passage: accepting replaces all of it with “{{ proposal.proposed.slice(0, 120) }}{{ proposal.proposed.length > 120 ? '…' : '' }}”.
      </div>
      <div v-else-if="!proposal.inline" class="proposal-card-note">
        Another suggestion for this passage is shown in the text.
        <button type="button" class="proposal-card-link" @click="emit('open')">Show this one</button>
      </div>
      <div v-if="canEdit" class="proposal-card-actions">
        <!-- replacing the whole passage with a cut-down text is rarely right: rejecting is the main action then -->
        <template v-if="proposal.replacesMost">
          <v-btn size="x-small" variant="tonal" :disabled="busy" @click="emit('rejectAll')">Reject</v-btn>
          <v-btn size="x-small" variant="text" :disabled="busy || !n" :loading="busy" @click="emit('acceptAll')">Replace passage</v-btn>
        </template>
        <template v-else>
          <v-btn size="x-small" variant="tonal" color="success" :disabled="busy || !n" :loading="busy" @click="emit('acceptAll')">Accept all</v-btn>
          <v-btn size="x-small" variant="text" :disabled="busy" @click="emit('rejectAll')">Reject all</v-btn>
        </template>
      </div>
      <div v-if="messages.length" class="proposal-card-thread" aria-label="Conversation with the agent">
        <div v-for="(m, k) in messages" :key="k" class="proposal-card-msg" :class="{ 'proposal-card-msg--agent': m.author.startsWith('ai:') }">
          <span class="proposal-card-who">{{ m.author.startsWith('ai:') ? 'Agent' : 'You' }}</span>
          {{ m.text }}
        </div>
      </div>
      <div v-if="canEdit && !isMerge" class="proposal-card-reply">
        <textarea
          v-model="draft"
          rows="1"
          class="proposal-card-input"
          placeholder="Reply to the agent…"
          aria-label="Reply to the agent about this suggestion"
          :disabled="replying"
          @keydown.enter.exact.prevent="send"
        />
        <v-btn size="x-small" variant="text" icon="mdi-send" :loading="replying" :disabled="!draft.trim()" title="Send" aria-label="Send reply" @click="send" />
      </div>
      <div v-if="error" class="text-error proposal-card-error" role="alert">{{ error }}</div>
    </template>
  </div>
</template>

<style scoped>
.proposal-card {
  width: 100%;
  border: 1px solid rgba(var(--v-theme-success), 0.45);
  border-left-width: 3px;
  border-radius: 6px;
  padding: 6px 8px;
  background: rgb(var(--v-theme-surface));
  font-size: 0.8rem;
  color: rgb(var(--v-theme-on-surface));
}
.proposal-card--compact {
  padding: 2px 6px;
}
.proposal-card-head {
  display: flex;
  align-items: center;
  gap: 4px;
  font-weight: 600;
  width: 100%;
}
.proposal-card-head--button {
  font-weight: 500;
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 2px 0;
  text-align: left;
}
.proposal-card-rationale {
  margin: 4px 0;
  color: rgba(var(--v-theme-on-surface), 0.75);
  line-height: 1.4;
}
.proposal-card-warning {
  margin: 4px 0;
  padding: 4px 6px;
  border-radius: 4px;
  background: rgba(var(--v-theme-warning), 0.15);
  line-height: 1.4;
}
.proposal-card-note {
  margin: 4px 0;
  color: rgba(var(--v-theme-on-surface), 0.7);
}
.proposal-card-link {
  background: none;
  border: none;
  padding: 0;
  color: rgb(var(--v-theme-primary));
  text-decoration: underline;
  cursor: pointer;
  font: inherit;
}
.proposal-card-actions {
  display: flex;
  gap: 4px;
  margin: 4px 0;
}
.proposal-card-thread {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 6px 0;
  max-height: 240px;
  overflow-y: auto;
}
.proposal-card-msg {
  line-height: 1.4;
}
.proposal-card-msg--agent {
  color: rgba(var(--v-theme-on-surface), 0.8);
}
.proposal-card-who {
  font-weight: 600;
  margin-right: 2px;
}
.proposal-card-reply {
  display: flex;
  align-items: flex-end;
  gap: 2px;
}
.proposal-card-input {
  flex: 1;
  resize: vertical;
  min-height: 26px;
  font: inherit;
  color: inherit;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 4px;
  padding: 2px 6px;
  background: transparent;
}
.proposal-card-error {
  font-size: 0.75rem;
}
</style>
