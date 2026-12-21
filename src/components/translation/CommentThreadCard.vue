<script setup lang="ts">
/**
 * A comment thread's margin card: the commented text, the conversation, a reply box, Ask the agent, Resolve. Also the
 * card for writing a new comment (`isNew`: no thread yet, only the quote).
 */
import { computed, nextTick, onMounted, ref } from 'vue'
import type { CommentThread } from '@/composables/useCommentThreads'
import { translatorLabel } from '@/composables/useTranslation'

const props = defineProps<{
  thread?: CommentThread | null
  /** A new comment on this text (no thread yet). */
  quote?: string
  isNew?: boolean
  compact: boolean
  canEdit: boolean
  /** The agent can be asked (it works on the main stream only). */
  canAsk?: boolean
  me: string | null
  asking?: boolean
  error?: string | null
}>()

const emit = defineEmits<{
  submit: [text: string]
  cancel: []
  reply: [text: string]
  ask: []
  resolve: []
  open: []
  hover: [on: boolean]
}>()

const draft = ref('')
const input = ref<HTMLTextAreaElement | null>(null)
const quoteText = computed(() => props.thread?.quote ?? props.quote ?? '')
const messages = computed(() => props.thread?.messages ?? [])
const who = (author: string) => (author.startsWith('ai:') ? 'Agent' : translatorLabel(author, props.me) || 'Someone')

onMounted(async () => {
  if (props.isNew) {
    await nextTick()
    input.value?.focus()
  }
})

function send() {
  const text = draft.value.trim()
  if (!text) return
  if (props.isNew) emit('submit', text)
  else emit('reply', text)
  draft.value = ''
}
</script>

<template>
  <div
    class="comment-card"
    :class="{ 'comment-card--compact': compact }"
    role="group"
    :aria-label="isNew ? 'New comment' : `Comment on “${quoteText.slice(0, 40)}”`"
    @mouseenter="emit('hover', true)"
    @mouseleave="emit('hover', false)"
  >
    <button v-if="compact" type="button" class="comment-card-head comment-card-head--button" @click="emit('open')">
      <v-icon size="14" icon="mdi-comment-text-outline" />
      <span class="comment-card-quote-inline">“{{ quoteText }}”</span>
      <span class="ml-auto">{{ messages.length }}</span>
    </button>
    <template v-else>
      <div class="comment-card-quote">“{{ quoteText }}”</div>
      <div v-for="(m, k) in messages" :key="k" class="comment-card-msg" :class="{ 'comment-card-msg--agent': m.author.startsWith('ai:') }">
        <span class="comment-card-who">{{ who(m.author) }}</span> {{ m.text }}
      </div>
      <div v-if="canEdit" class="comment-card-reply">
        <textarea
          ref="input"
          v-model="draft"
          rows="1"
          class="comment-card-input"
          :placeholder="isNew ? 'Comment…' : 'Reply…'"
          :aria-label="isNew ? 'Write a comment' : 'Reply to this comment'"
          @keydown.enter.exact.prevent="send"
          @keydown.esc="isNew && emit('cancel')"
        />
      </div>
      <div class="comment-card-actions">
        <template v-if="isNew">
          <v-btn size="x-small" variant="tonal" :disabled="!draft.trim()" @click="send">Comment</v-btn>
          <v-btn size="x-small" variant="text" @click="emit('cancel')">Cancel</v-btn>
        </template>
        <template v-else-if="canEdit">
          <v-btn v-if="draft.trim()" size="x-small" variant="tonal" @click="send">Reply</v-btn>
          <v-btn v-if="canAsk" size="x-small" variant="text" prepend-icon="mdi-robot-outline" :loading="asking" title="Ask the translation agent about this" @click="emit('ask')">Ask agent</v-btn>
          <v-btn size="x-small" variant="text" prepend-icon="mdi-check" title="Resolve: hide this thread" @click="emit('resolve')">Resolve</v-btn>
        </template>
      </div>
      <div v-if="error" class="text-error comment-card-error" role="alert">{{ error }}</div>
    </template>
  </div>
</template>

<style scoped>
.comment-card {
  width: 100%;
  border: 1px solid rgba(var(--v-theme-warning), 0.5);
  border-left-width: 3px;
  border-radius: 6px;
  padding: 6px 8px;
  background: rgb(var(--v-theme-surface));
  font-size: 0.8rem;
  color: rgb(var(--v-theme-on-surface));
}
.comment-card--compact {
  padding: 2px 6px;
}
.comment-card-head {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
}
.comment-card-head--button {
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 2px 0;
  text-align: left;
}
.comment-card-quote-inline {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.comment-card-quote {
  font-style: italic;
  color: rgba(var(--v-theme-on-surface), 0.7);
  margin-bottom: 4px;
  overflow-wrap: anywhere;
}
.comment-card-msg {
  line-height: 1.4;
  margin: 2px 0;
}
.comment-card-msg--agent {
  color: rgba(var(--v-theme-on-surface), 0.8);
}
.comment-card-who {
  font-weight: 600;
}
.comment-card-reply {
  margin-top: 4px;
}
.comment-card-input {
  width: 100%;
  resize: vertical;
  min-height: 26px;
  font: inherit;
  color: inherit;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 4px;
  padding: 2px 6px;
  background: transparent;
}
.comment-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  margin-top: 4px;
}
.comment-card-error {
  font-size: 0.75rem;
}
</style>
