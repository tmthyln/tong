<script setup lang="ts">
// Query syntax reference with clickable examples, per text mode.
defineProps<{ mode: 'basic' | 'advanced' | 'meaning' }>()
const emit = defineEmits<{ try: [query: string] }>()

interface Row { example: string; text: string }

const BASIC: Array<{ title: string; rows: Row[] }> = [
  {
    title: 'Type anything',
    rows: [
      { example: '水', text: 'Chinese (simplified or traditional): the word, then words starting with it, then containing it' },
      { example: 'shui', text: 'Pinyin in any tone — spaces optional (nihao), tones as numbers or marks (shui3, shuǐ); type ü as v (lv4)' },
      { example: 'water', text: 'English: common words whose first meaning matches come first' },
      { example: 'fan', text: 'Valid pinyin that is also English shows both, in separate groups' },
    ],
  },
  {
    title: 'Be precise',
    rows: [
      { example: '水*', text: '* any characters (here: starting with 水). With * or ? only that exact pattern is shown' },
      { example: '?水', text: '? exactly one character or syllable' },
      { example: '?3?4', text: 'Tones only: two-syllable words in tones 3 then 4' },
      { example: '一?一?', text: 'Patterns like 一…一… idioms' },
      { example: 'shui def:river', text: 'def: — results must have this word in a definition' },
      { example: '"long"', text: 'Quotes (or en:) — English only;  py: — pinyin only' },
    ],
  },
]

const ADVANCED: Array<{ title: string; rows: Row[] }> = [
  {
    title: 'Find the words in a phrase',
    rows: [
      { example: '我们今天去图书馆', text: 'Chinese text is split into the most likely sequence of words' },
      { example: 'woaini', text: 'Pinyin works too, with or without spaces and tones' },
      { example: '你好，世界！', text: 'Paste whole sentences — punctuation is kept' },
    ],
  },
  {
    title: 'Mix and match',
    rows: [
      { example: '我qu北京', text: 'Characters and pinyin together' },
      { example: '喝[water]', text: '[english] — one word with this meaning' },
      { example: 'drink water', text: 'Bare English words each stand for one word' },
      { example: '我?你', text: '? one character inside a word,  * any characters' },
    ],
  },
]

const MEANING: Array<{ title: string; rows: Row[] }> = [
  {
    title: 'Describe it',
    rows: [
      { example: 'someone who is afraid of his wife', text: 'Describe a meaning in plain English — no syntax needed' },
      { example: 'worrying about things that will never happen', text: 'Works for idioms and set phrases too' },
      { example: '形容很小气的人', text: 'Or describe it in Chinese' },
    ],
  },
  {
    title: 'Find similar words',
    rows: [
      { example: 'cheerful', text: 'One English word: Chinese words with that meaning, synonyms included' },
      { example: '高兴', text: 'A Chinese word: its near-synonyms' },
      { example: 'fridge', text: 'Finds 冰箱 even though its definition says "refrigerator"' },
    ],
  },
]

const SECTIONS = { basic: BASIC, advanced: ADVANCED, meaning: MEANING }
</script>

<template>
  <v-card variant="tonal" color="surface-variant" class="mb-4 help">
    <v-card-text class="pa-3">
      <div class="help-cols">
        <div v-for="section in SECTIONS[mode]" :key="section.title">
          <div class="text-caption font-weight-bold text-uppercase text-medium-emphasis mb-1">{{ section.title }}</div>
          <div v-for="row in section.rows" :key="row.example" class="help-row">
            <v-chip size="small" variant="outlined" class="example" label @click="emit('try', row.example)">{{ row.example }}</v-chip>
            <span class="text-body-2 text-medium-emphasis">{{ row.text }}</span>
          </div>
        </div>
      </div>
      <div v-if="mode === 'meaning'" class="text-caption text-medium-emphasis mt-2">
        Suggestions come from an AI model and are checked against CC-CEDICT, so every result is a real dictionary entry.
        Use the chips above to show only characters, words or idioms.
      </div>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.help-cols { display: grid; grid-template-columns: 1fr; gap: 12px; }
@media (min-width: 760px) { .help-cols { grid-template-columns: 1fr 1fr; } }
.help-row { display: flex; align-items: baseline; gap: 8px; margin: 4px 0; }
.example { flex-shrink: 0; font-family: inherit; cursor: pointer; }
</style>
