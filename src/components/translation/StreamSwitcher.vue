<script setup lang="ts">
/**
 * The translation stream shown: Main (shared, with the AI), a human-only practice stream, or an AI stream — and making a
 * new one. A practice stream starts empty by default: AI drafts and suggestions stay out of it.
 */
import { computed, ref, watch } from 'vue'
import type { TranslationStream } from '@/types/document'

const props = defineProps<{
  streams: TranslationStream[]
  current: TranslationStream | null
  canCreate: boolean
}>()

const emit = defineEmits<{
  select: [streamId: number | null]
  /** Compare the stream on screen with another (null = Main) and take its changes passage by passage. */
  compare: [streamId: number | null]
  create: [stream: { name: string; kind: 'human' | 'ai'; from: 'main' | null }, done: (error: string | null) => void]
}>()

const dialog = ref(false)
const name = ref('')
const kind = ref<'human' | 'ai'>('human')
const start = ref<'empty' | 'main'>('empty')
const busy = ref(false)
const error = ref<string | null>(null)

watch(kind, (k) => { start.value = k === 'human' ? 'empty' : 'main' })

const label = computed(() => props.current?.name ?? 'Main')
const icon = (s: TranslationStream | null) => (!s ? 'mdi-source-branch' : s.kind === 'human' ? 'mdi-account-edit-outline' : 'mdi-robot-outline')

function openDialog() {
  name.value = props.streams.some((s) => s.name === 'Practice') ? '' : 'Practice'
  kind.value = 'human'
  start.value = 'empty'
  error.value = null
  dialog.value = true
}

function submit() {
  if (!name.value.trim()) return
  busy.value = true
  error.value = null
  emit('create', { name: name.value.trim(), kind: kind.value, from: start.value === 'main' ? 'main' : null }, (e) => {
    busy.value = false
    error.value = e
    if (!e) dialog.value = false
  })
}
</script>

<template>
  <v-menu location="bottom end">
    <template #activator="{ props: menu }">
      <v-btn
        v-bind="menu"
        variant="text"
        class="mr-1 stream-switcher"
        :prepend-icon="icon(current)"
        append-icon="mdi-menu-down"
        :title="`Translation stream: ${label}`"
        :aria-label="`Translation stream: ${label}`"
      ><span class="stream-switcher-label">{{ label }}</span></v-btn>
    </template>
    <v-list density="compact" nav min-width="280" max-width="360">
      <v-list-subheader>Translation stream</v-list-subheader>
      <v-list-item :active="!current" prepend-icon="mdi-source-branch" @click="emit('select', null)">
        <v-list-item-title>Main</v-list-item-title>
        <v-list-item-subtitle>Shared with the translation agent</v-list-item-subtitle>
      </v-list-item>
      <v-list-item
        v-for="s in streams"
        :key="s.id"
        :active="current?.id === s.id"
        :prepend-icon="icon(s)"
        @click="emit('select', s.id)"
      >
        <v-list-item-title>{{ s.name }}</v-list-item-title>
        <v-list-item-subtitle>{{ s.kind === 'human' ? 'Practice: no AI drafts or suggestions' : 'AI stream' }}</v-list-item-subtitle>
      </v-list-item>
      <template v-if="canCreate && streams.length">
        <v-divider class="my-1" />
        <v-list-subheader>Compare and merge into {{ label }}</v-list-subheader>
        <v-list-item v-if="current" prepend-icon="mdi-source-merge" title="From Main" @click="emit('compare', null)" />
        <v-list-item
          v-for="s in streams.filter((x) => x.id !== current?.id)"
          :key="`cmp-${s.id}`"
          prepend-icon="mdi-source-merge"
          :title="`From ${s.name}`"
          @click="emit('compare', s.id)"
        />
      </template>
      <template v-if="canCreate">
        <v-divider class="my-1" />
        <v-list-item prepend-icon="mdi-plus" title="New stream…" @click="openDialog" />
      </template>
    </v-list>
  </v-menu>

  <v-dialog v-model="dialog" max-width="460">
    <v-card title="New translation stream">
      <v-card-text>
        <v-text-field v-model="name" label="Name" autofocus maxlength="60" @keydown.enter="submit" />
        <v-radio-group v-model="kind" label="Kind" hide-details class="mb-2">
          <v-radio value="human">
            <template #label>
              <div>
                <div>Practice (human only)</div>
                <div class="text-caption text-medium-emphasis">AI drafts and the agent's suggestions stay out of it.</div>
              </div>
            </template>
          </v-radio>
          <v-radio value="ai" label="AI stream" />
        </v-radio-group>
        <v-radio-group v-model="start" label="Start" hide-details inline>
          <v-radio value="empty" label="Empty" />
          <v-radio value="main" label="From Main" />
        </v-radio-group>
        <div v-if="error" class="text-error text-body-2 mt-2" role="alert">{{ error }}</div>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="dialog = false">Cancel</v-btn>
        <v-btn variant="tonal" :loading="busy" :disabled="!name.trim()" @click="submit">Create</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.stream-switcher {
  text-transform: none;
  letter-spacing: normal;
}
.stream-switcher-label {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
