<script setup lang="ts">
// Knowledge scope autocomplete that can also create a scope inline: typing a
// name that isn't an existing scope offers "Create scope “…”", which POSTs to
// /api/knowledge-scope (a root scope — nest it later in Knowledge Scopes) and
// selects it. Public (read-only) users only get the picker.
import { computed, ref } from 'vue'
import { useUser } from '@/composables/useUser'

export interface ScopeOption {
  id: number
  /** Name, indented with two spaces per nesting level. */
  display: string
}

const props = withDefaults(
  defineProps<{
    items: ScopeOption[]
    label?: string
    placeholder?: string
    disabled?: boolean
  }>(),
  { label: 'Knowledge scope (optional)', placeholder: 'None', disabled: false }
)
const model = defineModel<number | null>({ default: null })
const emit = defineEmits<{ created: [scope: ScopeOption] }>()

const { userType } = useUser()
const canCreate = computed(() => userType.value !== 'public')

const search = ref('')
const menu = ref(false)
const creating = ref(false)
const error = ref<string | null>(null)
// Scopes created here, shown until the parent's refreshed `items` include them.
const created = ref<ScopeOption[]>([])

const allItems = computed(() => {
  const ids = new Set(props.items.map((s) => s.id))
  return [...props.items, ...created.value.filter((s) => !ids.has(s.id))]
})

const newName = computed(() => search.value?.trim() ?? '')
const showCreate = computed(() => {
  const name = newName.value
  if (!canCreate.value || !name) return false
  // Selecting an item fills the search box with its title; don't offer to
  // re-create the selection or any other existing scope.
  const lower = name.toLowerCase()
  return !allItems.value.some((s) => s.display.trim().toLowerCase() === lower)
})

async function createScope() {
  const name = newName.value
  if (!name || creating.value) return
  creating.value = true
  error.value = null
  try {
    const res = await fetch('/api/knowledge-scope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const data = (await res.json().catch(() => ({}))) as { id?: number; name?: string; error?: string }
    if (!res.ok || typeof data.id !== 'number') throw new Error(data.error || `Failed to create scope (HTTP ${res.status})`)
    const scope: ScopeOption = { id: data.id, display: data.name ?? name }
    created.value = [...created.value, scope]
    model.value = scope.id
    menu.value = false
    emit('created', scope)
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to create scope'
  } finally {
    creating.value = false
  }
}
</script>

<template>
  <v-autocomplete
    v-model="model"
    v-model:search="search"
    v-model:menu="menu"
    :items="allItems"
    item-title="display"
    item-value="id"
    :label="label"
    :placeholder="placeholder"
    variant="outlined"
    clearable
    :disabled="disabled || creating"
    :loading="creating"
    :error-messages="error ?? undefined"
    :no-data-text="
      newName
        ? 'No matching scopes'
        : canCreate
          ? 'No knowledge scopes yet — type a name to create one'
          : 'No knowledge scopes yet'
    "
    data-testid="scope-picker"
    @update:search="error = null"
  >
    <template v-if="showCreate" #append-item>
      <v-divider v-if="allItems.length" class="my-1" />
      <v-list-item
        prepend-icon="mdi-plus"
        :title="`Create scope “${newName}”`"
        data-testid="scope-picker-create"
        @click="createScope"
      />
    </template>
  </v-autocomplete>
</template>
