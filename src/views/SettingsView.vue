<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'

interface NodeType {
  id: number
  name: string
  definition: string
  examples: string[]
  version: number
}

interface EdgeType {
  id: number
  name: string
  reverseName: string | null
  definition: string
  examples: string[]
  version: number
}

const nodeTypes = ref<NodeType[]>([])
const edgeTypes = ref<EdgeType[]>([])
const loading = ref(false)

// Node type editing
const nodeDialog = ref(false)
const editingNodeType = ref<NodeType | null>(null)
const nodeForm = ref({ name: '', definition: '' })
const newNodeExample = ref('')

// Edge type editing
const edgeDialog = ref(false)
const editingEdgeType = ref<EdgeType | null>(null)
const edgeForm = ref({ name: '', reverseName: '', definition: '' })
const newEdgeExample = ref('')

// Delete confirmation
const deleteDialog = ref(false)
const deleteTarget = ref<{ kind: 'node' | 'edge'; id: number; name: string } | null>(null)

async function fetchAll() {
  loading.value = true
  try {
    const [nodeRes, edgeRes] = await Promise.all([
      fetch('/api/graph-types/node-type'),
      fetch('/api/graph-types/edge-type'),
    ])
    nodeTypes.value = await nodeRes.json()
    edgeTypes.value = await edgeRes.json()
  } finally {
    loading.value = false
  }
}

// ── Node Types ──────────────────────────────────────────────

function openNewNodeType() {
  editingNodeType.value = null
  nodeForm.value = { name: '', definition: '' }
  newNodeExample.value = ''
  nodeDialog.value = true
}

function openEditNodeType(nt: NodeType) {
  editingNodeType.value = nt
  nodeForm.value = { name: nt.name, definition: nt.definition }
  newNodeExample.value = ''
  nodeDialog.value = true
}

async function saveNodeType() {
  if (!nodeForm.value.name.trim() || !nodeForm.value.definition.trim()) return

  if (editingNodeType.value) {
    await fetch(`/api/graph-types/node-type/${editingNodeType.value.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(nodeForm.value),
    })
  } else {
    await fetch('/api/graph-types/node-type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(nodeForm.value),
    })
  }
  nodeDialog.value = false
  await fetchAll()
}

async function addNodeExample(nodeTypeId: number) {
  if (!newNodeExample.value.trim()) return
  await fetch(`/api/graph-types/node-type/${nodeTypeId}/example`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ example: newNodeExample.value }),
  })
  newNodeExample.value = ''
  await fetchAll()
}

async function removeNodeExample(nodeTypeId: number, example: string) {
  await fetch(`/api/graph-types/node-type/${nodeTypeId}/example`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ example }),
  })
  await fetchAll()
}

// ── Edge Types ──────────────────────────────────────────────

function openNewEdgeType() {
  editingEdgeType.value = null
  edgeForm.value = { name: '', reverseName: '', definition: '' }
  newEdgeExample.value = ''
  edgeDialog.value = true
}

function openEditEdgeType(et: EdgeType) {
  editingEdgeType.value = et
  edgeForm.value = { name: et.name, reverseName: et.reverseName || '', definition: et.definition }
  newEdgeExample.value = ''
  edgeDialog.value = true
}

async function saveEdgeType() {
  if (!edgeForm.value.name.trim() || !edgeForm.value.definition.trim()) return

  const payload = {
    name: edgeForm.value.name,
    reverseName: edgeForm.value.reverseName.trim() || null,
    definition: edgeForm.value.definition,
  }

  if (editingEdgeType.value) {
    await fetch(`/api/graph-types/edge-type/${editingEdgeType.value.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } else {
    await fetch('/api/graph-types/edge-type', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  }
  edgeDialog.value = false
  await fetchAll()
}

async function addEdgeExample(edgeTypeId: number) {
  if (!newEdgeExample.value.trim()) return
  await fetch(`/api/graph-types/edge-type/${edgeTypeId}/example`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ example: newEdgeExample.value }),
  })
  newEdgeExample.value = ''
  await fetchAll()
}

