<script setup lang="ts">
// One dictionary entry: headword (click to swap scripts), pronunciation, numbered senses.
import DictHeadword from '../DictHeadword.vue'
import DictPronunciation from '../DictPronunciation.vue'
import type { DictEntry } from '../../types/dictionary'

defineProps<{
  entry: DictEntry
  /** Query text, so the script it was typed in is shown first. */
  queryText?: string
  dense?: boolean
}>()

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
</style>
