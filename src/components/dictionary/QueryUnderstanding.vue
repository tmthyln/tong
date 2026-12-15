<script setup lang="ts">
// "Understood as": how the query was read — instant feedback from the shared parser.
import { computed } from 'vue'
import type { ParsedQuery, QueryPart } from '../../../shared/dictionary/query'

const props = defineProps<{ parsed: ParsedQuery }>()

const STYLE: Record<QueryPart['kind'], { color: string; icon: string; label: string }> = {
  hanzi: { color: 'primary', icon: 'mdi-ideogram-cjk', label: 'Chinese' },
  pinyin: { color: 'teal', icon: 'mdi-alphabetical-variant', label: 'pinyin' },
  wildcard: { color: 'orange', icon: 'mdi-asterisk', label: 'wildcard' },
  english: { color: 'indigo', icon: 'mdi-translate', label: 'English' },
  literal: { color: 'grey', icon: 'mdi-format-letter-case', label: 'letters' },
  def: { color: 'deep-purple', icon: 'mdi-filter-outline', label: 'definition contains' },
  sep: { color: 'grey', icon: 'mdi-minus', label: 'separator' },
}

// Consecutive Chinese characters read as one chip.
const chips = computed(() => {
  const out: Array<QueryPart & { count?: number }> = []
  for (const p of props.parsed.parts) {
    const last = out.at(-1)
    if (p.kind === 'hanzi' && last?.kind === 'hanzi' && last.to === p.from) {
      last.text += p.text
      last.to = p.to
    } else if (p.kind !== 'sep') {
      out.push({ ...p })
    }
  }
  return out
})

function pinyinDetail(detail: string | undefined): { main: string; more: number } {
  const readings = (detail ?? '').split(' | ').filter(Boolean)
  return { main: readings[0] ?? '', more: readings.length - 1 }
}
</script>

<template>
  <div v-if="chips.length || parsed.errors.length" class="d-flex flex-wrap align-center ga-1 understood">
    <span class="text-caption text-medium-emphasis mr-1">Understood as</span>
    <v-chip
      v-for="(c, i) in chips"
      :key="i"
      :color="STYLE[c.kind].color"
      :prepend-icon="STYLE[c.kind].icon"
      size="small"
      variant="tonal"
      label
    >
      <template v-if="c.kind === 'pinyin'">
        <span>{{ pinyinDetail(c.detail).main }}</span>
        <span v-if="pinyinDetail(c.detail).more" class="ml-1 text-caption opacity-70">+{{ pinyinDetail(c.detail).more }}</span>
      </template>
      <template v-else-if="c.kind === 'def'"><span class="opacity-70 mr-1">def:</span>{{ c.text }}</template>
      <template v-else><span lang="zh">{{ c.text }}</span></template>
      <v-tooltip activator="parent" location="bottom" max-width="320">
        <div class="font-weight-medium">{{ STYLE[c.kind].label }}</div>
        <div v-if="c.kind === 'pinyin'">
          Syllables: {{ c.detail?.split(' | ').join('  ·  or  ·  ') }}
        </div>
        <div v-else-if="c.detail">{{ c.detail }}</div>
      </v-tooltip>
    </v-chip>
    <v-chip v-for="e in parsed.errors" :key="e" color="error" size="small" variant="tonal" label prepend-icon="mdi-alert-circle-outline">
      {{ e }}
    </v-chip>
  </div>
</template>

<style scoped>
.understood { min-height: 28px; }
</style>