async function removeEdgeExample(edgeTypeId: number, example: string) {
  await fetch(`/api/graph-types/edge-type/${edgeTypeId}/example`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ example }),
  })
  await fetchAll()
}

// ── Delete ──────────────────────────────────────────────────

function confirmDelete(kind: 'node' | 'edge', id: number, name: string) {
  deleteTarget.value = { kind, id, name }
  deleteDialog.value = true
}

async function executeDelete() {
  if (!deleteTarget.value) return
  const { kind, id } = deleteTarget.value
  const path = kind === 'node' ? 'node-type' : 'edge-type'
  await fetch(`/api/graph-types/${path}/${id}`, { method: 'DELETE' })
  deleteDialog.value = false
  deleteTarget.value = null
  await fetchAll()
}

// ── Dictionary Refresh ───────────────────────────────────────

interface CharIdsRefreshJob {
  jobId: string
  status: 'running' | 'completed' | 'failed'
  totalChars: number | null
  processedChars: number
  percent: number | null
  startedAt: string
  completedAt: string | null
  error: string | null
}

const charIdsRefreshJob = ref<CharIdsRefreshJob | null>(null)
const charIdsRefreshStarting = ref(false)
let charIdsPollTimer: ReturnType<typeof setTimeout> | null = null

function stopCharIdsPolling() {
  if (charIdsPollTimer) {
    clearTimeout(charIdsPollTimer)
    charIdsPollTimer = null
  }
}

async function pollCharIdsJob(jobId: string) {
  const res = await fetch(`/api/dictionary/components/refresh/${jobId}`)
  if (!res.ok) return
  const job = await res.json() as CharIdsRefreshJob
  charIdsRefreshJob.value = job
  if (job.status !== 'running') stopCharIdsPolling()
}

function scheduleCharIdsPoll(jobId: string) {
  charIdsPollTimer = setTimeout(async () => {
    await pollCharIdsJob(jobId)
    if (charIdsPollTimer !== null) scheduleCharIdsPoll(jobId)
  }, 2000)
}

