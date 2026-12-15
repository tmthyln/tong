<script setup lang="ts">
// Structural character search: find one character by its parts, layout, strokes or radical.
import { ref, computed, watch, onMounted } from 'vue'
import IdsTemplateNode from '../IdsTemplateNode.vue'
import RadicalPicker from './RadicalPicker.vue'
import DictEntryCard from './DictEntryCard.vue'
import DictPronunciation from '../DictPronunciation.vue'
import {
  IDS_OPERATOR_ARITY, IDS_OPERATOR_LABELS, parseIdsPattern, formatIdsPattern, type TemplateNode,
} from '../../../shared/dictionary/ids-pattern'
import { RADICALS, componentVariants } from '../../../shared/dictionary/radicals'
import type { StructureResponse, StructureChar, CharDetailResponse, DictEntry } from '../../types/dictionary'

export interface StructureState {
  components: string
  pattern: string
  mode: 'exact' | 'contains'
  strokes: string
  radical: number | null
  variants: boolean
  all: boolean
}

const state = defineModel<StructureState>({ required: true })
const emit = defineEmits<{ lookup: [text: string] }>()

// ── Template: tree ⇄ pattern text ─────────────────────────────────────────────
const template = ref<TemplateNode>(parseIdsPattern(state.value.pattern).node)
const patternText = ref(state.value.pattern)
const patternError = computed(() => parseIdsPattern(patternText.value).error)

watch(template, (t) => {
  const text = t ? formatIdsPattern(t) : ''
  if (text !== patternText.value) patternText.value = text
  state.value = { ...state.value, pattern: text }
}, { deep: true })

watch(patternText, (text) => {
  const { node, error } = parseIdsPattern(text)
  if (error) return
  if ((template.value ? formatIdsPattern(template.value) : '') !== (node ? formatIdsPattern(node) : '')) template.value = node
})

watch(() => state.value.pattern, (p) => {
  if (p !== patternText.value) { patternText.value = p; template.value = parseIdsPattern(p).node }
})

function setLayout(op: string | null) {
  if (!op) { template.value = null; return }
  // Keep filled slots when switching between layouts of the same arity.
  const old = template.value?.type === 'op' ? template.value.children : []
  const arity = IDS_OPERATOR_ARITY[op]!
  template.value = { type: 'op', operator: op, children: Array.from({ length: arity }, (_, i) => old[i] ?? null) }
}

// ── Other constraints ─────────────────────────────────────────────────────────
const strokeRange = computed<{ min: number | null; max: number | null } | 'invalid' | null>(() => {
  const s = state.value.strokes.trim()
  if (!s) return null
  const m = /^(\d{1,2})?\s*(?:(-|–|to)\s*(\d{1,2})?)?$/.exec(s)
  if (!m || (!m[1] && !m[3])) return 'invalid'
  const a = m[1] ? Number(m[1]) : null
  const b = m[2] ? (m[3] ? Number(m[3]) : null) : a
  return { min: a, max: b }
})

const componentList = computed(() => [...new Set([...state.value.components].filter((c) => /\S/.test(c) && !/[a-z0-9,，、;；]/i.test(c)))])
const radical = computed(() => (state.value.radical ? RADICALS[state.value.radical - 1] : null))
const radicalOpen = ref(false)

function addComponent(c: string) {
  if (!componentList.value.includes(c)) state.value = { ...state.value, components: state.value.components + c }
}
function removeComponent(c: string) {
  state.value = { ...state.value, components: [...state.value.components].filter((x) => x !== c).join('') }
}

const hasQuery = computed(() =>
  componentList.value.length > 0 || template.value !== null || state.value.radical !== null ||
  (strokeRange.value !== null && strokeRange.value !== 'invalid'))

// ── Search ────────────────────────────────────────────────────────────────────
const results = ref<StructureResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0

