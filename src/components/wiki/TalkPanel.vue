<script setup lang="ts">
/**
 * A wiki page's talk page (spec §7): threads from readers and agents, editor
 * replies with section proposals (shown as tracked changes against the current
 * revision, with the verifier's marks), accept → incorporate, and the critic.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { plainText } from '../../../shared/wiki/inline'
import { fnv1a } from '../../../shared/wiki/hash'
import type { ContextPassage, TalkPost, TalkThread, WikiRevision } from '../../../shared/wiki/types'
import { authorName, STANCE_COLOR, TALK_STATUS_COLOR, useWiki, type LinkTarget } from '@/composables/useWiki'
import WikiInline from './WikiInline.vue'

const props = defineProps<{
  pageId: number
  revision: WikiRevision | null
  talk: TalkThread[]
  canEdit: boolean
  busy: boolean
  /** Page citation numbers (E-id → number), for passages the page already cites. */
  citeNumbers: Record<string, number>
  resolveLink: (label: string) => (LinkTarget & { entityId: number }) | null
  /** Thread to open (e.g. just created from a selection). */
  focusThreadId?: number | null
}>()
const emit = defineEmits<{
  close: []
  update: [talk: TalkThread[]]
  incorporated: [revisionId: number]
  regenerate: []
  cite: [id: string, el: HTMLElement]
  quote: [section: number | null, quote: string]
  link: [target: LinkTarget & { entityId: number }]
  error: [message: string]
}>()

const api = useWiki()
const filter = ref<'open' | 'all'>('open')
const expanded = ref<number | null>(props.focusThreadId ?? null)
async function reveal(id: number | null | undefined) {
  if (!id) return
  expanded.value = id
  if (!ACTIVE.has(props.talk.find((t) => t.id === id)?.status ?? '')) filter.value = 'all'
  await nextTick()
  document.querySelector(`[data-thread="${id}"]`)?.scrollIntoView({ block: 'nearest' })
}
watch(() => props.focusThreadId, reveal)
onMounted(() => reveal(props.focusThreadId))

/** Threads that still need someone: open, accepted (to incorporate), outdated (to redraft). */
const ACTIVE = new Set(['open', 'accepted', 'outdated'])
const shown = computed(() =>
  [...props.talk]
    .filter((t) => filter.value === 'all' || ACTIVE.has(t.status))
    .sort((a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || b.dateUpdated.localeCompare(a.dateUpdated)),
)
const openCount = computed(() => props.talk.filter((t) => ACTIVE.has(t.status)).length)
const accepted = computed(() => props.talk.filter((t) => t.status === 'accepted'))
const noteable = computed(() => props.talk.filter((t) => t.status === 'open' && t.kind !== 'proposal').length)

const sectionName = (t: { sectionOrdinal: number | null; sectionHeading: string | null }) =>
  t.sectionOrdinal === null ? null : t.sectionHeading ?? 'Lead'

// ── agent requests: poll until the agent has posted ──
const pendingEditor = ref(new Set<number>())
const pendingCritic = ref(false)
/** "Critique and draft fixes": once the critic's threads appear, wait for the editor on each. */
let draftsRequested = false
let poll: ReturnType<typeof setInterval> | null = null
let pollUntil = 0
/** Per thread, the newest post id when the editor was asked: done once the editor posts after it. */
const lastPost = (t: TalkThread) => Math.max(0, ...t.posts.map((p) => p.id))
let baseline: { posts: Map<number, number>; threads: number } = { posts: new Map(), threads: 0 }
function startPolling() {
  baseline = { posts: new Map(props.talk.map((t) => [t.id, lastPost(t)])), threads: props.talk.length }
  pollUntil = Date.now() + 150_000
  if (poll) return
  poll = setInterval(async () => {
    try {
      const talk = await api.talk(props.pageId)
      for (const id of [...pendingEditor.value]) {
        const t = talk.find((x) => x.id === id)
        if (t && t.posts.some((p) => p.author === 'agent:editor' && p.id > (baseline.posts.get(id) ?? 0))) pendingEditor.value.delete(id)
      }
      if (pendingCritic.value && talk.length > baseline.threads) {
        pendingCritic.value = false
        if (draftsRequested) {
          const fresh = talk.filter((t) => !baseline.posts.has(t.id))
          for (const t of fresh) {
            baseline.posts.set(t.id, 0)
            if (!t.posts.some((p) => p.author === 'agent:editor')) pendingEditor.value.add(t.id)
          }
          pollUntil = Date.now() + 60_000 * Math.max(1, fresh.length)
          draftsRequested = false
        }
      }
      emit('update', talk)
      if ((!pendingEditor.value.size && !pendingCritic.value) || Date.now() > pollUntil) stopPolling()
    } catch {
      /* keep polling */
    }
  }, 4000)
}
function stopPolling() {
  if (poll) clearInterval(poll)
  poll = null
  pendingEditor.value.clear()
  pendingCritic.value = false
}
onBeforeUnmount(stopPolling)
/** Ask the editor about a thread (used by the page right after a thread is started). */
async function askEditorById(id: number) {
  const t = props.talk.find((x) => x.id === id)
  if (t) await askEditor(t)
  else if (await act(() => api.askEditor(id))) {
    pendingEditor.value.add(id)
    startPolling()
  }
}
defineExpose({ askEditorById })

async function act<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn()
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err))
    return null
  }
}

