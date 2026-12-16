<script setup lang="ts">
// The reader's "Define" popup. One request runs the dictionary steps (exact
// headword, word boundaries in context, segmentation); when they leave the answer
// uncertain a second request lets an AI read the sentence and pick the word, entry
// and senses that fit (server/lib/dictionary/define.ts). Explain then explains the
// definition settled on, at this occurrence.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import DictHeadword from '../DictHeadword.vue'
import DictPronunciation from '../DictPronunciation.vue'
import { useTranslationAgent } from '../../composables/useTranslationAgent'
import type { DefineResponse, DefineStep, DictEntry } from '../../types/dictionary'
import type { ExplainParams } from '../../types/agent'

const props = defineProps<{
  term: string
  before: string
  after: string
  documentId: number | null
  chunkId: number | null
}>()
const emit = defineEmits<{ close: []; dragStart: [e: PointerEvent]; resize: [] }>()

const agent = useTranslationAgent()

const res = ref<DefineResponse | null>(null)
const loading = ref(false)
const aiLoading = ref(false)
const error = ref<string | null>(null)
const explanation = ref<string | null>(null)
const explainLoading = ref(false)
let request = 0

async function define(ai: boolean): Promise<DefineResponse> {
  const r = await fetch('/api/dictionary/define', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ term: props.term, before: props.before, after: props.after, ai }),
  })
  const data = await r.json().catch(() => null) as DefineResponse | null
  if (!data) throw new Error(`HTTP ${r.status}`)
  return data
}

async function run() {
  const id = ++request
  res.value = null
  error.value = null
  explanation.value = null
  aiLoading.value = false
  loading.value = true
  try {
    const first = await define(false)
    if (id !== request) return
    if (first.error) error.value = first.error
    res.value = first
    loading.value = false
    resized()
    if (!first.needsAi || first.error) return
    aiLoading.value = true
    const second = await define(true)
    if (id !== request) return
    res.value = second
  } catch (e) {
    if (id === request) error.value = e instanceof Error ? e.message : 'Lookup failed'
  } finally {
    if (id === request) {
      loading.value = false
      aiLoading.value = false
      resized()
    }
  }
}

function resized() {
  void nextTick(() => emit('resize'))
}

onMounted(run)
watch(() => [props.term, props.before, props.after], run)

// ── What to show ────────────────────────────────────────────────────────────

const ai = computed(() => res.value?.ai ?? null)
const contextEntries = computed(() => (res.value?.context ?? []).flatMap((p) => p.entries))
/** The entry the AI settled on, wherever it came from. */
const picked = computed<DictEntry | null>(() => {
  const id = ai.value?.entryId
  if (id == null || !res.value) return null
  return [...res.value.entries, ...contextEntries.value, ...(res.value.aiEntry ? [res.value.aiEntry] : [])].find((e) => e.id === id) ?? null
})
/** The AI read the selection as part of a longer word (电冰箱 for 冰). */
const pickedWord = computed(() => (picked.value && !res.value?.entries.some((e) => e.id === picked.value!.id) ? picked.value : null))
/** The selection's own entries, the one that fits first. */
const ownEntries = computed(() => {
  const list = res.value?.entries ?? []
  const id = picked.value?.id
  return id == null ? list : [...list.filter((e) => e.id === id), ...list.filter((e) => e.id !== id)]
})
/** Context words that disagree with the selection, while the AI hasn't settled it. */
const contextHint = computed(() => (!ai.value && res.value?.context?.length ? res.value.context : null))
/** The AI agrees the selection cuts across words: those words come first. */
const splitWords = computed(() => (ai.value?.split && res.value?.context?.length ? res.value.context : null))
/** No CEDICT entry fits; the AI's own gloss. */
const aiGloss = computed(() => (ai.value && ai.value.entryId == null && ai.value.gloss ? ai.value : null))
const parts = computed(() => res.value?.parts ?? null)
const nothing = computed(() => !!res.value && !res.value.error && !ownEntries.value.length && !parts.value?.some((p) => p.entries.length) && !aiGloss.value && !pickedWord.value && !splitWords.value)

