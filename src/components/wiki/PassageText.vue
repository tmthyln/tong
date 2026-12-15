<script setup lang="ts">
/** A source passage with entity mentions highlighted and graph-evidence quotes underlined. */
import { computed } from 'vue'
import type { Span } from '../../../shared/wiki/types'

const props = defineProps<{
  text: string
  highlights: Array<Span & { entityId: number }>
  quotes: Array<Span & { factKey: string }>
  subjectId?: number | null
  /** Quotes of this fact are emphasised. */
  activeFactKey?: string | null
}>()

interface Run {
  text: string
  entity: 'subject' | 'other' | null
  entityId: number | null
  quote: 'active' | 'plain' | null
}

const runs = computed<Run[]>(() => {
  const n = props.text.length
  const entity: Array<Run['entity']> = new Array(n).fill(null)
  const entityId: Array<number | null> = new Array(n).fill(null)
  const quote: Array<Run['quote']> = new Array(n).fill(null)
  for (const h of props.highlights) {
    for (let i = Math.max(0, h.start); i < Math.min(n, h.end); i++) {
      const isSubject = h.entityId === props.subjectId
      if (entity[i] !== 'subject') {
        entity[i] = isSubject ? 'subject' : 'other'
        entityId[i] = h.entityId
      }
    }
  }
  for (const q of props.quotes) {
    const active = q.factKey === props.activeFactKey
    for (let i = Math.max(0, q.start); i < Math.min(n, q.end); i++) if (quote[i] !== 'active') quote[i] = active ? 'active' : 'plain'
  }
  const out: Run[] = []
  for (let i = 0; i < n; i++) {
    const run: Run = { text: props.text.charAt(i), entity: entity[i] ?? null, entityId: entityId[i] ?? null, quote: quote[i] ?? null }
    const last = out[out.length - 1]
    if (last && last.entity === run.entity && last.entityId === run.entityId && last.quote === run.quote) last.text += run.text
    else out.push(run)
  }
  return out
})
</script>

<template>
  <div class="passage-text">
    <span
      v-for="(r, i) in runs"
      :key="i"
      :class="{
        'hl-subject': r.entity === 'subject',
        'hl-entity': r.entity === 'other',
        'hl-quote': r.quote === 'plain',
        'hl-quote-active': r.quote === 'active',
      }"
      >{{ r.text }}</span
    >
  </div>
</template>

<style scoped>
.passage-text {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
  font-size: 1.02rem;
  line-height: 1.85;
  white-space: pre-wrap;
  word-break: break-all;
}
.hl-subject {
  background: rgba(var(--v-theme-primary), 0.22);
  border-radius: 2px;
  font-weight: 600;
}
.hl-entity {
  background: rgba(var(--v-theme-secondary), 0.16);
  border-radius: 2px;
}
.hl-quote {
  text-decoration: underline;
  text-decoration-color: rgba(var(--v-theme-on-surface), 0.45);
  text-underline-offset: 4px;
}
.hl-quote-active {
  text-decoration: underline;
  text-decoration-thickness: 2px;
  text-decoration-color: rgb(var(--v-theme-warning));
  text-underline-offset: 4px;
}
</style>