async function refresh() {
  const talk = await act(() => api.talk(props.pageId))
  if (talk) emit('update', talk)
}

async function askEditor(t: TalkThread) {
  if (!(await act(() => api.askEditor(t.id)))) return
  pendingEditor.value.add(t.id)
  startPolling()
}
async function askCritic(draft: boolean) {
  if (!(await act(() => api.askCritic(props.pageId, draft)))) return
  pendingCritic.value = true
  draftsRequested = draft
  startPolling()
}

const replies = ref<Record<number, string>>({})
async function sendReply(t: TalkThread, thenAskEditor = false) {
  const body = replies.value[t.id]?.trim()
  if (!body) return
  if (!(await act(() => api.reply(t.id, body)))) return
  replies.value[t.id] = ''
  await refresh()
  if (thenAskEditor) await askEditor(t)
}
async function setStatus(t: TalkThread, status: 'open' | 'resolved' | 'declined') {
  if (await act(() => api.setThreadStatus(t.id, status))) await refresh()
}
async function accept(post: TalkPost) {
  if (await act(() => api.acceptProposal(post.id))) await refresh()
}
const incorporating = ref(false)
async function incorporate() {
  incorporating.value = true
  const r = await act(() => api.incorporate(props.pageId))
  incorporating.value = false
  if (!r) return
  emit('update', r.talk)
  if (r.revisionId) emit('incorporated', r.revisionId)
}

// ── proposals as tracked changes against the current revision ──
interface DiffLine {
  kind: 'kept' | 'added' | 'removed' | 'gap'
  md: string
  verdict?: string
  /** gap: how many unchanged sentences it stands for. */
  count?: number
}
/** Posts whose proposals show every sentence, not just the changes with one sentence of context. */
const fullProposal = ref(new Set<number>())
function collapse(lines: DiffLine[]): DiffLine[] {
  const near = (i: number) => [i - 1, i, i + 1].some((j) => lines[j] && lines[j]!.kind !== 'kept')
  const out: DiffLine[] = []
  for (const [i, l] of lines.entries()) {
    if (l.kind !== 'kept' || near(i)) out.push(l)
    else if (out.at(-1)?.kind === 'gap') out.at(-1)!.count! += 1
    else out.push({ kind: 'gap', md: '', count: 1 })
  }
  return out
}
function proposalDiff(post: TalkPost): Array<{ heading: string; isNew: boolean; outdated: boolean; lines: DiffLine[] }> {
  const p = post.proposal
  if (!p) return []
  return p.sections.map((ps) => {
    const cur = ps.ordinal === null ? null : props.revision?.sections.find((s) => s.ordinal === ps.ordinal)
    const oldPlain = new Set((cur?.sentences ?? []).map((s) => plainText(s.md).trim()))
    const newPlain = new Set(ps.sentences.map((s) => plainText(s.md).trim()))
    const lines: DiffLine[] = []
    let i = 0
    // Walk the new sentences; removed old ones are shown where they used to be (before the next kept one).
    const old = cur?.sentences ?? []
    for (const s of ps.sentences) {
      const plain = plainText(s.md).trim()
      if (oldPlain.has(plain)) {
        while (i < old.length && plainText(old[i]!.md).trim() !== plain) {
          if (!newPlain.has(plainText(old[i]!.md).trim())) lines.push({ kind: 'removed', md: old[i]!.md })
          i++
        }
        i++
        lines.push({ kind: 'kept', md: s.md, verdict: s.verdict })
      } else lines.push({ kind: 'added', md: s.md, verdict: s.verdict })
    }
    for (; i < old.length; i++) if (!newPlain.has(plainText(old[i]!.md).trim())) lines.push({ kind: 'removed', md: old[i]!.md })
    const outdated = !!cur && !!ps.baseFp && !sameSection(cur.md, ps.baseFp)
    return { heading: ps.heading ?? 'Lead', isNew: ps.ordinal === null, outdated, lines: fullProposal.value.has(post.id) ? lines : collapse(lines) }
  })
}
const sameSection = (md: string, fp: string) => fnv1a(md.trim()) === fp

