<script setup lang="ts">
// One slot of a structural template: empty (anything), a component character,
// or a layout operator with its own slots. Recursive.
import { ref } from 'vue'
import {
  IDS_OPERATOR_ARITY, IDS_OPERATOR_LABELS, type TemplateNode,
} from '../../shared/dictionary/ids-pattern'

export type { TemplateNode } from '../../shared/dictionary/ids-pattern'

const props = defineProps<{
  modelValue: TemplateNode
  label?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: TemplateNode]
}>()

const menuOpen = ref(false)
const charInput = ref('')

function selectOperator(op: string) {
  emit('update:modelValue', { type: 'op', operator: op, children: Array<TemplateNode>(IDS_OPERATOR_ARITY[op]!).fill(null) })
  menuOpen.value = false
}

function clearNode() {
  emit('update:modelValue', null)
}

// A character fills the slot as soon as it is typed or pasted. Latin letters stay
// (pinyin on the way to an IME candidate); mid-composition input is ignored.
function onCharInput(v: string, e?: Event) {
  if (e instanceof InputEvent && e.isComposing) return
  const ch = [...(v ?? '')].find((c) => /\S/.test(c) && !/[a-z0-9?？*]/i.test(c))
  if (ch) {
    emit('update:modelValue', { type: 'char', character: ch })
    charInput.value = ''
  }
}

function updateChild(index: number, child: TemplateNode) {
  if (!props.modelValue || props.modelValue.type !== 'op') return
  const children = [...props.modelValue.children]
  children[index] = child
  emit('update:modelValue', { ...props.modelValue, children })
}
</script>

<template>
  <div class="ids-node">
    <div v-if="label" class="text-caption text-medium-emphasis mb-1">{{ label }}</div>

    <template v-if="modelValue === null">
      <div class="d-flex align-center ga-1">
        <input
          v-model="charInput"
          class="slot-input"
          placeholder="any"
          title="Anything goes here. Type or paste one character to require it"
          lang="zh"
          @input="onCharInput(charInput, $event)"
          @compositionend="onCharInput(charInput)"
        >
        <v-menu v-model="menuOpen" location="bottom start">
          <template #activator="{ props: menuProps }">
            <v-btn v-bind="menuProps" icon="mdi-shape-plus-outline" size="x-small" variant="text" density="comfortable" title="Put a layout in this slot" />
          </template>
          <v-card class="pa-2">
            <div class="text-caption text-medium-emphasis mb-1 px-1">Layout inside this slot</div>
            <div class="op-grid">
              <v-btn
                v-for="op in Object.keys(IDS_OPERATOR_ARITY)"
                :key="op"
                size="small"
                variant="outlined"
                class="op-btn"
                :title="IDS_OPERATOR_LABELS[op]?.name"
                @click="selectOperator(op)"
              >{{ op }}</v-btn>
            </div>
          </v-card>
        </v-menu>
      </div>
    </template>

    <template v-else-if="modelValue.type === 'char'">
      <v-chip variant="flat" color="primary" size="small" class="ids-slot-chip" closable label @click:close="clearNode">
        <span lang="zh">{{ modelValue.character }}</span>
      </v-chip>
    </template>

    <template v-else-if="modelValue.type === 'op'">
      <v-chip variant="flat" color="secondary" size="small" class="ids-slot-chip mb-2" closable label @click:close="clearNode">
        {{ modelValue.operator }}
        <span class="ml-1 text-caption">{{ IDS_OPERATOR_LABELS[modelValue.operator]?.name }}</span>
      </v-chip>
      <div class="ids-children">
        <IdsTemplateNode
          v-for="(child, i) in modelValue.children"
          :key="i"
          :model-value="child"
          :label="IDS_OPERATOR_LABELS[modelValue.operator]?.slots[i] ?? String(i + 1)"
          @update:model-value="updateChild(i, $event)"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.ids-node { display: inline-flex; flex-direction: column; align-items: flex-start; }
.ids-slot-chip { font-size: 1rem; }
.slot-input {
  width: 3em; height: 28px; padding: 0 4px; text-align: center; font-size: 1.1rem;
  border: 1px dashed rgba(var(--v-theme-on-surface), 0.35); border-radius: 6px;
  background: transparent; color: inherit; outline: none;
}
.slot-input::placeholder { font-style: italic; font-size: 0.8rem; color: rgba(var(--v-theme-on-surface), 0.5); }
.slot-input:focus { border-style: solid; border-color: rgb(var(--v-theme-primary)); }
.ids-children {
  display: flex; flex-wrap: wrap; gap: 12px;
  padding-left: 12px; margin-left: 4px;
  border-left: 2px solid rgba(var(--v-theme-on-surface), 0.12);
}
.op-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 4px; }
.op-btn { font-size: 1.1rem; min-width: 0 !important; }
</style>
