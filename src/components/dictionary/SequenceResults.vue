<script setup lang="ts">
// Advanced search results: ranked sequences of words covering the query.
// Click a word to see all its entries; gaps mark text no entry covers.
import { ref, computed, watch } from 'vue'
import DictEntryCard from './DictEntryCard.vue'
import DictPronunciation from '../DictPronunciation.vue'
import type { Sequence, SequenceSegment } from '../../types/dictionary'

const props = defineProps<{ segmentations: Sequence[]; query: string }>()
const emit = defineEmits<{ lookup: [text: string] }>()

const selected = ref<{ row: number; seg: number } | null>(null)
const showAll = ref(false)
watch(() => props.segmentations, () => { selected.value = null; showAll.value = false })

const visible = computed(() => (showAll.value ? props.segmentations : props.segmentations.slice(0, 5)))
const selectedSegment = computed<SequenceSegment | null>(() =>
  selected.value ? props.segmentations[selected.value.row]?.segments[selected.value.seg] ?? null : null)

function toggle(row: number, seg: number) {
  const s = props.segmentations[row]?.segments[seg]
  if (!s || s.kind !== 'word') return
  selected.value = selected.value?.row === row && selected.value.seg === seg ? null : { row, seg }
}

function source(s: SequenceSegment): string | null {
  const src = props.query.slice(s.from, s.to).trim()
  return src && src !== s.text ? src : null
}

// Words of the best reading, so alternatives can highlight only what differs.
const bestWords = computed(() => new Set((props.segmentations[0]?.segments ?? []).map((s) => `${s.from}:${s.to}:${s.text}`)))
function differs(si: number, s: SequenceSegment): boolean {
  return si > 0 && !bestWords.value.has(`${s.from}:${s.to}:${s.text}`)
}

function wordCount(seq: Sequence): number {
  return seq.segments.filter((s) => s.kind === 'word').length
}
</script>

<template>
  <div>
    <v-card
      v-for="(seq, si) in visible"
      :key="si"
      variant="outlined"
      class="mb-3 seq-card"
      :class="{ best: si === 0 }"
    >
      <v-card-text class="pa-3">
        <div class="d-flex align-center mb-2">
          <span class="text-caption font-weight-medium" :class="si === 0 ? 'text-primary' : 'text-medium-emphasis'">
            {{ si === 0 ? 'Most likely' : `Alternative ${si}` }}
          </span>
          <span class="text-caption text-disabled ml-2">{{ wordCount(seq) }} {{ wordCount(seq) === 1 ? 'word' : 'words' }}</span>
        </div>
        <div class="tiles">
          <template v-for="(s, ti) in seq.segments" :key="ti">
            <span v-if="s.kind === 'separator'" class="sep" lang="zh">{{ s.text }}</span>
            <div v-else-if="s.kind === 'unmatched'" class="tile gap">
              <div class="tile-head" lang="zh">{{ s.text }}</div>
              <div class="text-caption text-error">no entry</div>
            </div>
            <button
              v-else
              type="button"
              class="tile word"
              :class="{ active: selected?.row === si && selected?.seg === ti, same: si > 0 && !differs(si, s), diff: differs(si, s) }"
              @click="toggle(si, ti)"
            >
              <div class="tile-head" lang="zh">{{ s.text }}</div>
              <DictPronunciation v-if="s.entries[0]" v-slot="{ text }" :pinyin="s.entries[0].pinyin">
                <div class="text-caption text-primary font-weight-medium">{{ text }}</div>
              </DictPronunciation>
              <div class="tile-def text-caption text-medium-emphasis">{{ s.entries[0]?.definitions[0] }}</div>
              <div v-if="source(s)" class="tile-src text-caption text-disabled">{{ source(s) }}</div>
              <span v-if="s.entries.length > 1" class="tile-more text-caption">+{{ s.entries.length - 1 }}</span>
            </button>
          </template>
        </div>

        <v-expand-transition>
          <div v-if="selected?.row === si && selectedSegment" class="detail mt-3">
            <div class="d-flex align-center mb-1">
              <span class="text-caption text-medium-emphasis">
                {{ selectedSegment.entries.length }} {{ selectedSegment.entries.length === 1 ? 'entry' : 'entries' }} for
                <span lang="zh">{{ selectedSegment.text }}</span>
              </span>
              <v-spacer />
              <v-btn size="small" variant="text" prepend-icon="mdi-magnify" @click="emit('lookup', selectedSegment.text)">
                Words with {{ selectedSegment.text }}
              </v-btn>
            </div>
            <DictEntryCard
              v-for="e in selectedSegment.entries"
              :key="e.id"
              :entry="e"
              :query-text="selectedSegment.text"
              dense
              @lookup="emit('lookup', $event)"
            />
          </div>
        </v-expand-transition>
      </v-card-text>
    </v-card>
    <div v-if="segmentations.length > 5 && !showAll" class="d-flex justify-center mb-4">
      <v-btn variant="text" size="small" @click="showAll = true">Show {{ segmentations.length - 5 }} more alternatives</v-btn>
    </div>
  </div>
</template>

<style scoped>
.seq-card { border-color: rgba(var(--v-border-color), var(--v-border-opacity)); }
.best { border-color: rgba(var(--v-theme-primary), 0.6); border-width: 2px; }
.tile.same { opacity: 0.55; }
.tile.diff { border-color: rgba(var(--v-theme-primary), 0.45); }
.tiles { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
.tile {
  position: relative;
  min-width: 64px;
  max-width: 150px;
  padding: 6px 10px;
  border-radius: 8px;
  text-align: center;
  background: rgba(var(--v-theme-on-surface), 0.04);
  border: 1px solid transparent;
  font: inherit;
  color: inherit;
}
.tile.word { cursor: pointer; }
.tile.word:hover { background: rgba(var(--v-theme-primary), 0.08); }
.tile.word.active { border-color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), 0.1); }
.tile.gap { border: 1px dashed rgb(var(--v-theme-error)); background: transparent; }
.tile-head { font-size: 1.5rem; line-height: 1.2; font-weight: 300; white-space: nowrap; }
.tile-def { overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; line-height: 1.25; }
.tile-src { margin-top: 2px; font-style: italic; }
.tile-more { position: absolute; top: 2px; right: 6px; color: rgba(var(--v-theme-on-surface), 0.45); }
.sep { align-self: center; font-size: 1.3rem; color: rgba(var(--v-theme-on-surface), 0.45); padding: 0 2px; }
.detail { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-top: 8px; }
</style>