async function startCharIdsRefresh() {
  charIdsRefreshStarting.value = true
  try {
    const res = await fetch('/api/dictionary/components/refresh', { method: 'POST' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { jobId } = await res.json() as { jobId: string }
    charIdsRefreshJob.value = {
      jobId,
      status: 'running',
      totalChars: null,
      processedChars: 0,
      percent: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      error: null,
    }
    stopCharIdsPolling()
    scheduleCharIdsPoll(jobId)
  } finally {
    charIdsRefreshStarting.value = false
  }
}

interface CharDataRefreshJob {
  jobId: string
  status: 'running' | 'completed' | 'failed'
  stage: 'frequencies' | 'characters' | 'finishing' | null
  total: number | null
  processed: number
  percent: number | null
  error: string | null
}

const charDataJob = ref<CharDataRefreshJob | null>(null)
const charDataStarting = ref(false)
let charDataPollTimer: ReturnType<typeof setTimeout> | null = null

const CHAR_DATA_STAGES: Record<string, string> = {
  frequencies: 'Loading word frequencies…',
  characters: 'Loading character data…',
  finishing: 'Finishing…',
}

function stopCharDataPolling() {
  if (charDataPollTimer) {
    clearTimeout(charDataPollTimer)
    charDataPollTimer = null
  }
}

function scheduleCharDataPoll(jobId: string) {
  charDataPollTimer = setTimeout(async () => {
    const res = await fetch(`/api/dictionary/char-data/refresh/${jobId}`)
    if (res.ok) {
      charDataJob.value = await res.json() as CharDataRefreshJob
      if (charDataJob.value.status !== 'running') stopCharDataPolling()
    }
    if (charDataPollTimer !== null) scheduleCharDataPoll(jobId)
  }, 2000)
}

async function startCharDataRefresh() {
  charDataStarting.value = true
  try {
    const res = await fetch('/api/dictionary/char-data/refresh', { method: 'POST' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { jobId } = await res.json() as { jobId: string }
    charDataJob.value = { jobId, status: 'running', stage: null, total: null, processed: 0, percent: null, error: null }
    stopCharDataPolling()
    scheduleCharDataPoll(jobId)
  } finally {
    charDataStarting.value = false
  }
}

// Meaning-search index (DICT_VECTORS): one embedding per CEDICT entry.
interface VectorsJob {
  jobId: string
  status: 'running' | 'completed' | 'failed'
  stage: 'planning' | 'embedding' | 'cleanup' | null
  total: number | null
  processed: number
  removed: number
  percent: number | null
  error: string | null
}

const vectorsJob = ref<VectorsJob | null>(null)
/** How much of the dictionary the meaning index covers, and when it last changed. */
const vectorsStatus = ref<{ vectors: number; entries: number; vectorsUpdatedAt: string | null } | null>(null)

async function loadVectorsStatus() {
  try {
    const res = await fetch('/api/dictionary/stats')
    if (res.ok) vectorsStatus.value = await res.json() as { vectors: number; entries: number; vectorsUpdatedAt: string | null }
  } catch { /* optional */ }
}
const vectorsStarting = ref(false)
let vectorsPollTimer: ReturnType<typeof setTimeout> | null = null

const VECTOR_STAGES: Record<string, string> = {
  planning: 'Finding entries to embed…',
  embedding: 'Embedding entries…',
  cleanup: 'Removing vectors of deleted entries…',
}

function stopVectorsPolling() {
  if (vectorsPollTimer) {
    clearTimeout(vectorsPollTimer)
    vectorsPollTimer = null
  }
}

function scheduleVectorsPoll(jobId: string) {
  vectorsPollTimer = setTimeout(async () => {
    const res = await fetch(`/api/dictionary/vectors/refresh/${jobId}`)
    if (res.ok) {
      vectorsJob.value = await res.json() as VectorsJob
      if (vectorsJob.value.status !== 'running') { stopVectorsPolling(); void loadVectorsStatus() }
    }
    if (vectorsPollTimer !== null) scheduleVectorsPoll(jobId)
  }, 3000)
}

async function startVectorsRefresh() {
  vectorsStarting.value = true
  try {
    const res = await fetch('/api/dictionary/vectors/refresh', { method: 'POST' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { jobId } = await res.json() as { jobId: string }
    vectorsJob.value = { jobId, status: 'running', stage: null, total: null, processed: 0, removed: 0, percent: null, error: null }
    stopVectorsPolling()
    scheduleVectorsPoll(jobId)
  } finally {
    vectorsStarting.value = false
  }
}

interface RefreshJob {
  jobId: string
  status: 'running' | 'completed' | 'failed'
  totalEntries: number | null
  processedEntries: number
  percent: number | null
  startedAt: string
  completedAt: string | null
  error: string | null
}

const refreshJob = ref<RefreshJob | null>(null)
const refreshStarting = ref(false)
let pollTimer: ReturnType<typeof setInterval> | null = null

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

async function pollJob(jobId: string) {
  const res = await fetch(`/api/dictionary/refresh/${jobId}`)
  if (!res.ok) return
  const job = await res.json() as RefreshJob
  refreshJob.value = job
  if (job.status !== 'running') stopPolling()
}

async function startRefresh() {
  refreshStarting.value = true
  try {
    const res = await fetch('/api/dictionary/refresh', { method: 'POST' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { jobId } = await res.json() as { jobId: string }
    refreshJob.value = {
      jobId,
      status: 'running',
      totalEntries: null,
      processedEntries: 0,
      percent: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      error: null,
    }
    stopPolling()
    pollTimer = setInterval(() => pollJob(jobId), 2000)
  } finally {
    refreshStarting.value = false
  }
}

onMounted(() => { void fetchAll(); void loadVectorsStatus() })
onUnmounted(() => {
  stopPolling()
  stopCharIdsPolling()
  stopCharDataPolling()
  stopVectorsPolling()
})
</script>

<template>
  <div class="w-100 pa-4">
    <h1 class="text-h4 mb-6">Settings</h1>

    <v-progress-linear v-if="loading" indeterminate class="mb-4" />

    <!-- Node Types -->
    <div class="d-flex align-center mb-3">
      <h2 class="text-h5">Node Types</h2>
      <v-spacer />
      <v-btn prepend-icon="mdi-plus" variant="tonal" size="small" @click="openNewNodeType">
        Add Node Type
      </v-btn>
    </div>

    <v-card v-if="nodeTypes.length === 0 && !loading" variant="outlined" class="mb-6">
      <v-card-text class="text-center text-medium-emphasis">
        No node types defined
      </v-card-text>
    </v-card>

    <v-expansion-panels variant="accordion" class="mb-6">
      <v-expansion-panel v-for="nt in nodeTypes" :key="nt.id">
        <v-expansion-panel-title>
          <span class="font-weight-medium">{{ nt.name }}</span>
          <span class="text-caption text-medium-emphasis ml-2">v{{ nt.version }}</span>
          <template #actions="{ expanded }">
            <v-btn
              icon="mdi-pencil"
              variant="text"
              size="x-small"
              class="mr-1"
              @click.stop="openEditNodeType(nt)"
            />
            <v-btn
              icon="mdi-delete"
              variant="text"
              size="x-small"
              color="error"
              class="mr-2"
              @click.stop="confirmDelete('node', nt.id, nt.name)"
            />
            <v-icon :icon="expanded ? 'mdi-chevron-up' : 'mdi-chevron-down'" />
          </template>
        </v-expansion-panel-title>
        <v-expansion-panel-text>
          <div class="text-body-2 mb-3">{{ nt.definition }}</div>
          <div class="text-subtitle-2 mb-1">Examples</div>
          <v-chip
            v-for="ex in nt.examples"
            :key="ex"
            closable
            size="small"
            class="mr-1 mb-1"
            @click:close="removeNodeExample(nt.id, ex)"
          >
            {{ ex }}
          </v-chip>
          <div v-if="nt.examples.length === 0" class="text-body-2 text-medium-emphasis mb-2">
            No examples
          </div>
          <div class="d-flex align-center mt-2" style="max-width: 400px">
            <v-text-field
              v-model="newNodeExample"
              density="compact"
              variant="outlined"
              placeholder="Add example..."
              hide-details
              @keydown.enter="addNodeExample(nt.id)"
            />
            <v-btn
              icon="mdi-plus"
              variant="text"
              size="small"
              class="ml-1"
              @click="addNodeExample(nt.id)"
            />
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <!-- Edge Types -->
    <div class="d-flex align-center mb-3">
      <h2 class="text-h5">Edge Types</h2>
      <v-spacer />
      <v-btn prepend-icon="mdi-plus" variant="tonal" size="small" @click="openNewEdgeType">
        Add Edge Type
      </v-btn>
    </div>

    <v-card v-if="edgeTypes.length === 0 && !loading" variant="outlined" class="mb-6">
      <v-card-text class="text-center text-medium-emphasis">
        No edge types defined
      </v-card-text>
    </v-card>

    <v-expansion-panels variant="accordion" class="mb-6">
      <v-expansion-panel v-for="et in edgeTypes" :key="et.id">
        <v-expansion-panel-title>
          <span class="font-weight-medium">{{ et.name }}</span>
          <span class="text-caption text-medium-emphasis ml-2">v{{ et.version }}</span>
          <span v-if="et.reverseName" class="text-medium-emphasis ml-2">
            (reverse: {{ et.reverseName }})
          </span>
          <template #actions="{ expanded }">
            <v-btn
              icon="mdi-pencil"
              variant="text"
              size="x-small"
              class="mr-1"
              @click.stop="openEditEdgeType(et)"
            />
            <v-btn
              icon="mdi-delete"
              variant="text"
              size="x-small"
              color="error"
              class="mr-2"
              @click.stop="confirmDelete('edge', et.id, et.name)"
            />
            <v-icon :icon="expanded ? 'mdi-chevron-up' : 'mdi-chevron-down'" />
          </template>
        </v-expansion-panel-title>
        <v-expansion-panel-text>
          <div class="text-body-2 mb-3">{{ et.definition }}</div>
          <div class="text-subtitle-2 mb-1">Examples</div>
          <v-chip
            v-for="ex in et.examples"
            :key="ex"
            closable
            size="small"
            class="mr-1 mb-1"
            @click:close="removeEdgeExample(et.id, ex)"
          >
            {{ ex }}
          </v-chip>
          <div v-if="et.examples.length === 0" class="text-body-2 text-medium-emphasis mb-2">
            No examples
          </div>
          <div class="d-flex align-center mt-2" style="max-width: 400px">
            <v-text-field
              v-model="newEdgeExample"
              density="compact"
              variant="outlined"
              placeholder="Add example..."
              hide-details
              @keydown.enter="addEdgeExample(et.id)"
            />
            <v-btn
              icon="mdi-plus"
              variant="text"
              size="small"
              class="ml-1"
              @click="addEdgeExample(et.id)"
            />
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <!-- Dictionary -->
    <h2 class="text-h5 mb-3">Dictionary</h2>
    <v-card variant="outlined" class="mb-4">
      <v-card-text>
        <div class="d-flex align-start justify-space-between ga-4 flex-wrap">
          <div>
            <div class="text-body-1 font-weight-medium mb-1">CEDICT Refresh</div>
            <div class="text-body-2 text-medium-emphasis">
              Download and import the latest CC-CEDICT data into the dictionary.
              This replaces existing entries with updated definitions.
            </div>
          </div>
          <v-btn
            prepend-icon="mdi-refresh"
            variant="tonal"
            :loading="refreshStarting"
            :disabled="refreshJob?.status === 'running'"
            @click="startRefresh"
          >
            Refresh Dictionary
          </v-btn>
        </div>

        <!-- Job status -->
        <template v-if="refreshJob">
          <v-divider class="my-4" />

          <!-- Running -->
          <template v-if="refreshJob.status === 'running'">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-2 font-weight-medium">Importing…</span>
              <span class="text-caption text-medium-emphasis">
                <template v-if="refreshJob.totalEntries">
                  {{ refreshJob.processedEntries.toLocaleString() }} / {{ refreshJob.totalEntries.toLocaleString() }} entries
                </template>
                <template v-else>Starting…</template>
              </span>
            </div>
            <v-progress-linear
              :model-value="refreshJob.percent ?? 0"
              :indeterminate="refreshJob.percent === null"
              color="primary"
              rounded
              height="6"
            />
          </template>

          <!-- Completed -->
          <v-alert
            v-else-if="refreshJob.status === 'completed'"
            type="success"
            variant="tonal"
            density="compact"
            icon="mdi-check-circle-outline"
          >
            <span class="text-body-2">
              Import complete —
              {{ refreshJob.processedEntries.toLocaleString() }} entries processed.
            </span>
          </v-alert>

          <!-- Failed -->
          <v-alert
            v-else-if="refreshJob.status === 'failed'"
            type="error"
            variant="tonal"
            density="compact"
            icon="mdi-alert-circle-outline"
          >
            <span class="text-body-2">{{ refreshJob.error ?? 'Refresh failed.' }}</span>
          </v-alert>
        </template>
      </v-card-text>
    </v-card>

    <v-card variant="outlined" class="mb-8">
      <v-card-text>
        <div class="d-flex align-start justify-space-between ga-4 flex-wrap">
          <div>
            <div class="text-body-1 font-weight-medium mb-1">Meaning search index</div>
            <div class="text-body-2 text-medium-emphasis">
              Embed every dictionary entry (EmbeddingGemma → Vectorize) for search by meaning and "Similar words".
              Only new or changed entries are embedded; re-run after a dictionary refresh. The first run takes a few minutes.
            </div>
            <div v-if="vectorsStatus" class="text-caption text-medium-emphasis mt-1">
              <template v-if="vectorsStatus.vectors">
                {{ vectorsStatus.vectors.toLocaleString() }} of {{ vectorsStatus.entries.toLocaleString() }} entries indexed<template v-if="vectorsStatus.vectorsUpdatedAt">,
                last updated {{ new Date(vectorsStatus.vectorsUpdatedAt.replace(' ', 'T') + 'Z').toLocaleDateString() }}</template>
                (entries that are only cross-references have no vector).
              </template>
              <template v-else>Not built yet.</template>
            </div>
          </div>
          <v-btn
            prepend-icon="mdi-refresh"
            variant="tonal"
            :loading="vectorsStarting"
            :disabled="vectorsJob?.status === 'running'"
            @click="startVectorsRefresh"
          >
            Update
          </v-btn>
        </div>
        <template v-if="vectorsJob">
          <v-divider class="my-4" />
          <template v-if="vectorsJob.status === 'running'">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-2 font-weight-medium">{{ VECTOR_STAGES[vectorsJob.stage ?? ''] ?? 'Starting…' }}</span>
              <span v-if="vectorsJob.total" class="text-caption text-medium-emphasis">
                {{ vectorsJob.processed.toLocaleString() }} / {{ vectorsJob.total.toLocaleString() }} entries
              </span>
            </div>
            <v-progress-linear
              :model-value="vectorsJob.percent ?? 0"
              :indeterminate="vectorsJob.percent === null"
              color="primary"
              rounded
              height="6"
            />
          </template>
          <v-alert v-else-if="vectorsJob.status === 'completed'" type="success" variant="tonal" density="compact" icon="mdi-check-circle-outline">
            <span class="text-body-2">
              Index up to date — {{ vectorsJob.processed.toLocaleString() }} entries embedded<template v-if="vectorsJob.removed">, {{ vectorsJob.removed.toLocaleString() }} removed</template>.
            </span>
          </v-alert>
          <v-alert v-else-if="vectorsJob.status === 'failed'" type="error" variant="tonal" density="compact" icon="mdi-alert-circle-outline">
            <span class="text-body-2">{{ vectorsJob.error ?? 'Update failed.' }}</span>
          </v-alert>
        </template>
      </v-card-text>
    </v-card>

    <!-- Character Structure -->
    <h2 class="text-h5 mb-3">Character Structure</h2>
    <v-card variant="outlined" class="mb-4">
      <v-card-text>
        <div class="d-flex align-start justify-space-between ga-4 flex-wrap">
          <div>
            <div class="text-body-1 font-weight-medium mb-1">Frequencies, strokes &amp; radicals</div>
            <div class="text-body-2 text-medium-emphasis">
              Download word frequencies (jieba, ~350K words) and Unihan stroke counts and radicals (~100K characters).
              Ranks dictionary results and segmentations, and enables stroke and radical filters. Full replacement.
            </div>
          </div>
          <v-btn
            prepend-icon="mdi-refresh"
            variant="tonal"
            :loading="charDataStarting"
            :disabled="charDataJob?.status === 'running'"
            @click="startCharDataRefresh"
          >
            Refresh
          </v-btn>
        </div>
        <template v-if="charDataJob">
          <v-divider class="my-4" />
          <template v-if="charDataJob.status === 'running'">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-2 font-weight-medium">{{ CHAR_DATA_STAGES[charDataJob.stage ?? ''] ?? 'Downloading…' }}</span>
              <span v-if="charDataJob.total" class="text-caption text-medium-emphasis">
                {{ charDataJob.processed.toLocaleString() }} / {{ charDataJob.total.toLocaleString() }} rows
              </span>
            </div>
            <v-progress-linear
              :model-value="charDataJob.percent ?? 0"
              :indeterminate="charDataJob.percent === null"
              color="primary"
              rounded
              height="6"
            />
          </template>
          <v-alert v-else-if="charDataJob.status === 'completed'" type="success" variant="tonal" density="compact" icon="mdi-check-circle-outline">
            <span class="text-body-2">Import complete — {{ charDataJob.processed.toLocaleString() }} rows loaded.</span>
          </v-alert>
          <v-alert v-else-if="charDataJob.status === 'failed'" type="error" variant="tonal" density="compact" icon="mdi-alert-circle-outline">
            <span class="text-body-2">{{ charDataJob.error ?? 'Refresh failed.' }}</span>
          </v-alert>
        </template>
      </v-card-text>
    </v-card>
    <v-card variant="outlined" class="mb-8">
      <v-card-text>
        <div class="d-flex align-start justify-space-between ga-4 flex-wrap">
          <div>
            <div class="text-body-1 font-weight-medium mb-1">IDS Refresh</div>
            <div class="text-body-2 text-medium-emphasis">
              Download and import character decomposition data (IDS) from the CJKVI project.
              Enables structural component queries. Full replacement (~88K characters).
            </div>
          </div>
          <v-btn
            prepend-icon="mdi-refresh"
            variant="tonal"
            :loading="charIdsRefreshStarting"
            :disabled="charIdsRefreshJob?.status === 'running'"
            @click="startCharIdsRefresh"
          >
            Refresh
          </v-btn>
        </div>

        <!-- Job status -->
        <template v-if="charIdsRefreshJob">
          <v-divider class="my-4" />

          <!-- Running -->
          <template v-if="charIdsRefreshJob.status === 'running'">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-2 font-weight-medium">Importing…</span>
              <span class="text-caption text-medium-emphasis">
                <template v-if="charIdsRefreshJob.totalChars">
                  {{ charIdsRefreshJob.processedChars.toLocaleString() }} / {{ charIdsRefreshJob.totalChars.toLocaleString() }} characters
                </template>
                <template v-else>Starting…</template>
              </span>
            </div>
            <v-progress-linear
              :model-value="charIdsRefreshJob.percent ?? 0"
              :indeterminate="charIdsRefreshJob.percent === null"
              color="primary"
              rounded
              height="6"
            />
          </template>

          <!-- Completed -->
          <v-alert
            v-else-if="charIdsRefreshJob.status === 'completed'"
            type="success"
            variant="tonal"
            density="compact"
            icon="mdi-check-circle-outline"
          >
            <span class="text-body-2">
              Import complete —
              {{ charIdsRefreshJob.processedChars.toLocaleString() }} characters processed.
            </span>
          </v-alert>

          <!-- Failed -->
          <v-alert
            v-else-if="charIdsRefreshJob.status === 'failed'"
            type="error"
            variant="tonal"
            density="compact"
            icon="mdi-alert-circle-outline"
          >
            <span class="text-body-2">{{ charIdsRefreshJob.error ?? 'Refresh failed.' }}</span>
          </v-alert>
        </template>
      </v-card-text>
    </v-card>

    <!-- Node Type Dialog -->
    <v-dialog v-model="nodeDialog" max-width="500">
      <v-card>
        <v-card-title>{{ editingNodeType ? 'Edit' : 'New' }} Node Type</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="nodeForm.name"
            label="Name"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-textarea
            v-model="nodeForm.definition"
            label="Definition"
            variant="outlined"
            density="compact"
            rows="3"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="nodeDialog = false">Cancel</v-btn>
          <v-btn
            variant="flat"
            color="primary"
            :disabled="!nodeForm.name.trim() || !nodeForm.definition.trim()"
            @click="saveNodeType"
          >
            Save
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Edge Type Dialog -->
    <v-dialog v-model="edgeDialog" max-width="500">
      <v-card>
        <v-card-title>{{ editingEdgeType ? 'Edit' : 'New' }} Edge Type</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="edgeForm.name"
            label="Name"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-text-field
            v-model="edgeForm.reverseName"
            label="Reverse Name (optional)"
            variant="outlined"
            density="compact"
            class="mb-3"
          />
          <v-textarea
            v-model="edgeForm.definition"
            label="Definition"
            variant="outlined"
            density="compact"
            rows="3"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="edgeDialog = false">Cancel</v-btn>
          <v-btn
            variant="flat"
            color="primary"
            :disabled="!edgeForm.name.trim() || !edgeForm.definition.trim()"
            @click="saveEdgeType"
          >
            Save
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Delete Confirmation -->
    <v-dialog v-model="deleteDialog" max-width="400">
      <v-card>
        <v-card-title>Delete {{ deleteTarget?.kind === 'node' ? 'Node' : 'Edge' }} Type</v-card-title>
        <v-card-text>
          Delete <strong>{{ deleteTarget?.name }}</strong> and all its examples?
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="deleteDialog = false">Cancel</v-btn>
          <v-btn variant="flat" color="error" @click="executeDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>