async function run() {
  if (!hasQuery.value || patternError.value || strokeRange.value === 'invalid') {
    seq++ // drop any response still in flight
    loading.value = false
    results.value = null
    error.value = null
    return
  }
  const my = ++seq
  loading.value = true
  error.value = null
  try {
    const sr = strokeRange.value
    const res = await fetch('/api/dictionary/components/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template: template.value,
        mode: state.value.mode,
        components: componentList.value,
        strokes: sr ?? undefined,
        radicals: state.value.radical ? [state.value.radical] : [],
        variants: state.value.variants,
        dictionaryOnly: !state.value.all,
        limit: 300,
      }),
    })
    const data = await res.json() as StructureResponse
    if (my !== seq) return
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
    results.value = data
  } catch (e) {
    if (my === seq) { error.value = e instanceof Error ? e.message : 'Search failed'; results.value = null }
  } finally {
    if (my === seq) loading.value = false
  }
}

watch([template, () => state.value.components, () => state.value.mode, () => state.value.strokes,
  () => state.value.radical, () => state.value.variants, () => state.value.all], () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(run, 300)
}, { deep: true })
onMounted(run)

function clearAll() {
  template.value = null
  state.value = { ...state.value, components: '', pattern: '', strokes: '', radical: null }
  selected.value = null
}

// ── Character detail ──────────────────────────────────────────────────────────
const selected = ref<StructureChar | null>(null)
const detail = ref<CharDetailResponse | null>(null)
const detailEntries = ref<DictEntry[]>([])
const detailLoading = ref(false)

async function select(c: StructureChar) {
  if (selected.value?.character === c.character) { selected.value = null; return }
  selected.value = c
  detail.value = null
  detailEntries.value = []
  detailLoading.value = true
  try {
    const [d, s] = await Promise.all([
      fetch(`/api/dictionary/components/${encodeURIComponent(c.character)}`).then((r) => (r.ok ? r.json() : null)),
      fetch(`/api/dictionary/search?headwords=1&q=${encodeURIComponent(c.character)}`).then((r) => r.json()),
    ])
    if (selected.value?.character !== c.character) return
    detail.value = d as CharDetailResponse | null
    detailEntries.value = (s as { results: DictEntry[] }).results ?? []
  } finally {
    detailLoading.value = false
  }
}

const decompositions = computed(() => [...new Set((detail.value?.entries ?? []).map((e) => e.idsString).filter((x): x is string => !!x))])
const isComponentChar = (c: string) => !/[⿰-⿻①-⑳]/u.test(c)

const LAYOUTS = Object.keys(IDS_OPERATOR_ARITY)
</script>

