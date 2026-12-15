<script setup lang="ts">
/** One change review: what changed in the graph, what the reviewer decided, and what became of it. */
import { computed, ref } from 'vue'
import type { WikiReview } from '../../../shared/wiki/types'
import { DECISION_COLOR, REVIEW_STATUS_COLOR } from '@/composables/useWiki'

const props = defineProps<{
  review: WikiReview & { pageTitle?: string | null }
  /** Route to the page (index view); omitted on the page itself. */
  pageLink?: object | null
  canEdit: boolean
  busy?: boolean
}>()
const emit = defineEmits<{ apply: []; dismiss: []; createPage: [entityId: number] }>()

const expanded = ref(false)
const lines = computed(() => (expanded.value ? props.review.delta.lines : props.review.delta.lines.slice(0, 4)))
const actionable = computed(() => props.review.status === 'queued' || props.review.status === 'failed')
const statusText: Record<string, string> = {
  pending: 'awaiting review',
  assessed: 'reviewed',
  queued: 'awaiting approval',
  applying: 'applying…',
  applied: 'applied',
  dismissed: 'dismissed',
  failed: 'failed',
}
</script>

<template>
  <div class="review-item">
    <div class="d-flex align-center flex-wrap ga-2">
      <v-chip v-if="review.decision" size="x-small" label :color="DECISION_COLOR[review.decision]">{{ review.decision === 'suggest' ? 'new pages' : review.decision }}</v-chip>
      <v-chip size="x-small" variant="tonal" :color="REVIEW_STATUS_COLOR[review.status]">{{ statusText[review.status] ?? review.status }}</v-chip>
      <router-link v-if="pageLink && review.pageTitle" :to="pageLink" class="zh">{{ review.pageTitle }}</router-link>
      <span class="text-caption text-medium-emphasis">{{ new Date(review.dateCreated).toLocaleString() }} · {{ review.trigger === 'manual' ? 'manual check' : 'graph change' }}</span>
      <v-spacer />
      <template v-if="canEdit && actionable && review.decision !== 'suggest'">
        <v-btn size="x-small" color="primary" variant="tonal" :loading="busy" @click="emit('apply')">{{ review.decision === 'rewrite' ? 'Rewrite' : 'Revise' }}</v-btn>
        <v-btn size="x-small" variant="text" @click="emit('dismiss')">Dismiss</v-btn>
      </template>
    </div>
    <div v-if="review.rationale" class="text-body-2 mt-1">{{ review.rationale }}</div>
    <div v-if="review.error" class="text-caption text-error mt-1">{{ review.error }}</div>
    <div class="lines mt-1">
      <div v-for="(l, i) in lines" :key="i" :class="{ add: l.startsWith('+'), del: l.startsWith('−'), chg: l.startsWith('~') }">{{ l }}</div>
      <a v-if="review.delta.lines.length > 4" href="#" class="text-caption" @click.prevent="expanded = !expanded">
        {{ expanded ? 'fewer' : `${review.delta.lines.length - 4} more changes` }}
      </a>
    </div>
    <div v-if="review.delta.newEntities?.length && canEdit" class="mt-1 d-flex flex-wrap ga-1">
      <v-chip v-for="e in review.delta.newEntities" :key="e.entityId" size="small" prepend-icon="mdi-plus" class="zh" @click="emit('createPage', e.entityId)">{{ e.label }}</v-chip>
    </div>
  </div>
</template>

<style scoped>
.review-item {
  padding: 10px 0;
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.08);
}
.zh {
  font-family: 'Noto Serif SC', 'Songti SC', serif;
}
.lines {
  font-size: 0.82rem;
  font-family: 'Noto Serif SC', monospace;
}
.lines .add {
  color: rgb(var(--v-theme-success));
}
.lines .del {
  color: rgb(var(--v-theme-error));
}
.lines .chg {
  color: rgb(var(--v-theme-warning));
}
</style>