const STEP_LABEL: Record<DefineStep['step'], string> = { headword: 'Dictionary', context: 'Context', segment: 'Words', ai: 'AI' }
const steps = computed(() => (res.value?.steps ?? []).map((s) => ({
  label: STEP_LABEL[s.step],
  icon: s.outcome === 'hit' ? 'mdi-check' : s.outcome === 'error' ? 'mdi-alert-outline' : 'mdi-close',
  title: s.detail ?? '',
})))

function sensesFor(e: DictEntry): number[] | null {
  return picked.value?.id === e.id && ai.value?.senses.length ? ai.value.senses : null
}

// ── Explain ─────────────────────────────────────────────────────────────────

function explainParams(documentId: number, chunkId: number): ExplainParams {
  const top = picked.value
  const entries = [...(top ? [top] : []), ...ownEntries.value.filter((e) => e.id !== top?.id)]
  const phrase = !entries.length && parts.value
  return {
    term: props.term,
    entries: phrase ? parts.value!.flatMap((p) => p.entries.slice(0, 1)) : entries,
    documentId,
    chunkId,
    before: props.before,
    after: props.after,
    resolved: {
      word: ai.value?.word,
      split: ai.value?.split,
      senses: top && ai.value?.senses.length ? ai.value.senses.map((i) => top.definitions[i]!).filter(Boolean) : undefined,
      gloss: aiGloss.value?.gloss ?? undefined,
      parts: phrase
        ? parts.value!.map((p) => p.entries[0] ?? { traditional: p.text, simplified: p.text, pinyin: '', definitions: [] })
        : undefined,
    },
  }
}