<template>
  <div>
    <v-card variant="outlined" class="mb-3">
      <v-card-text class="pa-4">
        <!-- Components -->
        <div class="field-row">
          <div class="field-label">
            Contains
            <div class="text-caption text-medium-emphasis">parts anywhere</div>
          </div>
          <div class="flex-grow-1">
            <v-text-field
              :model-value="state.components"
              density="compact"
              variant="outlined"
              hide-details
              placeholder="Type or paste parts, e.g. 口木 or 氵"
              clearable
              autofocus
              @update:model-value="state = { ...state, components: $event ?? '' }"
            />
            <div v-if="componentList.length" class="d-flex flex-wrap ga-1 mt-2">
              <v-chip v-for="c in componentList" :key="c" size="small" closable label @click:close="removeComponent(c)">
                <span lang="zh" class="text-body-1">{{ c }}</span>
                <span v-if="state.variants && componentVariants(c).length > 1" class="ml-1 text-caption text-medium-emphasis" lang="zh">
                  +{{ componentVariants(c).slice(1).join('') }}
                </span>
              </v-chip>
            </div>
          </div>
        </div>

        <!-- Layout -->
        <div class="field-row">
          <div class="field-label">
            Layout
            <div class="text-caption text-medium-emphasis">shape of the parts</div>
          </div>
          <div class="flex-grow-1 min-w-0">
            <div class="d-flex flex-wrap ga-1 mb-2">
              <v-btn
                v-for="op in LAYOUTS"
                :key="op"
                size="small"
                :variant="template?.type === 'op' && template.operator === op ? 'flat' : 'outlined'"
                :color="template?.type === 'op' && template.operator === op ? 'secondary' : undefined"
                class="layout-btn"
                @click="setLayout(op)"
              >
                {{ op }}
                <v-tooltip activator="parent" location="top">{{ IDS_OPERATOR_LABELS[op]?.name }}</v-tooltip>
              </v-btn>
              <v-btn v-if="template" size="small" variant="text" @click="setLayout(null)">None</v-btn>
            </div>
            <div v-if="template" class="mb-2 tree">
              <IdsTemplateNode v-model="template" />
            </div>
            <div class="d-flex align-center flex-wrap ga-3">
              <v-text-field
                v-model="patternText"
                density="compact"
                variant="outlined"
                hide-details="auto"
                :error-messages="patternError ?? undefined"
                placeholder="or type a pattern: ⿰氵?"
                style="max-width: 220px"
                class="pattern"
              />
              <v-btn-toggle
                :model-value="state.mode"
                density="compact"
                variant="outlined"
                mandatory
                :disabled="!template"
                @update:model-value="state = { ...state, mode: $event }"
              >
                <v-btn value="exact" size="small" class="px-2">
                  Whole character
                  <v-tooltip activator="parent" location="top">The character itself has this layout (⿰氵? → 河, 江)</v-tooltip>
                </v-btn>
                <v-btn value="contains" size="small" class="px-2">
                  Anywhere
                  <v-tooltip activator="parent" location="top">The layout may be one part of a bigger character (⿰氵? → also 藻, which is 艹 over 澡)</v-tooltip>
                </v-btn>
              </v-btn-toggle>
            </div>
          </div>
        </div>

        <!-- Strokes + radical -->
        <div class="field-row">
          <div class="field-label">Strokes</div>
          <div class="d-flex align-center flex-wrap ga-3 flex-grow-1">
            <v-text-field
              :model-value="state.strokes"
              density="compact"
              variant="outlined"
              hide-details="auto"
              placeholder="8 or 6-9"
              style="max-width: 120px"
              :error-messages="strokeRange === 'invalid' ? 'e.g. 8, 6-9, 10-' : undefined"
              clearable
              @update:model-value="state = { ...state, strokes: $event ?? '' }"
            />
            <span class="field-label ml-2">Radical</span>
            <v-chip v-if="radical" closable label size="small" color="primary" variant="tonal" @click="radicalOpen = true" @click:close="state = { ...state, radical: null }">
              <span lang="zh" class="text-body-1">{{ radical.char }}</span>
              <span v-if="radical.variants.length" class="ml-1 text-caption" lang="zh">{{ radical.variants.join('') }}</span>
              <span class="ml-1 text-caption text-medium-emphasis">#{{ radical.number }}</span>
            </v-chip>
            <v-btn v-else size="small" variant="outlined" prepend-icon="mdi-view-grid-outline" @click="radicalOpen = true">Choose…</v-btn>
          </div>
        </div>

        <v-divider class="my-3" />
        <div class="d-flex align-center flex-wrap ga-4">
          <v-switch
            :model-value="state.variants"
            density="compact"
            hide-details
            color="primary"
            label="Match radical forms (水 → 氵氺)"
            @update:model-value="state = { ...state, variants: !!$event }"
          />
          <v-switch
            :model-value="state.all"
            density="compact"
            hide-details
            color="primary"
            label="Include characters not in the dictionary"
            @update:model-value="state = { ...state, all: !!$event }"
          />
          <v-spacer />
          <v-btn v-if="hasQuery" variant="text" size="small" prepend-icon="mdi-close" @click="clearAll">Clear</v-btn>
        </div>
      </v-card-text>
    </v-card>

    <RadicalPicker v-model="radicalOpen" :selected="state.radical" @pick="state = { ...state, radical: $event }" />

    <!-- Results -->
    <v-alert v-if="patternError" type="warning" variant="tonal" density="compact" class="mb-2" :text="`Layout pattern: ${patternError}`" />
    <div v-else-if="!hasQuery" class="text-center py-8 text-medium-emphasis">
      <v-icon icon="mdi-shape-outline" size="44" class="mb-2 text-disabled" />
      <div class="text-body-1 mb-1">Find a character you can see but can't type.</div>
      <div class="text-body-2">Enter parts it contains, pick a layout, or narrow by strokes and radical.</div>
      <div class="d-flex flex-wrap justify-center ga-2 mt-4">
        <v-chip size="small" variant="outlined" label @click="state = { ...state, components: '口木' }">contains 口 and 木</v-chip>
        <v-chip size="small" variant="outlined" label @click="state = { ...state, pattern: '⿰氵?', mode: 'exact' }">⿰氵? — water on the left</v-chip>
        <v-chip size="small" variant="outlined" label @click="state = { ...state, pattern: '⿱艹?', mode: 'exact' }">⿱艹? — grass on top</v-chip>
        <v-chip size="small" variant="outlined" label @click="state = { ...state, radical: 61, strokes: '7' }">radical 心, 7 strokes</v-chip>
      </div>
    </div>

    <div v-else-if="loading && !results" class="d-flex justify-center py-8">
      <v-progress-circular indeterminate color="primary" size="32" />
    </div>
    <v-alert v-else-if="error" type="error" variant="tonal" :text="error" class="mb-3" />

    <template v-else-if="results">
      <v-alert v-for="n in results.notes" :key="n" type="info" variant="tonal" density="compact" class="mb-2" :text="n" />
      <div class="d-flex align-center mb-2 pl-1">
        <span class="text-caption text-medium-emphasis">
          {{ results.total.toLocaleString() }} {{ results.total === 1 ? 'character' : 'characters' }}<template v-if="results.total > results.chars.length">, showing the {{ results.chars.length }} commonest</template>
        </span>
        <v-progress-circular v-if="loading" indeterminate size="14" width="2" class="ml-2" />
      </div>
      <div v-if="!results.chars.length" class="text-center py-6 text-medium-emphasis">
        No characters match.
        <span v-if="template && state.mode === 'exact'"> Try <a class="link" @click="state = { ...state, mode: 'contains' }">Anywhere</a>.</span>
        <span v-if="!state.all"> Or <a class="link" @click="state = { ...state, all: true }">include characters not in the dictionary</a>.</span>
      </div>
      <div class="char-grid">
        <button
          v-for="c in results.chars"
          :key="c.character"
          type="button"
          class="char-cell"
          :class="{ on: selected?.character === c.character }"
          @click="select(c)"
        >
          <span class="cell-char" lang="zh">{{ c.character }}</span>
          <DictPronunciation v-if="c.pinyin[0]" v-slot="{ text }" :pinyin="c.pinyin[0]">
            <span class="cell-pin">{{ text }}</span>
          </DictPronunciation>
          <v-tooltip activator="parent" location="top" max-width="280" open-delay="300">
            <div><span lang="zh" class="text-h6">{{ c.character }}</span> <span v-if="c.strokes">{{ c.strokes }} strokes</span></div>
            <div v-if="c.gloss">{{ c.gloss }}</div>
          </v-tooltip>
        </button>
      </div>

      <v-expand-transition>
        <v-card v-if="selected" variant="outlined" class="mt-3">
          <v-card-text class="pa-4">
            <div class="d-flex ga-4 align-start flex-wrap">
              <div class="big-char" lang="zh">{{ selected.character }}</div>
              <div class="flex-grow-1" style="min-width: 220px">
                <div class="d-flex flex-wrap ga-2 mb-2">
                  <v-chip v-if="selected.strokes" size="small" label>{{ selected.strokes }} strokes</v-chip>
                  <v-chip v-if="selected.radical" size="small" label @click="state = { ...state, radical: selected.radical }">
                    radical <span lang="zh" class="mx-1">{{ RADICALS[selected.radical - 1]?.char }}</span> #{{ selected.radical }}
                  </v-chip>
                  <v-chip v-if="selected.variant" size="small" label @click="emit('lookup', selected.variant)">
                    also written <span lang="zh" class="ml-1">{{ selected.variant }}</span>
                  </v-chip>
                  <v-chip size="small" label variant="text" class="text-disabled">{{ selected.codepoint }}</v-chip>
                </div>
                <div v-if="decompositions.length" class="mb-2">
                  <span class="text-caption text-medium-emphasis mr-2">Made of</span>
                  <span v-for="ids in decompositions" :key="ids" class="decomp mr-3">
                    <template v-for="(ch, k) in [...ids]" :key="k">
                      <a v-if="isComponentChar(ch)" class="comp" lang="zh" @click="addComponent(ch)">{{ ch }}<v-tooltip activator="parent" location="top">Add {{ ch }} to “Contains”</v-tooltip></a>
                      <span v-else class="text-medium-emphasis">{{ ch }}</span>
                    </template>
                  </span>
                </div>
                <div v-else-if="detail && !detailLoading" class="text-caption text-medium-emphasis mb-2">A basic component (no further parts)</div>
                <div class="d-flex flex-wrap ga-2">
                  <v-btn size="small" variant="tonal" prepend-icon="mdi-magnify" @click="emit('lookup', selected.character)">Words with {{ selected.character }}</v-btn>
                  <v-btn size="small" variant="text" prepend-icon="mdi-puzzle-outline" @click="addComponent(selected.character)">Use as a part</v-btn>
                </div>
              </div>
            </div>
            <div v-if="detailLoading" class="py-3 d-flex justify-center"><v-progress-circular indeterminate size="24" /></div>
            <div v-else-if="detailEntries.length" class="mt-3">
              <DictEntryCard v-for="e in detailEntries" :key="e.id" :entry="e" :query-text="selected.character" dense @lookup="emit('lookup', $event)" />
            </div>
          </v-card-text>
        </v-card>
      </v-expand-transition>
    </template>
  </div>