/** Citation numbers for proposals: the page's numbers where it cites the passage, else the raw id number. */
const allCites = computed(() => {
  const out: Record<string, number> = {}
  for (const p of props.revision?.context?.passages ?? []) out[p.id] = props.citeNumbers[p.id] ?? Number(p.id.slice(1))
  for (const t of props.talk) for (const post of t.posts) for (const p of post.proposal?.passages ?? []) out[p.id] ??= Number(p.id.slice(1))
  return out
})
const inlinePassage = ref<{ postId: number; passage: ContextPassage } | null>(null)
function onCite(post: TalkPost | null, id: string, el: HTMLElement) {
  const extra = post?.proposal?.passages.find((p) => p.id === id)
  if (extra && !props.revision?.context?.passages.some((p) => p.id === id)) {
    inlinePassage.value = inlinePassage.value?.passage.id === id ? null : { postId: post!.id, passage: extra }
    return
  }
  emit('cite', id, el)
}

/** Post text with [E#] citations clickable. */
function bodyParts(body: string): Array<{ text: string; cite?: string }> {
  return body.split(/(\[E\d+\])/g).filter(Boolean).map((part) => {
    const m = /^\[(E\d+)\]$/.exec(part)
    return m ? { text: part, cite: m[1] } : { text: part }
  })
}
const isAgent = (a: string | null) => !!a?.startsWith('agent:')
const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString()
}
</script>

