<script setup lang="ts">
/**
 * Evidence inspector: what a citation, a sentence or an infobox value rests on.
 * Shows source passages with mentions highlighted and graph-evidence quotes
 * underlined, the graph facts each passage evidences, the verifier's verdict,
 * the sentences citing a passage, and a jump into the document.
 */
import { computed, ref, watch } from 'vue'
import PassageText from './PassageText.vue'
import { plainText } from '../../../shared/wiki/inline'
import type { ContextPassage, InfoboxValue, StoredSection, Verdict, WikiContext } from '../../../shared/wiki/types'
import { useWiki, type LinkTarget, type LivePassage } from '@/composables/useWiki'

export type EvidenceTarget =
  | { kind: 'citation'; id: string }
  | { kind: 'sentence'; section: number; sentence: number }
  | { kind: 'infobox'; label: string; value: InfoboxValue }

const props = defineProps<{
  target: EvidenceTarget
  context: WikiContext | null
  sections: StoredSection[]
  citeNumbers: Record<string, number>
  subjectId: number | null
  links: Record<string, LinkTarget>
  scopeId: number
}>()
const emit = defineEmits<{ close: []; focus: [section: number, sentence: number] }>()

const api = useWiki()
const activeFact = ref<string | null>(null)

const passages = computed(() => new Map((props.context?.passages ?? []).map((p) => [p.id, p])))
const notes = computed(() => new Map((props.context?.notes ?? []).map((n) => [n.id, n])))
const entityLabel = (id: number) => props.links[id]?.label ?? props.context?.entities.find((e) => e.id === id)?.label ?? `#${id}`

/** Fact key → readable triple; context facts when present, else parsed from the key. */
function factTriple(key: string): { from: string; edge: string; to: string; quotes: string[] } {
  const f = props.context?.facts.find((x) => x.key === key)
  if (f) return { from: entityLabel(f.from), edge: f.edgeType, to: entityLabel(f.to), quotes: f.explanations }
  const [from = '', edge = '', to = ''] = key.replace(/^rel:/, '').split('|')
  return { from, edge, to, quotes: [] }
}

const citedBy = computed(() => {
  if (props.target.kind !== 'citation') return []
  const id = props.target.id
  const out: Array<{ section: number; sentence: number; text: string; verdict?: Verdict }> = []
  props.sections.forEach((s, si) =>
    s.sentences.forEach((t, ti) => {
      if (t.citations.includes(id)) out.push({ section: si, sentence: ti, text: plainText(t.md), verdict: t.verdict })
    }),
  )
  return out
})

const sentence = computed(() => (props.target.kind === 'sentence' ? props.sections[props.target.section]?.sentences[props.target.sentence] ?? null : null))

// Infobox evidence is live (current graph), so fetch its passages.
const livePassages = ref<LivePassage[]>([])
const liveLoading = ref(false)
watch(
  () => props.target,
  async (t) => {
    activeFact.value = null
    if (t.kind !== 'infobox' || t.value.chunkIds.length === 0) {
      livePassages.value = []
      return
    }
    liveLoading.value = true
    try {
      const focus = [props.subjectId, t.value.entityId].filter((x): x is number => x !== null)
      livePassages.value = await api.passages(props.scopeId, t.value.chunkIds, focus)
    } finally {
      liveLoading.value = false
    }
  },
  { immediate: true },
)

const VERDICT: Record<Verdict, { icon: string; color: string; text: string }> = {
  supported: { icon: 'mdi-check-circle', color: 'success', text: 'Supported by its citations' },
  partial: { icon: 'mdi-circle-half-full', color: 'warning', text: 'Only partly supported by its citations' },
  unsupported: { icon: 'mdi-alert-circle', color: 'error', text: 'Not supported by its citations' },
  uncited: { icon: 'mdi-help-circle-outline', color: 'grey', text: 'No citation' },
}

function docLink(p: Pick<ContextPassage, 'documentId' | 'chunkId'>) {
  return { path: `/document/${p.documentId}`, query: { chunk: String(p.chunkId) } }
}
</script>