async function explain() {
  if (props.documentId == null || props.chunkId == null) return
  const params = explainParams(props.documentId, props.chunkId)
  explainLoading.value = true
  error.value = null
  agent.recordAction({ type: 'explain_requested', term: props.term, documentId: props.documentId, chunkId: props.chunkId, at: new Date().toISOString() })
  try {
    // Prefer the agent (it also gains context); fall back to the standalone route.
    const viaAgent = await agent.explain(params)
    if (viaAgent) {
      explanation.value = viaAgent.explanation
    } else {
      const r = await fetch('/api/dictionary/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      explanation.value = ((await r.json()) as { explanation: string }).explanation
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Explain failed'
  } finally {
    explainLoading.value = false
    resized()
  }
}

const canExplain = computed(() => props.chunkId != null && !!res.value && !nothing.value && !res.value.error)
</script>

<template>
  <v-card elevation="8" rounded="lg" style="width: 320px;" class="define-popup">
    <div class="d-flex align-center px-3 pt-2 pb-1 popup-header" @pointerdown="emit('dragStart', $event)">
      <span class="text-body-1 font-weight-medium">{{ term }}</span>
      <v-spacer />
      <v-btn icon="mdi-close" variant="text" size="x-small" aria-label="Close" @click="emit('close')" @pointerdown.stop />
    </div>
    <v-divider />

    <div style="max-height: 360px; overflow-y: auto;">
      <div v-if="loading" class="d-flex justify-center py-5">
        <v-progress-circular indeterminate color="primary" size="24" />
      </div>

      <v-alert v-else-if="error && !res?.entries.length" type="error" variant="tonal" density="compact" class="ma-2" :text="error" />

      <template v-else-if="res">
        <!-- The AI read the selection as part of a longer word. -->
        <template v-if="pickedWord">
          <div class="define-label">In this text: part of {{ ai!.word }}</div>
          <div class="dict-popup-entry dict-popup-entry--selected">
            <div class="d-flex align-baseline ga-2 mb-1 flex-wrap">
              <DictHeadword :traditional="pickedWord.traditional" :simplified="pickedWord.simplified" :query-text="ai!.word" v-slot="{ primary, secondary, swap }">
                <span class="text-h6 font-weight-light dict-primary" style="line-height: 1.1;" @click="swap">{{ primary }}</span>
                <span v-if="secondary" class="text-caption text-disabled dict-primary" @click="swap">{{ secondary }}</span>
              </DictHeadword>
              <DictPronunciation :pinyin="pickedWord.pinyin" v-slot="{ text }">
                <span class="text-body-2 text-primary font-weight-medium">{{ text }}</span>
              </DictPronunciation>
            </div>
            <div class="text-body-2 text-medium-emphasis">
              <span v-for="(def, i) in pickedWord.definitions" :key="i" :class="{ 'define-sense--dim': ai!.senses.length && !ai!.senses.includes(i) }">
                <span class="text-disabled mr-1" style="font-size: 0.7rem;">{{ i + 1 }}.</span>{{ def
                }}<span v-if="i < pickedWord.definitions.length - 1" class="mx-2 text-disabled">·</span>
              </span>
            </div>
          </div>
          <div v-if="ownEntries.length" class="define-label">{{ term }} on its own</div>
        </template>

        <!-- The selection cuts across words in this text. -->
        <template v-if="splitWords">
          <div class="define-label">In this text, {{ term }} is not one word: it spans {{ splitWords.map((p) => p.text).join(' + ') }}</div>
          <template v-for="(p, k) in splitWords" :key="k">
            <div v-for="entry in p.entries.slice(0, 1)" :key="entry.id" class="dict-popup-entry dict-popup-entry--compact dict-popup-entry--selected">
              <span class="font-weight-medium mr-2">{{ p.text }}</span>
              <DictPronunciation :pinyin="entry.pinyin" v-slot="{ text }"><span class="text-primary mr-2">{{ text }}</span></DictPronunciation>
              <span class="text-medium-emphasis">{{ entry.definitions.slice(0, 3).join('; ') }}</span>
            </div>
          </template>
          <div v-if="ownEntries.length" class="define-label">{{ term }} on its own</div>
        </template>

        <!-- Not in CC-CEDICT: the AI's gloss. -->
        <div v-if="aiGloss" class="dict-popup-entry dict-popup-entry--selected">
          <div class="d-flex align-baseline ga-2 mb-1">
            <span class="text-h6 font-weight-light" style="line-height: 1.1;">{{ aiGloss.word }}</span>
            <v-chip size="x-small" label variant="tonal" prepend-icon="mdi-creation-outline" title="No CC-CEDICT entry fits; the AI's own gloss of it as used here">AI gloss</v-chip>
          </div>
          <div class="text-body-2 text-medium-emphasis">{{ aiGloss.gloss }}</div>
        </div>

        <!-- The selection's own entries; the one that fits here first. -->
        <div
          v-for="entry in ownEntries"
          :key="entry.id"
          class="dict-popup-entry"
          :class="{ 'dict-popup-entry--selected': entry.id === picked?.id }"
        >
          <div class="d-flex align-baseline ga-2 mb-1 flex-wrap">
            <DictHeadword :traditional="entry.traditional" :simplified="entry.simplified" :query-text="term" v-slot="{ primary, secondary, swap }">
              <span class="text-h6 font-weight-light dict-primary" style="line-height: 1.1;" @click="swap">{{ primary }}</span>
              <span v-if="secondary" class="text-caption text-disabled dict-primary" @click="swap">{{ secondary }}</span>
            </DictHeadword>
            <DictPronunciation :pinyin="entry.pinyin" v-slot="{ text, all, cycle }">
              <span
                class="text-body-2 text-primary font-weight-medium"
                :style="all.length > 1 ? 'cursor: pointer' : ''"
                @click.stop="cycle"
              >{{ text }}</span>
            </DictPronunciation>
            <v-chip v-if="entry.id === picked?.id" size="x-small" label variant="tonal" color="primary" class="ml-auto">fits here</v-chip>
          </div>
          <div class="text-body-2 text-medium-emphasis">
            <span v-for="(def, i) in entry.definitions" :key="i" :class="{ 'define-sense--dim': sensesFor(entry) && !sensesFor(entry)!.includes(i) }">
              <span class="text-disabled mr-1" style="font-size: 0.7rem;">{{ i + 1 }}.</span>{{ def
              }}<span v-if="i < entry.definitions.length - 1" class="mx-2 text-disabled">·</span>
            </span>
          </div>
        </div>

        <!-- Context words that cut across the selection (until the AI settles it). -->
        <template v-if="contextHint">
          <div class="define-label">In this text, possibly part of {{ contextHint.map((p) => p.text).join(' ') }}</div>
          <template v-for="(p, k) in contextHint" :key="k">
            <div v-for="entry in p.entries.slice(0, 1)" :key="entry.id" class="dict-popup-entry dict-popup-entry--compact">
              <span class="font-weight-medium mr-2">{{ p.text }}</span>
              <DictPronunciation :pinyin="entry.pinyin" v-slot="{ text }"><span class="text-primary mr-2">{{ text }}</span></DictPronunciation>
              <span class="text-medium-emphasis">{{ entry.definitions.slice(0, 3).join('; ') }}</span>
            </div>
          </template>
        </template>

        <!-- Not one headword: its words. -->
        <template v-if="parts?.length && !ownEntries.length">
          <div class="define-label">Not a single dictionary word: {{ parts.length }} part{{ parts.length === 1 ? '' : 's' }}</div>
          <div v-for="(p, k) in parts" :key="k" class="dict-popup-entry dict-popup-entry--compact">
            <span class="font-weight-medium mr-2">{{ p.text }}</span>
            <template v-if="p.entries[0]">
              <DictPronunciation :pinyin="p.entries[0].pinyin" v-slot="{ text }"><span class="text-primary mr-2">{{ text }}</span></DictPronunciation>
              <span class="text-medium-emphasis">{{ p.entries[0].definitions.slice(0, 3).join('; ') }}</span>
            </template>
            <span v-else class="text-disabled">not in CC-CEDICT</span>
          </div>
        </template>

        <div v-if="nothing && !aiLoading" class="text-center py-5 text-medium-emphasis text-body-2">No entries found</div>
      </template>
    </div>

    <template v-if="res && !loading">
      <v-progress-linear v-if="aiLoading || explainLoading" indeterminate color="primary" />
      <div v-if="aiLoading" class="px-3 pt-2 text-caption text-medium-emphasis">Checking the context…</div>
      <div v-if="res.aiError && !aiLoading" class="px-3 pt-2 text-caption text-medium-emphasis">The AI context check failed; showing dictionary results only.</div>
      <v-divider v-if="canExplain || steps.length" class="mt-1" />
      <div class="px-3 py-1 d-flex align-center ga-1">
        <v-btn
          v-if="canExplain"
          size="small"
          variant="text"
          prepend-icon="mdi-lightbulb-outline"
          :disabled="explainLoading || aiLoading"
          @click="explain"
        >
          Explain
        </v-btn>
      </div>
      <!-- The tools Define went through, in order (details on hover). -->
      <div v-if="steps.length" class="define-steps px-3 pb-2 text-disabled" aria-label="Lookup steps">
        <span v-for="(s, k) in steps" :key="k" :title="s.title" class="define-step">{{ s.label }}<v-icon :icon="s.icon" size="12" /></span>
      </div>
      <v-alert v-if="error && res.entries.length" type="error" variant="tonal" density="compact" class="mx-2 mb-2" :text="error" />
      <div v-if="explanation" class="text-body-2 px-3 pb-3">{{ explanation }}</div>
    </template>
  </v-card>
</template>

<style scoped>
.popup-header {
  cursor: grab;
  user-select: none;
}
.popup-header:active {
  cursor: grabbing;
}
.dict-primary {
  cursor: pointer;
  user-select: none;
}
.dict-popup-entry {
  padding: 10px 14px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.dict-popup-entry:last-child {
  border-bottom: none;
}
.dict-popup-entry--selected {
  background: rgba(var(--v-theme-primary), 0.08);
  border-radius: 4px;
}
.dict-popup-entry--compact {
  padding: 6px 14px;
  font-size: 0.875rem;
}
.define-label {
  padding: 8px 14px 2px;
  font-size: 0.75rem;
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.define-sense--dim {
  opacity: 0.5;
}
.define-steps {
  font-size: 0.7rem;
  line-height: 1.2;
}
.define-step + .define-step::before {
  content: '→';
  margin: 0 3px;
}
</style>
