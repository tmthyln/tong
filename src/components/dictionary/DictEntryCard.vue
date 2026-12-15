<script setup lang="ts">
// One dictionary entry: headword (click to swap scripts), pronunciation, numbered senses,
// and (unless dense) a "Similar words" row from the meaning-search index.
import { ref, watch } from 'vue'
import DictHeadword from '../DictHeadword.vue'
import DictPronunciation from '../DictPronunciation.vue'
import type { DictEntry, ScoredEntry, SimilarResponse } from '../../types/dictionary'

const props = defineProps<{
  entry: DictEntry
  /** Query text, so the script it was typed in is shown first. */
  queryText?: string
  dense?: boolean
  /** Hide the "Similar words" toggle. */
  noSimilar?: boolean
}>()

const similarOpen = ref(false)
const similar = ref<ScoredEntry[] | null>(null)
const similarState = ref<'idle' | 'loading' | 'ready' | 'unindexed' | 'error'>('idle')

async function toggleSimilar() {
  similarOpen.value = !similarOpen.value
  if (!similarOpen.value || similarState.value === 'loading' || similarState.value === 'ready') return
  similarState.value = 'loading'
  try {
    const res = await fetch(`/api/dictionary/entry/${props.entry.id}/similar?limit=10`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json() as SimilarResponse
    similar.value = data.results
    similarState.value = data.indexed ? 'ready' : 'unindexed'
  } catch {
    similarState.value = 'error'
  }
}

watch(() => props.entry.id, () => {
  similarOpen.value = false
  similar.value = null
  similarState.value = 'idle'
})

function firstSense(e: DictEntry): string {
  return (e.definitions[0] ?? '').split(' / ')[0]!.replace(/\[[^\]]*\]/g, '')
}

const emit = defineEmits<{ lookup: [text: string] }>()

// "CL:個|个[ge4]" and "see 某某|某某[mou3]" references: make the Chinese clickable.
function splitRefs(def: string): Array<{ text: string; ref?: string }> {
  const out: Array<{ text: string; ref?: string }> = []
  const re = /([\p{Script=Han}·]+)(?:\|([\p{Script=Han}·]+))?\[([^\]]+)\]/gu
  let last = 0
  for (const m of def.matchAll(re)) {
    if (m.index! > last) out.push({ text: def.slice(last, m.index) })
    const simp = m[2] ?? m[1]!
    out.push({ text: `${simp}[${m[3]}]`, ref: simp })
    last = m.index! + m[0].length
  }
  if (last < def.length) out.push({ text: def.slice(last) })
  return out
}
</script>

<template>
  <div class="entry-card" :class="{ dense }">
    <DictHeadword
      v-slot="{ primary, secondary, swap }"
      :traditional="entry.traditional"
      :simplified="entry.simplified"
      :query-text="queryText"
    >
      <div class="headword" :tabindex="secondary ? 0 : -1" role="button" @click="swap" @keydown.enter.prevent="swap">
        <span class="hw-primary" lang="zh">{{ primary }}</span>
        <span v-if="secondary" class="hw-secondary text-medium-emphasis" lang="zh">{{ secondary }}</span>
        <v-tooltip v-if="secondary" activator="parent" location="top">Click to switch simplified / traditional</v-tooltip>
      </div>
    </DictHeadword>
    <div class="body">
      <div class="d-flex align-baseline flex-wrap ga-2 mb-1">
        <DictPronunciation v-slot="{ all }" :pinyin="entry.pinyin">
          <span class="text-body-1 font-weight-medium pron">{{ all[0] }}</span>
          <span v-for="fmt in all.slice(1)" :key="fmt" class="text-caption text-medium-emphasis">{{ fmt }}</span>
        </DictPronunciation>
        <slot name="badges" />
      </div>
      <div class="senses text-body-2">
        <span v-for="(def, i) in entry.definitions" :key="i" class="sense">
          <span v-if="entry.definitions.length > 1" class="sense-n">{{ i + 1 }}</span>
          <template v-for="(part, k) in splitRefs(def)" :key="k">
            <a v-if="part.ref" class="ref" lang="zh" href="#" @click.prevent.stop="emit('lookup', part.ref)">{{ part.text }}</a>
            <template v-else>{{ part.text }}</template>
          </template>
        </span>
      </div>
      <div v-if="!dense && !noSimilar" class="similar mt-1">
        <button
          type="button"
          class="similar-toggle text-caption"
          :aria-expanded="similarOpen"
          :aria-label="`Similar words to ${entry.simplified}`"
          @click="toggleSimilar"
        >
          <v-icon size="14" :icon="similarOpen ? 'mdi-chevron-down' : 'mdi-chevron-right'" />
          Similar words
        </button>
        <div v-if="similarOpen" class="similar-body mt-1">
          <v-progress-linear v-if="similarState === 'loading'" indeterminate height="2" class="my-2" />
          <span v-else-if="similarState === 'unindexed'" class="text-caption text-medium-emphasis">
            Not available yet: build the meaning search index in Settings → Dictionary.
          </span>
          <span v-else-if="similarState === 'error'" class="text-caption text-error">Couldn't load similar words.</span>
          <span v-else-if="similar && !similar.length" class="text-caption text-medium-emphasis">No similar words found.</span>
          <div v-else-if="similar" class="d-flex flex-wrap ga-1">
            <DictHeadword
              v-for="s in similar"
              :key="s.id"
              v-slot="{ primary }"
              :traditional="s.traditional"
              :simplified="s.simplified"
            >
              <v-chip
                size="small"
                variant="tonal"
                class="similar-chip"
                role="link"
                :aria-label="`${primary}: ${firstSense(s)} — look up`"
                @click="emit('lookup', s.simplified)"
              >
                <span lang="zh">{{ primary }}</span>
                <span class="ml-1 text-medium-emphasis similar-gloss">{{ firstSense(s) }}</span>
              </v-chip>
            </DictHeadword>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.entry-card {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.entry-card.dense { padding: 8px 10px; gap: 12px; border: none; }
.headword {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 56px;
  cursor: pointer;
  user-select: none;
}
.hw-primary { font-size: 2rem; line-height: 1.1; font-weight: 300; white-space: nowrap; }
.dense .hw-primary { font-size: 1.5rem; }
.hw-secondary { font-size: 0.8rem; margin-top: 2px; white-space: nowrap; }
.body { min-width: min(240px, 100%); flex: 1; }
.pron { letter-spacing: 0.02em; overflow-wrap: anywhere; }
.senses { line-height: 1.55; }
.sense { margin-right: 0.9em; }
.sense-n {
  display: inline-block; min-width: 1.2em; margin-right: 0.25em;
  font-size: 0.7em; font-weight: 600; text-align: center; vertical-align: 0.1em;
  color: rgba(var(--v-theme-on-surface), 0.5);
}
.ref { color: rgb(var(--v-theme-primary)); cursor: pointer; text-decoration: none; }
.ref:hover { text-decoration: underline; }
.similar-toggle {
  display: inline-flex; align-items: center; gap: 2px; padding: 0; background: none; border: 0; cursor: pointer;
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.similar-toggle:hover, .similar-toggle:focus-visible { color: rgb(var(--v-theme-primary)); }
.similar-gloss { max-width: 16em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