<template>
  <v-card class="evidence-panel" variant="outlined">
    <div class="d-flex align-center px-4 pt-3 pb-1">
      <v-icon icon="mdi-file-search-outline" size="small" class="mr-2" />
      <span class="text-subtitle-2">Evidence</span>
      <v-spacer />
      <v-btn icon="mdi-close" size="x-small" variant="text" @click="emit('close')" />
    </div>

    <!-- A citation -->
    <template v-if="target.kind === 'citation'">
      <div v-if="passages.get(target.id)" class="px-4 pb-4">
        <template v-for="p in [passages.get(target.id)!]" :key="p.id">
          <div class="d-flex align-center flex-wrap ga-2 mb-2">
            <v-chip size="small" :color="citeNumbers[p.id] ? 'primary' : 'grey'" label>{{ citeNumbers[p.id] ? `[${citeNumbers[p.id]}]` : 'not cited' }}</v-chip>
            <span class="text-body-2 zh">《{{ p.documentTitle }}》</span>
            <span class="text-caption text-medium-emphasis">passage {{ p.chunkOrder + 1 }}</span>
            <v-spacer />
            <v-btn size="x-small" variant="tonal" :to="docLink(p)" prepend-icon="mdi-open-in-app">Open in document</v-btn>
          </div>
          <PassageText :text="p.text" :highlights="p.highlights" :quotes="p.quotes" :subject-id="subjectId" :active-fact-key="activeFact" />
          <div v-if="p.factKeys.length" class="mt-3">
            <div class="text-caption text-medium-emphasis mb-1">Knowledge graph facts extracted from this passage</div>
            <div
              v-for="k in p.factKeys"
              :key="k"
              class="fact"
              :class="{ active: activeFact === k }"
              @mouseenter="activeFact = k"
              @mouseleave="activeFact = null"
            >
              <span class="zh">{{ factTriple(k).from }}</span>
              <span class="edge">{{ factTriple(k).edge }}</span>
              <span class="zh">{{ factTriple(k).to }}</span>
            </div>
          </div>
          <div class="mt-3">
            <div class="text-caption text-medium-emphasis mb-1">Cited by {{ citedBy.length }} sentence{{ citedBy.length === 1 ? '' : 's' }}</div>
            <div v-for="c in citedBy" :key="`${c.section}:${c.sentence}`" class="cited-by" @click="emit('focus', c.section, c.sentence)">
              <v-icon v-if="c.verdict" :icon="VERDICT[c.verdict].icon" :color="VERDICT[c.verdict].color" size="x-small" class="mr-1" />
              {{ c.text }}
            </div>
          </div>
        </template>
      </div>
      <div v-else-if="notes.get(target.id)" class="px-4 pb-4">
        <template v-for="n in [notes.get(target.id)!]" :key="n.id">
          <v-chip size="small" color="info" label class="mb-2">Editor note {{ n.id.slice(1) }} · {{ n.kind }}</v-chip>
          <p v-if="n.quote" class="text-caption text-medium-emphasis mb-1">On “{{ n.quote }}”</p>
          <p class="text-body-2">{{ n.text }}</p>
          <p class="text-caption text-medium-emphasis mt-2">
            Reader feedback cited because no source passage supports this point. It is attributed to the editor, not to the text.
          </p>
        </template>
      </div>
      <div v-else class="px-4 pb-4 text-medium-emphasis">This citation is not in the revision’s context.</div>
    </template>

    <!-- A sentence -->
    <template v-else-if="target.kind === 'sentence' && sentence">
      <div class="px-4 pb-4">
        <p class="text-body-2 mb-2">{{ plainText(sentence.md) }}</p>
        <v-alert
          v-if="sentence.verdict"
          :icon="VERDICT[sentence.verdict].icon"
          :color="VERDICT[sentence.verdict].color"
          variant="tonal"
          density="compact"
          class="mb-3 text-body-2"
        >
          {{ VERDICT[sentence.verdict].text }}
          <span v-if="sentence.verdict !== 'uncited' && sentence.citations.length">
            ({{ (sentence.relevant ?? []).length }} of {{ sentence.citations.length }} citation{{ sentence.citations.length === 1 ? '' : 's' }} relevant)
          </span>
        </v-alert>
        <div v-for="id in sentence.citations" :key="id" class="mb-4">
          <template v-if="passages.get(id)">
            <div class="d-flex align-center ga-2 mb-1">
              <v-chip size="x-small" color="primary" label>[{{ citeNumbers[id] }}]</v-chip>
              <span class="text-caption zh">《{{ passages.get(id)!.documentTitle }}》</span>
              <v-icon
                v-if="sentence.relevant"
                :icon="sentence.relevant.includes(id) ? 'mdi-check' : 'mdi-minus'"
                :color="sentence.relevant.includes(id) ? 'success' : 'grey'"
                size="x-small"
                :title="sentence.relevant.includes(id) ? 'Relevant to the sentence' : 'Judged not relevant to the sentence'"
              />
              <v-spacer />
              <v-btn size="x-small" variant="text" :to="docLink(passages.get(id)!)" icon="mdi-open-in-app" />
            </div>
            <PassageText :text="passages.get(id)!.text" :highlights="passages.get(id)!.highlights" :quotes="passages.get(id)!.quotes" :subject-id="subjectId" />
          </template>
          <template v-else-if="notes.get(id)">
            <v-chip size="x-small" color="info" label class="mb-1">Editor note {{ id.slice(1) }}</v-chip>
            <p class="text-body-2">{{ notes.get(id)!.text }}</p>
          </template>
        </div>
      </div>
    </template>

    <!-- An infobox value (live graph evidence) -->
    <template v-else-if="target.kind === 'infobox'">
      <div class="px-4 pb-4">
        <p class="text-body-2 mb-1">
          <span class="text-medium-emphasis">{{ target.label }}:</span> <span class="zh">{{ target.value.text }}</span>
        </p>
        <p class="text-caption text-medium-emphasis mb-3">From the knowledge graph (current), not from the generated text.</p>
        <div v-if="target.value.quotes.length" class="mb-3">
          <div class="text-caption text-medium-emphasis mb-1">Extracted evidence</div>
          <div v-for="q in target.value.quotes" :key="q" class="quote zh">“{{ q }}”</div>
        </div>
        <v-progress-linear v-if="liveLoading" indeterminate color="primary" class="mb-2" />
        <div v-for="p in livePassages" :key="p.chunkId" class="mb-4">
          <div class="d-flex align-center ga-2 mb-1">
            <span class="text-caption zh">《{{ p.documentTitle }}》 passage {{ p.chunkOrder + 1 }}</span>
            <v-spacer />
            <v-btn size="x-small" variant="text" :to="docLink(p)" icon="mdi-open-in-app" />
          </div>
          <PassageText :text="p.text" :highlights="p.highlights" :quotes="p.quotes" :subject-id="subjectId" />
        </div>
      </div>
    </template>
  </v-card>
</template>

<style scoped>
.evidence-panel {
  max-height: calc(100vh - 120px);
  overflow-y: auto;
}
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.fact {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0 6px 6px 0;
  padding: 2px 8px;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.15);
  border-radius: 12px;
  font-size: 0.85rem;
  cursor: default;
}
.fact.active {
  border-color: rgb(var(--v-theme-warning));
  background: rgba(var(--v-theme-warning), 0.08);
}
.fact .edge {
  font-family: monospace;
  font-size: 0.72rem;
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.cited-by {
  font-size: 0.85rem;
  padding: 4px 6px;
  border-radius: 4px;
  cursor: pointer;
}
.cited-by:hover {
  background: rgba(var(--v-theme-primary), 0.08);
}
.quote {
  font-size: 0.9rem;
  border-left: 3px solid rgba(var(--v-theme-on-surface), 0.2);
  padding-left: 8px;
  margin-bottom: 4px;
}
</style>
