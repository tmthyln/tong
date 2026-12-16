<script setup lang="ts">
/** Graph-built infobox: every value links to its entity and opens its evidence. */
import { computed, ref } from 'vue'
import type { InfoboxRow, InfoboxValue } from '../../../shared/wiki/types'
import type { LinkTarget } from '@/composables/useWiki'

const props = defineProps<{
  title: string
  subtitle?: string | null
  rows: InfoboxRow[]
  links: Record<string, LinkTarget>
  /** Show only this many rows until expanded (used when the infobox spans a narrow column). */
  maxRows?: number
}>()
const expanded = ref(false)
const shown = computed(() => (props.maxRows && !expanded.value ? props.rows.slice(0, props.maxRows) : props.rows))
const hidden = computed(() => props.rows.length - shown.value.length)
const emit = defineEmits<{
  evidence: [label: string, value: InfoboxValue]
  link: [target: LinkTarget & { entityId: number }]
}>()

function target(id: number | null): (LinkTarget & { entityId: number }) | null {
  const t = id === null ? undefined : props.links[id]
  return t && id !== null ? { ...t, entityId: id } : null
}
</script>

<template>
  <v-card class="infobox" variant="outlined" density="compact">
    <div class="infobox-title">
      <div class="zh text-h6">{{ title }}</div>
      <div v-if="subtitle" class="text-body-2 text-medium-emphasis">{{ subtitle }}</div>
    </div>
    <table>
      <tbody>
        <tr v-for="row in shown" :key="row.label">
          <th>{{ row.label }}</th>
          <td>
            <span v-for="(v, i) in row.values" :key="i" class="value">
              <a
                v-if="target(v.entityId)"
                href="#"
                class="zh wikilink"
                :class="{ red: target(v.entityId)!.pageId === null }"
                :title="target(v.entityId)!.preferredTranslation ?? undefined"
                @click.prevent="emit('link', target(v.entityId)!)"
                >{{ v.text }}</a
              >
              <span v-else class="zh">{{ v.text }}</span>
              <sup v-if="v.chunkIds.length" class="ev" title="Show evidence" @click="emit('evidence', row.label, v)">◆</sup>
              <span v-if="i < row.values.length - 1">, </span>
            </span>
          </td>
        </tr>
      </tbody>
    </table>
    <div class="text-caption text-medium-emphasis px-3 pb-2 d-flex">
      <span>From the knowledge graph · ◆ evidence</span>
      <v-spacer />
      <a v-if="hidden > 0" href="#" @click.prevent="expanded = true">Show {{ hidden }} more</a>
      <a v-else-if="maxRows && expanded" href="#" @click.prevent="expanded = false">Show fewer</a>
    </div>
  </v-card>
</template>

<style scoped>
.infobox {
  font-size: 0.86rem;
}
.infobox-title {
  text-align: center;
  padding: 10px 12px 6px;
  background: rgba(var(--v-theme-primary), 0.08);
}
table {
  width: 100%;
  border-collapse: collapse;
}
th {
  text-align: left;
  vertical-align: top;
  padding: 4px 8px 4px 12px;
  white-space: nowrap;
  font-weight: 600;
  width: 1%;
}
td {
  padding: 4px 12px 4px 4px;
}
tr + tr {
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.08);
}
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.wikilink {
  color: rgb(var(--v-theme-primary));
  text-decoration: none;
}
.wikilink.red {
  color: rgb(var(--v-theme-error));
}
.ev {
  cursor: pointer;
  color: rgba(var(--v-theme-on-surface), 0.45);
  font-size: 0.6rem;
  margin-left: 1px;
}
.ev:hover {
  color: rgb(var(--v-theme-primary));
}
</style>