</template>

<style scoped>
.field-row { display: flex; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
.field-label { width: 92px; flex-shrink: 0; padding-top: 8px; font-size: 0.875rem; font-weight: 500; }
.layout-btn { font-size: 1.1rem; min-width: 36px !important; padding: 0 6px !important; }
.tree { padding: 8px 10px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), 0.03); }
.pattern :deep(input) { font-size: 1.1rem; }
.char-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(58px, 1fr)); gap: 4px; }
.char-cell {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  height: 64px; border-radius: 8px; border: 1px solid transparent;
  background: rgba(var(--v-theme-on-surface), 0.03); color: inherit; cursor: pointer; font: inherit;
}
.char-cell:hover { background: rgba(var(--v-theme-primary), 0.08); }
.char-cell.on { border-color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), 0.12); }
.cell-char { font-size: 1.6rem; line-height: 1.15; }
.cell-pin { font-size: 0.7rem; color: rgba(var(--v-theme-on-surface), 0.6); }
.big-char { font-size: 4rem; line-height: 1; font-weight: 300; }
.decomp { font-size: 1.4rem; }
.comp { cursor: pointer; color: rgb(var(--v-theme-primary)); text-decoration: none; }
.comp:hover { text-decoration: underline; }
.link { cursor: pointer; color: rgb(var(--v-theme-primary)); }
.min-w-0 { min-width: 0; }
@media (max-width: 600px) {
  .field-row { flex-direction: column; gap: 4px; }
  .field-row > div:not(.field-label) { width: 100%; }
  .field-label { width: auto; padding-top: 0; }
}
</style>
