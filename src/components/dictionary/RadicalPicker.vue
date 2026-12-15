<script setup lang="ts">
// The 214 Kangxi radicals by stroke count, with the forms they take in characters.
import { computed, ref, watch } from 'vue'
import { RADICALS, radicalsFromInput, type Radical } from '../../../shared/dictionary/radicals'

const model = defineModel<boolean>({ required: true })
const props = defineProps<{ selected: number | null }>()
const emit = defineEmits<{ pick: [radical: number | null] }>()

const filter = ref('')
// English names ("water", "hand", "heart"), loaded once.
const glosses = ref<Record<number, string>>({})
let loaded = false
watch(model, async (open) => {
  if (!open || loaded) return
  loaded = true
  try { glosses.value = await (await fetch('/api/dictionary/components/radicals')).json() } catch { loaded = false }
}, { immediate: true })

const matches = computed(() => {
  const q = filter.value.trim()
  if (!q) return new Set<number>()
  const direct = radicalsFromInput(q)
  if (direct.length || !/^[a-z][a-z\s-]*$/i.test(q)) return new Set(direct)
  const re = new RegExp(`\\b${q.toLowerCase().replace(/[^a-z\s-]/g, '')}`)
  return new Set(Object.entries(glosses.value).filter(([, g]) => re.test(g.toLowerCase())).map(([n]) => Number(n)))
})

const groups = computed(() => {
  const by = new Map<number, Radical[]>()
  for (const r of RADICALS) {
    const list = by.get(r.strokes) ?? []
    list.push(r)
    by.set(r.strokes, list)
  }
  return [...by.entries()]
})

function pick(n: number | null) {
  emit('pick', n)
  model.value = false
  filter.value = ''
}

function onEnter() {
  const [first] = matches.value
  if (first) pick(first)
}
</script>

<template>
  <v-dialog v-model="model" max-width="720" scrollable>
    <v-card>
      <v-card-title class="d-flex align-center ga-2 pt-4">
        <span class="text-h6">Radical</span>
        <v-spacer />
        <v-text-field
          v-model="filter"
          density="compact"
          variant="outlined"
          hide-details
          placeholder="水, 氵, water or 85"
          prepend-inner-icon="mdi-magnify"
          style="max-width: 200px"
          autofocus
          @keydown.enter.prevent
          @keyup.enter.prevent.stop="onEnter"
        />
        <v-btn icon="mdi-close" variant="text" size="small" @click="model = false" />
      </v-card-title>
      <v-card-text>
        <div v-if="filter.trim() && !matches.size" class="text-body-2 text-medium-emphasis mb-3">No radical matches “{{ filter.trim() }}”.</div>
        <div v-for="[strokes, rads] in groups" :key="strokes" class="mb-3">
          <div class="text-caption text-medium-emphasis mb-1">{{ strokes }} {{ strokes === 1 ? 'stroke' : 'strokes' }}</div>
          <div class="rad-grid">
            <button
              v-for="r in rads"
              :key="r.number"
              type="button"
              class="rad"
              :class="{ on: props.selected === r.number, hit: matches.has(r.number), dim: matches.size && !matches.has(r.number) }"
              @click="pick(r.number)"
            >
              <span class="rad-char" lang="zh">{{ r.char }}</span>
              <span v-if="r.variants.length" class="rad-var" lang="zh">{{ r.variants.join('') }}</span>
              <v-tooltip activator="parent" location="top" max-width="260">
                <strong>#{{ r.number }}</strong> {{ glosses[r.number] ?? '' }}{{ r.variants.length ? ` · also written ${r.variants.join(' ')}` : '' }}
              </v-tooltip>
            </button>
          </div>
        </div>
      </v-card-text>
      <v-card-actions>
        <v-btn v-if="selected" variant="text" @click="pick(null)">Clear radical</v-btn>
        <v-spacer />
        <v-btn variant="text" @click="model = false">Close</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.rad-grid { display: flex; flex-wrap: wrap; gap: 4px; }
.rad {
  display: inline-flex; align-items: baseline; gap: 2px;
  min-width: 40px; height: 40px; padding: 0 6px; justify-content: center; align-items: center;
  border-radius: 6px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  background: transparent; color: inherit; cursor: pointer; font: inherit;
}
.rad:hover { background: rgba(var(--v-theme-primary), 0.08); }
.rad.on { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.rad.hit { border-color: rgb(var(--v-theme-primary)); border-width: 2px; }
.rad.dim { opacity: 0.35; }
.rad-char { font-size: 1.3rem; }
.rad-var { font-size: 0.75rem; opacity: 0.7; }
</style>