<template>
  <v-card variant="outlined" class="pa-4 talk-panel" data-testid="wiki-talk">
    <div class="d-flex align-center mb-1">
      <v-icon icon="mdi-forum-outline" class="mr-2" />
      <div class="text-subtitle-1">Talk</div>
      <span class="text-caption text-medium-emphasis ml-2">{{ openCount }} open</span>
      <v-spacer />
      <v-menu>
        <template #activator="{ props: m }">
          <v-btn v-bind="m" size="small" variant="tonal" prepend-icon="mdi-robot-outline" :loading="pendingCritic" :disabled="!canEdit || !revision" data-testid="wiki-ask-critic">
            Ask the critic
          </v-btn>
        </template>
        <v-list density="compact">
          <v-list-item title="Critique the page" subtitle="Problems become threads" @click="askCritic(false)" />
          <v-list-item title="Critique and draft fixes" subtitle="The editor answers each critique" @click="askCritic(true)" />
        </v-list>
      </v-menu>
      <v-btn icon="mdi-close" size="small" variant="text" title="Close talk" @click="emit('close')" />
    </div>
    <p class="text-caption text-medium-emphasis mb-2">
      Critiques, questions and proposed changes from readers and agents. The editor agent answers a thread with evidence and, when the page should
      change, a proposed section; accepted proposals are spliced in as written.
    </p>

    <v-alert v-if="accepted.length" type="success" variant="tonal" density="compact" class="mb-2">
      <div class="d-flex align-center ga-2">
        <span>{{ accepted.length }} accepted proposal{{ accepted.length === 1 ? '' : 's' }}</span>
        <v-spacer />
        <v-btn size="small" color="success" :loading="incorporating" :disabled="!canEdit || busy" data-testid="wiki-incorporate" @click="incorporate">Incorporate</v-btn>
      </div>
    </v-alert>
    <div v-if="noteable" class="d-flex align-center mb-2 text-caption">
      <span class="text-medium-emphasis">Or regenerate around the {{ noteable }} open thread{{ noteable === 1 ? '' : 's' }} as editor notes.</span>
      <v-btn size="x-small" variant="text" color="primary" :disabled="!canEdit || busy" data-testid="wiki-regenerate-feedback" @click="emit('regenerate')">Regenerate…</v-btn>
    </div>

    <v-btn-toggle v-model="filter" mandatory density="compact" variant="outlined" divided class="mb-2">
      <v-btn value="open" size="small">Open</v-btn>
      <v-btn value="all" size="small">All ({{ talk.length }})</v-btn>
    </v-btn-toggle>
    <p v-if="!shown.length" class="text-body-2 text-medium-emphasis">
      Nothing open. Select text in the article to start a thread, or ask the critic.
    </p>

    <div v-for="t in shown" :key="t.id" class="thread" :data-thread="t.id" :class="{ open: expanded === t.id, inactive: !ACTIVE.has(t.status) }">
      <div class="thread-head" @click="expanded = expanded === t.id ? null : t.id">
        <div class="d-flex align-center ga-1 flex-wrap">
          <v-icon :icon="isAgent(t.author) ? 'mdi-robot-outline' : 'mdi-account-outline'" size="x-small" />
          <v-chip size="x-small" label :color="TALK_STATUS_COLOR[t.status]">{{ t.status }}</v-chip>
          <v-chip size="x-small" label variant="outlined">{{ t.kind }}</v-chip>
          <span v-if="sectionName(t)" class="text-caption text-medium-emphasis">§ {{ sectionName(t) }}</span>
          <v-spacer />
          <span class="text-caption text-medium-emphasis">{{ t.posts.length }} · {{ ago(t.dateUpdated) }}</span>
        </div>
        <div class="text-body-2 topic">{{ t.topic }}</div>
      </div>

      <div v-if="expanded === t.id" class="thread-body">
        <a v-if="t.quote" href="#" class="quote d-block" title="Show in the article" @click.prevent="emit('quote', t.sectionOrdinal, t.quote)">“{{ t.quote }}”</a>
        <div v-for="post in t.posts" :key="post.id" class="post" :class="[post.kind, { agent: isAgent(post.author) }]">
          <div class="d-flex align-center ga-1 text-caption">
            <strong>{{ authorName(post.author) }}</strong>
            <v-chip v-if="post.stance" size="x-small" label :color="STANCE_COLOR[post.stance]">{{ post.stance }}s</v-chip>
            <span class="text-medium-emphasis">{{ ago(post.dateCreated) }}</span>
          </div>
          <div class="text-body-2 post-body">
            <template v-for="(part, i) in bodyParts(post.body)" :key="i">
              <sup v-if="part.cite" class="cite" @click.stop="onCite(post, part.cite, $event.currentTarget as HTMLElement)">[{{ allCites[part.cite] ?? part.cite }}]</sup>
              <template v-else>{{ part.text }}</template>
            </template>
          </div>

          <div v-if="post.proposal" class="proposal">
            <div class="d-flex align-center ga-2 mb-1">
              <span class="text-caption font-weight-medium">Proposed change</span>
              <v-chip v-if="post.proposal.support !== null" size="x-small" label :color="post.proposal.support >= 0.9 ? 'success' : post.proposal.support >= 0.7 ? 'warning' : 'error'">
                {{ Math.round(post.proposal.support * 100) }}% supported
              </v-chip>
              <v-chip v-if="post.proposal.invalidCitations.length" size="x-small" label color="warning" :title="post.proposal.invalidCitations.join(', ')">
                {{ post.proposal.invalidCitations.length }} unknown citation{{ post.proposal.invalidCitations.length === 1 ? '' : 's' }} dropped
              </v-chip>
            </div>
            <div v-for="(sec, si) in proposalDiff(post)" :key="si" class="proposal-section">
              <div class="text-caption text-medium-emphasis">
                {{ sec.isNew ? 'New section' : 'Section' }} “{{ sec.heading }}”
                <span v-if="sec.outdated" class="text-warning"> · changed since this was drafted</span>
              </div>
              <template v-for="(l, li) in sec.lines" :key="li">
                <a v-if="l.kind === 'gap'" href="#" class="gap" @click.prevent="fullProposal.add(post.id)">… {{ l.count }} unchanged sentence{{ l.count === 1 ? '' : 's' }} … </a>
                <span v-else :class="['pl', l.kind, l.verdict ? `v-${l.verdict}` : '']"
                ><WikiInline :md="l.md" :cite-numbers="allCites" :resolve-link="resolveLink" @cite="(id, el) => onCite(post, id, el)" @link="(x) => emit('link', x)" />{{ ' ' }}</span
                >
              </template>
            </div>
            <div v-if="inlinePassage?.postId === post.id" class="inline-passage zh">
              <div class="text-caption text-medium-emphasis">[{{ inlinePassage.passage.id }}] 《{{ inlinePassage.passage.documentTitle }}》 (new passage)</div>
              {{ inlinePassage.passage.text }}
            </div>
            <div class="mt-1">
              <v-chip v-if="t.acceptedPostId === post.id" size="x-small" color="success" prepend-icon="mdi-check">{{ t.status === 'incorporated' ? `in revision` : 'accepted' }}</v-chip>
              <v-btn
                v-else-if="t.status === 'open' || t.status === 'outdated' || t.status === 'accepted'"
                size="x-small"
                color="success"
                variant="tonal"
                prepend-icon="mdi-check"
                :disabled="!canEdit"
                data-testid="wiki-accept-proposal"
                @click="accept(post)"
                >Accept</v-btn
              >
            </div>
          </div>
        </div>

        <div v-if="pendingEditor.has(t.id)" class="text-caption text-medium-emphasis my-2">
          <v-progress-circular indeterminate size="12" width="2" class="mr-1" /> The editor is checking the sources…
        </div>
        <template v-if="canEdit && ACTIVE.has(t.status)">
          <v-textarea v-model="replies[t.id]" rows="2" auto-grow density="compact" variant="outlined" hide-details placeholder="Reply…" class="mt-2" />
          <div class="d-flex ga-1 mt-1 flex-wrap">
            <v-btn size="x-small" variant="tonal" :disabled="!replies[t.id]?.trim()" @click="sendReply(t)">Reply</v-btn>
            <v-btn size="x-small" variant="tonal" prepend-icon="mdi-robot-outline" :loading="pendingEditor.has(t.id)" data-testid="wiki-ask-editor" @click="replies[t.id]?.trim() ? sendReply(t, true) : askEditor(t)">
              {{ replies[t.id]?.trim() ? 'Reply and ask the editor' : 'Ask the editor' }}
            </v-btn>
            <v-spacer />
            <v-btn size="x-small" variant="text" @click="setStatus(t, 'resolved')">Resolve</v-btn>
            <v-btn size="x-small" variant="text" @click="setStatus(t, 'declined')">Decline</v-btn>
          </div>
        </template>
        <div v-else-if="canEdit && t.status !== 'incorporated'" class="mt-1">
          <v-btn size="x-small" variant="text" @click="setStatus(t, 'open')">Reopen</v-btn>
        </div>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.thread {
  border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  padding: 6px 0;
}
.thread.inactive .topic {
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.thread-head {
  cursor: pointer;
}
.topic {
  margin-top: 2px;
}
.thread-body {
  padding: 4px 0 4px 8px;
  border-left: 2px solid rgba(var(--v-theme-primary), 0.4);
  margin-top: 4px;
}
.quote {
  font-style: italic;
  color: rgba(var(--v-theme-on-surface), 0.7);
  margin-bottom: 6px;
  text-decoration: none;
}
.post {
  margin: 6px 0;
}
.post.status .post-body {
  font-style: italic;
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.post-body {
  white-space: pre-wrap;
}
.post.agent .post-body {
  background: rgba(var(--v-theme-primary), 0.05);
  border-radius: 4px;
  padding: 4px 6px;
}
.cite {
  cursor: pointer;
  color: rgb(var(--v-theme-primary));
}
.proposal {
  margin-top: 6px;
  padding: 6px 8px;
  border: 1px dashed rgba(var(--v-theme-success), 0.6);
  border-radius: 4px;
}
.proposal-section {
  margin-bottom: 6px;
  font-size: 0.875rem;
  line-height: 1.5;
}
.gap {
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.8rem;
  text-decoration: none;
}
.pl.added {
  background: rgba(var(--v-theme-success), 0.15);
}
.pl.removed {
  background: rgba(var(--v-theme-error), 0.1);
  text-decoration: line-through;
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.pl.v-unsupported {
  text-decoration: underline wavy rgb(var(--v-theme-error));
}
.pl.v-partial {
  text-decoration: underline wavy rgb(var(--v-theme-warning));
}
.inline-passage {
  font-size: 0.85rem;
  background: rgba(var(--v-theme-on-surface), 0.04);
  padding: 4px 6px;
  border-radius: 4px;
  margin-top: 4px;
}
</style>
