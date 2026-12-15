<script setup lang="ts">
/** Renders one sentence of the wiki dialect: wikilinks (blue = page, red = no page yet) and numbered citations. */
import { computed } from 'vue'
import { tokenizeInline } from '../../../shared/wiki/inline'
import type { LinkTarget } from '@/composables/useWiki'

const props = defineProps<{
  md: string
  /** Citation id (E3/U1) → display number. */
  citeNumbers: Record<string, number>
  /** Wikilink label → target (resolved through the revision's links). */
  resolveLink: (label: string) => (LinkTarget & { entityId: number }) | null
  activeCitation?: string | null
}>()
const emit = defineEmits<{
  cite: [id: string, el: HTMLElement]
  link: [target: LinkTarget & { entityId: number }]
}>()

const tokens = computed(() => tokenizeInline(props.md))
</script>

<template>
  <template v-for="(t, i) in tokens" :key="i">
    <template v-if="t.kind === 'text'">
      <strong v-if="t.bold && !t.italic">{{ t.text }}</strong>
      <em v-else-if="t.italic && !t.bold">{{ t.text }}</em>
      <strong v-else-if="t.bold && t.italic"><em>{{ t.text }}</em></strong>
      <template v-else>{{ t.text }}</template>
    </template>
    <template v-else-if="t.kind === 'link'">
      <a
        v-if="resolveLink(t.label)"
        href="#"
        class="wikilink"
        :class="{ red: resolveLink(t.label)!.pageId === null, bold: t.bold }"
        :title="`${t.label} · ${resolveLink(t.label)!.type}${resolveLink(t.label)!.pageId === null ? ' · no page yet' : ''}`"
        @click.prevent.stop="emit('link', resolveLink(t.label)!)"
        >{{ t.display }}</a
      >
      <span v-else :class="{ 'font-weight-bold': t.bold }">{{ t.display }}</span>
    </template>
    <sup
      v-else-if="t.kind === 'cite' && citeNumbers[t.id] !== undefined"
      class="cite"
      :class="{ note: t.id.startsWith('U'), active: activeCitation === t.id }"
      :data-cite="t.id"
      @click.stop="emit('cite', t.id, $event.currentTarget as HTMLElement)"
      >[{{ t.id.startsWith('U') ? `note ${t.id.slice(1)}` : citeNumbers[t.id] }}]</sup
    >
  </template>
</template>

<style scoped>
.wikilink {
  color: rgb(var(--v-theme-primary));
  text-decoration: none;
}
.wikilink:hover {
  text-decoration: underline;
}
.wikilink.red {
  color: rgb(var(--v-theme-error));
}
.wikilink.bold {
  font-weight: 700;
}
.cite {
  cursor: pointer;
  color: rgb(var(--v-theme-primary));
  font-size: 0.72em;
  padding: 0 1px;
  user-select: none;
}
.cite.note {
  color: rgb(var(--v-theme-info));
}
.cite.active {
  background: rgba(var(--v-theme-warning), 0.35);
  border-radius: 3px;
}
</style>
