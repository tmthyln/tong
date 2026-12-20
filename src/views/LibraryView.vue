<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import KnowledgeScopePicker from '@/components/KnowledgeScopePicker.vue'
import { naturalCompare } from '../../shared/natural-order'

interface Document {
  id: number
  title: string | null
  original_doc_filename: string
  original_doc_mimetype: string
  date_uploaded: string
  date_last_accessed: string | null
  extracted_doc_char_count: number | null
  extracted_doc_unique_char_count: number | null
  processing_status: 'pending' | 'processing' | 'ready' | 'failed'
  /** Failed preprocessing steps (kind + error) when processing_status is 'failed'. */
  processing_failures?: { kind: string; error: string | null }[]
}

/** The name the tree shows: the extracted title, else the uploaded filename. */
function displayName(doc: Pick<Document, 'title' | 'original_doc_filename'>): string {
  return doc.title || doc.original_doc_filename
}

// Every format the ingest pipeline reads (server/lib/extract-content.ts).
const UPLOAD_ACCEPT = [
  '.txt', '.md', '.markdown', '.pdf', '.docx', '.odt', '.html', '.htm', '.xml', '.csv',
  '.xlsx', '.xlsm', '.xlsb', '.xls', '.ods', '.numbers',
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.svg',
  'text/plain', 'text/markdown',
].join(',')

const TYPE_LABELS: Record<string, string> = {
  'text/plain': 'text',
  'text/markdown': 'markdown',
  'text/html': 'web page',
  'text/csv': 'CSV',
  'text/xml': 'XML',
  'application/xml': 'XML',
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.oasis.opendocument.text': 'ODT',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'Excel',
  'application/vnd.ms-excel.sheet.binary.macroenabled.12': 'Excel',
  'application/vnd.ms-excel': 'Excel',
  'application/vnd.oasis.opendocument.spreadsheet': 'ODS',
  'application/vnd.apple.numbers': 'Numbers',
}

function typeLabel(mimetype: string): string {
  if (TYPE_LABELS[mimetype]) return TYPE_LABELS[mimetype]
  if (mimetype.startsWith('image/')) return 'image'
  // Unknown: the most specific part of the subtype (vnd.foo.bar+zip -> bar).
  return mimetype.split('/').pop()?.split(/[.+]/).filter(Boolean).pop() ?? mimetype
}

interface TreeNode {
  id: string
  name: string
  type: 'folder' | 'document'
  groupType?: string
  children?: TreeNode[]
  documentId?: number
  charCount?: number
}

interface Folder {
  id: number
  name: string
  parentId: number | null
  groupType: string
  knowledgeScopeId: number | null
}

const documents = ref<Document[]>([])

const recentDocuments = computed(() =>
  [...documents.value]
    .filter((d) => d.date_last_accessed)
    .sort(
      (a, b) =>
        new Date(b.date_last_accessed!).getTime() - new Date(a.date_last_accessed!).getTime(),
    )
    .slice(0, 9),
)
const loading = ref(false)
const fetchError = ref<string | null>(null)

const directoryTree = ref<TreeNode[]>([])
const treeLoading = ref(false)
const treeError = ref<string | null>(null)
// Remember which folders are expanded, so coming back from a chapter doesn't
// collapse the book being read.
const OPEN_FOLDERS_KEY = 'tong:library:openFolders'
function loadOpenFolders(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_FOLDERS_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}
const openFolders = ref<string[]>(loadOpenFolders())
watch(openFolders, (value) => {
  try {
    localStorage.setItem(OPEN_FOLDERS_KEY, JSON.stringify(value))
  } catch {
    // storage unavailable: expansion just isn't remembered
  }
})

interface FolderRef {
  id: number
  name: string
}

/** Each document's containing folder, read off the tree. */
const folderOfDocument = computed(() => {
  const map = new Map<number, FolderRef>()
  const walk = (nodes: TreeNode[], parent: FolderRef | null) => {
    for (const node of nodes) {
      if (node.type === 'document') {
        if (parent && node.documentId !== undefined) map.set(node.documentId, parent)
      } else {
        walk(node.children ?? [], { id: folderIdOf(node), name: node.name })
      }
    }
  }
  walk(directoryTree.value, null)
  return map
})

function folderIdOf(node: TreeNode): number {
  return parseInt(node.id.replace('group-', ''), 10)
}

function countDocuments(node: TreeNode): number {
  return (node.children ?? []).reduce(
    (n, child) => n + (child.type === 'document' ? 1 : countDocuments(child)),
    0,
  )
}

// Create folder dialog
const createFolderDialog = ref(false)
const newFolderName = ref('')
const newFolderType = ref<string>('collection')
const newFolderScopeId = ref<number | null>(null)
const folderTypes = [
  { title: 'Book', value: 'book' },
  { title: 'Series', value: 'series' },
  { title: 'Collection', value: 'collection' },
]
const newFolderParentId = ref<number | null>(null)
const creatingFolder = ref(false)
const createFolderError = ref<string | null>(null)

// Move to folder dialog
const moveToFolderDialog = ref(false)
const folders = ref<Folder[]>([])
const selectedDocument = ref<Document | null>(null)
const selectedFolderId = ref<number | null>(null)
const currentFolderId = ref<number | null>(null)
const currentFolderName = computed(() =>
  currentFolderId.value === null ? null : (folderPaths.value.get(currentFolderId.value) ?? null),
)

/** Each folder's path from the root ("Series / Book"), so same-named folders are told apart. */
const folderPaths = computed(() => {
  const byId = new Map(folders.value.map((f) => [f.id, f]))
  const paths = new Map<number, string>()
  for (const folder of folders.value) {
    const names: string[] = []
    const seen = new Set<number>()
    let cursor: Folder | undefined = folder
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      names.unshift(cursor.name)
      cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId)
    }
    paths.set(folder.id, names.join(' / '))
  }
  return paths
})

interface FolderOption extends Folder {
  path: string
}
const sortedFolders = computed<FolderOption[]>(() =>
  folders.value
    .map((f) => ({ ...f, path: folderPaths.value.get(f.id) ?? f.name }))
    .sort((a, b) => naturalCompare(a.path, b.path)),
)

/** The folder and everything inside it: where it cannot be moved to. */
function folderAndDescendants(folderId: number): Set<number> {
  const out = new Set<number>([folderId])
  let grew = true
  while (grew) {
    grew = false
    for (const f of folders.value) {
      if (f.parentId !== null && out.has(f.parentId) && !out.has(f.id)) {
        out.add(f.id)
        grew = true
      }
    }
  }
  return out
}

// Move folder dialog
const moveFolderDialog = ref(false)
const moveFolderTarget = ref<FolderRef | null>(null)
const moveFolderParentId = ref<number | null>(null)
const moveFolderCurrentParentId = ref<number | null>(null)
const movingFolder = ref(false)
const moveFolderError = ref<string | null>(null)
const moveFolderOptions = computed(() => {
  if (!moveFolderTarget.value) return sortedFolders.value
  const excluded = folderAndDescendants(moveFolderTarget.value.id)
  return sortedFolders.value.filter((f) => !excluded.has(f.id))
})
const moveFolderCurrentPath = computed(() =>
  moveFolderCurrentParentId.value === null
    ? null
    : (folderPaths.value.get(moveFolderCurrentParentId.value) ?? null),
)
const movingDocument = ref(false)
const moveError = ref<string | null>(null)

// Assign to knowledge scope dialog
interface ScopeOption {
  id: number
  display: string
}
const assignScopeDialog = ref(false)
const scopeOptions = ref<ScopeOption[]>([])
const selectedScopeId = ref<number | null>(null)
const initialScopeId = ref<number | null>(null)
const assigningScope = ref(false)
const assignScopeError = ref<string | null>(null)
const scopeIsPermanent = computed(() => initialScopeId.value !== null)
const currentScopeLabel = computed(() => {
  const id = initialScopeId.value
  if (id === null) return ''
  return scopeOptions.value.find((s) => s.id === id)?.display.trim() ?? `Scope #${id}`
})

// Context menu state
const contextMenu = ref(false)
const contextMenuX = ref(0)
const contextMenuY = ref(0)
const contextMenuTarget = ref<TreeNode | null>(null)

// Rename folder dialog
const renameFolderDialog = ref(false)
const renameFolderName = ref('')
const renameFolderScopeId = ref<number | null>(null)
const renamingFolder = ref(false)
const renameFolderError = ref<string | null>(null)

// Upload to folder
const folderFileInput = ref<HTMLInputElement | null>(null)
const uploadTargetFolderId = ref<number | null>(null)

const headers = [
  {
    title: 'Title',
    key: 'title',
    value: (doc: Document) => displayName(doc),
    sortable: true,
    sort: naturalCompare,
  },
  {
    title: 'Folder',
    key: 'folder',
    value: (doc: Document) => folderOfDocument.value.get(doc.id)?.name ?? '',
    sortable: true,
    sort: naturalCompare,
  },
  { title: 'Type', key: 'original_doc_mimetype', sortable: true },
  { title: 'Status', key: 'processing_status', sortable: true },
  { title: 'Uploaded', key: 'date_uploaded', sortable: true },
  { title: 'Last Accessed', key: 'date_last_accessed', sortable: true },
  { title: 'Actions', key: 'actions', sortable: false, nowrap: true },
]

const documentSearch = ref('')
// Match the title, filename or folder, ignoring case.
function filterDocument(_value: unknown, query: string, item?: { raw: Document }): boolean {
  if (!item) return false
  const q = query.trim().toLowerCase()
  if (!q) return true
  const doc = item.raw
  return [displayName(doc), doc.original_doc_filename, folderOfDocument.value.get(doc.id)?.name ?? '']
    .some((s) => s.toLowerCase().includes(q))
}

const statusChipColor: Record<Document['processing_status'], string> = {
  pending: 'grey',
  processing: 'blue',
  ready: 'green',
  failed: 'error',
}

const statusChipLabel: Record<Document['processing_status'], string> = {
  pending: 'Pending',
  processing: 'Processing',
  ready: 'Ready',
  failed: 'Failed',
}

const STEP_LABELS: Record<string, string> = {
  document_stored: 'Text extraction',
  chunk_embedding: 'Embedding',
  entity_extraction: 'Entity extraction',
  coreference_resolution: 'Coreference',
  relationship_extraction: 'Relationship extraction',
  initial_translation: 'Initial translation',
  initial_translation_refinement: 'Translation refinement',
}

function failureSummary(doc: Document): string {
  return (doc.processing_failures ?? [])
    .map((f) => `${STEP_LABELS[f.kind] ?? f.kind} failed${f.error ? `: ${f.error}` : ''}`)
    .join('\n')
}

// Retry re-runs ingestion from scratch, which the server allows only while the
// document has no chunks — i.e. when text extraction itself failed.
function canRetry(doc: Document): boolean {
  return (
    doc.processing_status === 'failed' &&
    (doc.processing_failures ?? []).some((f) => f.kind === 'document_stored')
  )
}

const retryingIds = ref(new Set<number>())

async function retryIngest(doc: Document) {
  retryingIds.value = new Set(retryingIds.value).add(doc.id)
  uploadError.value = null
  uploadSuccess.value = null
  try {
    const response = await fetch(`/api/library/document/${doc.id}/reingest`, { method: 'POST' })
    const result = (await response.json().catch(() => ({}))) as { error?: string }
    if (!response.ok) throw new Error(result.error || `Retry failed (HTTP ${response.status})`)
    uploadSuccess.value = `Processing “${displayName(doc)}” again.`
    await fetchDocuments()
  } catch (err) {
    uploadError.value = err instanceof Error ? err.message : 'Retry failed'
  } finally {
    const next = new Set(retryingIds.value)
    next.delete(doc.id)
    retryingIds.value = next
  }
}

function downloadDocument(doc: Document) {
  const link = document.createElement('a')
  link.href = `/api/library/document/${doc.id}/original`
  link.download = doc.original_doc_filename
  link.click()
}

// The endpoint pages (at most 100 per request); the table sorts and filters
// client-side, so it needs every document, not just the most recent page.
async function fetchAllDocuments(): Promise<Document[]> {
  const all: Document[] = []
  let nextToken: string | null = null
  do {
    const params = new URLSearchParams({ limit: '100' })
    if (nextToken) params.set('nextToken', nextToken)
    const response = await fetch(`/api/library/document?${params}`)
    if (!response.ok) {
      throw new Error('Failed to fetch documents')
    }
    const data = (await response.json()) as { documents: Document[]; nextToken: string | null }
    all.push(...data.documents)
    nextToken = data.nextToken
  } while (nextToken)
  return all
}

async function fetchDocuments({ quiet = false } = {}) {
  if (!quiet) {
    loading.value = true
    lastStatusChange = Date.now()
  }
  fetchError.value = null
  try {
    const previous = new Map(documents.value.map((d) => [d.id, d.processing_status]))
    documents.value = await fetchAllDocuments()
    // Character counts in the tree appear once extraction finishes.
    if (quiet && documents.value.some((d) => previous.get(d.id) !== d.processing_status)) {
      lastStatusChange = Date.now()
      void fetchDirectoryTree({ quiet: true })
    }
  } catch (err) {
    fetchError.value = err instanceof Error ? err.message : 'Failed to load documents'
  } finally {
    loading.value = false
    scheduleStatusRefresh()
  }
}

// While any document is still being ingested, poll so its status chip moves on
// without a reload. Stop once nothing has changed for a while (a workflow that
// dies without recording a failure would otherwise be polled forever). A
// "Failed" seen just after a change gets a short grace period: between two
// pipeline steps a partial failure can look final for a moment.
const STATUS_POLL_MS = 5000
const STATUS_POLL_IDLE_LIMIT_MS = 10 * 60 * 1000
const FAILED_GRACE_MS = 60 * 1000
let statusTimer: ReturnType<typeof setTimeout> | null = null
let lastStatusChange = Date.now()

function scheduleStatusRefresh() {
  if (statusTimer) clearTimeout(statusTimer)
  statusTimer = null
  const sinceChange = Date.now() - lastStatusChange
  const inFlight = documents.value.some(
    (d) =>
      d.processing_status === 'pending' ||
      d.processing_status === 'processing' ||
      (d.processing_status === 'failed' && sinceChange < FAILED_GRACE_MS),
  )
  if (!inFlight || sinceChange > STATUS_POLL_IDLE_LIMIT_MS) return
  statusTimer = setTimeout(() => void fetchDocuments({ quiet: true }), STATUS_POLL_MS)
}

onBeforeUnmount(() => {
  if (statusTimer) clearTimeout(statusTimer)
})

async function fetchDirectoryTree({ quiet = false } = {}) {
  if (!quiet) treeLoading.value = true
  treeError.value = null
  try {
    const response = await fetch('/api/library')
    if (!response.ok) {
      throw new Error('Failed to fetch directory tree')
    }
    const data = await response.json()
    directoryTree.value = data.tree
  } catch (err) {
    treeError.value = err instanceof Error ? err.message : 'Failed to load directory tree'
  } finally {
    treeLoading.value = false
  }
}

async function openCreateFolderDialog(parentId: number | null = null) {
  newFolderName.value = ''
  newFolderType.value = 'collection'
  newFolderScopeId.value = null
  newFolderParentId.value = parentId
  createFolderError.value = null
  await Promise.all([fetchScopes(), fetchFolders()])
  createFolderDialog.value = true
}

function openCreateSubfolderDialog() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'folder') return
  const parentId = folderIdOf(contextMenuTarget.value)
  contextMenu.value = false
  openCreateFolderDialog(parentId)
}

/** Expand a folder in the tree, so a folder just put inside it is in view. */
function expandFolder(folderId: number | null) {
  if (folderId === null) return
  const node = `group-${folderId}`
  if (!openFolders.value.includes(node)) openFolders.value = [...openFolders.value, node]
}

async function createFolder() {
  if (!newFolderName.value.trim()) {
    createFolderError.value = 'Folder name is required'
    return
  }

  creatingFolder.value = true
  createFolderError.value = null

  try {
    const response = await fetch('/api/library/folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newFolderName.value.trim(),
        groupType: newFolderType.value,
        knowledgeScopeId: newFolderScopeId.value,
        parentId: newFolderParentId.value,
      }),
    })

    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to create folder')
    }

    createFolderDialog.value = false
    expandFolder(newFolderParentId.value)
    newFolderName.value = ''
    newFolderType.value = 'collection'
    newFolderScopeId.value = null
    newFolderParentId.value = null
    await fetchDirectoryTree()
  } catch (err) {
    createFolderError.value = err instanceof Error ? err.message : 'Failed to create folder'
  } finally {
    creatingFolder.value = false
  }
}

async function fetchFolders() {
  try {
    const response = await fetch('/api/library/folder')
    if (!response.ok) {
      throw new Error('Failed to fetch folders')
    }
    const data = await response.json()
    folders.value = data.folders
  } catch (err) {
    console.error('Failed to fetch folders:', err)
  }
}

function openMoveDialog(doc: Document) {
  selectedDocument.value = doc
  // Start from where the document is, so "Move" never silently means "to the root".
  currentFolderId.value = folderOfDocument.value.get(doc.id)?.id ?? null
  selectedFolderId.value = currentFolderId.value
  moveError.value = null
  fetchFolders()
  moveToFolderDialog.value = true
}

async function moveDocumentToFolder() {
  if (!selectedDocument.value) return

  movingDocument.value = true
  moveError.value = null

  try {
    const response = await fetch(`/api/library/document/${selectedDocument.value.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: selectedFolderId.value }),
    })

    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to move document')
    }

    moveToFolderDialog.value = false
    selectedDocument.value = null
    await fetchDirectoryTree()
  } catch (err) {
    moveError.value = err instanceof Error ? err.message : 'Failed to move document'
  } finally {
    movingDocument.value = false
  }
}

// Context menu functions
function openContextMenu(event: MouseEvent, item: TreeNode) {
  event.preventDefault()
  contextMenuTarget.value = item
  contextMenuX.value = event.clientX
  contextMenuY.value = event.clientY
  contextMenu.value = true
}

// The row's ⋮ button: same menu, for touch and keyboard users (and anyone who
// wouldn't think to right-click), anchored under the button.
function openContextMenuFromButton(event: Event, item: TreeNode) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  contextMenuTarget.value = item
  contextMenuX.value = rect.left
  contextMenuY.value = rect.bottom
  contextMenu.value = true
}

async function openRenameFolderDialog() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'folder') return
  const folderId = parseInt(contextMenuTarget.value.id.replace('group-', ''), 10)
  renameFolderError.value = null
  contextMenu.value = false
  await Promise.all([fetchScopes(), fetchFolders()])
  const folder = folders.value.find((f) => f.id === folderId)
  renameFolderName.value = folder?.name || contextMenuTarget.value.name
  renameFolderScopeId.value = folder?.knowledgeScopeId ?? null
  renameFolderDialog.value = true
}

async function renameFolder() {
  if (!contextMenuTarget.value) return
  const folderId = parseInt(contextMenuTarget.value.id.replace('group-', ''), 10)

  if (!renameFolderName.value.trim()) {
    renameFolderError.value = 'Folder name is required'
    return
  }

  renamingFolder.value = true
  renameFolderError.value = null

  try {
    const response = await fetch(`/api/library/folder/${folderId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: renameFolderName.value.trim(),
        knowledgeScopeId: renameFolderScopeId.value,
      }),
    })

    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to rename folder')
    }

    renameFolderDialog.value = false
    await fetchDirectoryTree()
    await fetchFolders()
  } catch (err) {
    renameFolderError.value = err instanceof Error ? err.message : 'Failed to rename folder'
  } finally {
    renamingFolder.value = false
  }
}

async function openMoveFolderDialog() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'folder') return
  const target = { id: folderIdOf(contextMenuTarget.value), name: contextMenuTarget.value.name }
  contextMenu.value = false
  moveFolderTarget.value = target
  moveFolderError.value = null
  await fetchFolders()
  // Start from where the folder is, so "Move" never silently means "to the root".
  moveFolderCurrentParentId.value = folders.value.find((f) => f.id === target.id)?.parentId ?? null
  moveFolderParentId.value = moveFolderCurrentParentId.value
  moveFolderDialog.value = true
}

async function moveFolder() {
  if (!moveFolderTarget.value) return
  movingFolder.value = true
  moveFolderError.value = null
  try {
    const response = await fetch(`/api/library/folder/${moveFolderTarget.value.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: moveFolderParentId.value }),
    })
    if (!response.ok) {
      const data = await response.json()
      throw new Error(data.error || 'Failed to move folder')
    }
    moveFolderDialog.value = false
    expandFolder(moveFolderParentId.value)
    moveFolderTarget.value = null
    await Promise.all([fetchDirectoryTree(), fetchFolders()])
  } catch (err) {
    moveFolderError.value = err instanceof Error ? err.message : 'Failed to move folder'
  } finally {
    movingFolder.value = false
  }
}

function triggerUploadToFolder() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'folder') return
  uploadTargetFolderId.value = parseInt(contextMenuTarget.value.id.replace('group-', ''), 10)
  contextMenu.value = false
  folderFileInput.value?.click()
}

async function handleFolderFileUpload(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  const folderId = uploadTargetFolderId.value
  uploadTargetFolderId.value = null
  if (file && folderId !== null) await uploadFile(file, folderId)
  target.value = ''
}

function downloadTreeDocument() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'document') return
  const link = document.createElement('a')
  link.href = `/api/library/document/${contextMenuTarget.value.documentId}/original`
  link.download = contextMenuTarget.value.name
  link.click()
  contextMenu.value = false
}

function moveTreeDocument() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'document') return
  // Create a minimal Document object for the move dialog
  const doc: Document = {
    id: contextMenuTarget.value.documentId!,
    title: contextMenuTarget.value.name,
    original_doc_filename: contextMenuTarget.value.name,
    original_doc_mimetype: '',
    date_uploaded: '',
    date_last_accessed: null,
    extracted_doc_char_count: contextMenuTarget.value.charCount ?? null,
    extracted_doc_unique_char_count: null,
    processing_status: 'ready',
  }
  openMoveDialog(doc)
  contextMenu.value = false
}

function flattenScopeTree(
  nodes: { id: number; name: string; children: typeof nodes }[],
  depth: number,
  out: ScopeOption[],
) {
  for (const node of nodes) {
    out.push({ id: node.id, display: `${'  '.repeat(depth)}${node.name}` })
    flattenScopeTree(node.children, depth + 1, out)
  }
}

async function fetchScopes() {
  try {
    const res = await fetch('/api/knowledge-scope')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as {
      tree: { id: number; name: string; children: never[] }[]
    }
    const flat: ScopeOption[] = []
    flattenScopeTree(data.tree, 0, flat)
    scopeOptions.value = flat
  } catch (err) {
    console.error('Failed to fetch knowledge scopes:', err)
  }
}

async function openAssignScopeDialog(doc: Document) {
  selectedDocument.value = doc
  selectedScopeId.value = null
  initialScopeId.value = null
  assignScopeError.value = null
  await fetchScopes()
  // Prefill with the document's current scope, if any.
  try {
    const res = await fetch(`/api/library/document/${doc.id}`)
    if (res.ok) {
      const data = (await res.json()) as { knowledgeScopeId: number | null }
      selectedScopeId.value = data.knowledgeScopeId
      initialScopeId.value = data.knowledgeScopeId
    }
  } catch {
    // non-fatal
  }
  assignScopeDialog.value = true
}

async function assignDocumentToScope() {
  if (!selectedDocument.value) return
  assigningScope.value = true
  assignScopeError.value = null
  try {
    const res = await fetch(`/api/library/document/${selectedDocument.value.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ knowledgeScopeId: selectedScopeId.value }),
    })
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || 'Failed to assign scope')
    }
    assignScopeDialog.value = false
    selectedDocument.value = null
  } catch (err) {
    assignScopeError.value = err instanceof Error ? err.message : 'Failed to assign scope'
  } finally {
    assigningScope.value = false
  }
}

function assignTreeDocumentScope() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'document') return
  const doc: Document = {
    id: contextMenuTarget.value.documentId!,
    title: contextMenuTarget.value.name,
    original_doc_filename: contextMenuTarget.value.name,
    original_doc_mimetype: '',
    date_uploaded: '',
    date_last_accessed: null,
    extracted_doc_char_count: contextMenuTarget.value.charCount ?? null,
    extracted_doc_unique_char_count: null,
    processing_status: 'ready',
  }
  openAssignScopeDialog(doc)
  contextMenu.value = false
}

onMounted(() => {
  fetchDocuments()
  fetchDirectoryTree()
})

const fileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const uploadError = ref<string | null>(null)
const uploadSuccess = ref<string | null>(null)

function triggerFileInput() {
  fileInput.value?.click()
}

async function handleFileUpload(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (file) await uploadFile(file, null)
  target.value = ''
}

// Shared by file upload and URL import: POST to an ingest endpoint, report the
// outcome, and refresh both the table and the tree (the tree lists root-level
// documents too, so it needs refreshing even without a folder). Throws on error.
async function postToLibrary(url: string, init: RequestInit, successMessage: string, failMessage: string) {
  const response = await fetch(url, { method: 'POST', ...init })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(result.error || `${failMessage} (HTTP ${response.status})`)
  }
  if (result.alreadyExists) {
    uploadSuccess.value = `Document already exists (ID: ${result.documentId})`
  } else {
    uploadSuccess.value = successMessage
    await Promise.all([fetchDocuments(), fetchDirectoryTree()])
  }
}

async function uploadFile(file: File, folderId: number | null) {
  uploading.value = true
  uploadError.value = null
  uploadSuccess.value = null
  try {
    const formData = new FormData()
    formData.append('file', file)
    if (folderId !== null) formData.append('folderId', folderId.toString())
    await postToLibrary(
      '/api/library/document',
      { body: formData },
      folderId === null
        ? 'Document uploaded successfully. Processing started.'
        : 'Document uploaded to folder successfully.',
      'Upload failed'
    )
  } catch (err) {
    uploadError.value = err instanceof Error ? err.message : 'Upload failed'
  } finally {
    uploading.value = false
  }
}

// Import webpage by URL (issue #8) — optionally into a folder
const importUrlDialog = ref(false)
const importUrl = ref('')
const importUrlFolderId = ref<number | null>(null)
const importUrlFolderName = ref<string | null>(null)
const importingUrl = ref(false)
const importUrlError = ref<string | null>(null)

function openImportUrlDialog(folderId: number | null = null, folderName: string | null = null) {
  importUrl.value = ''
  importUrlError.value = null
  importUrlFolderId.value = folderId
  importUrlFolderName.value = folderName
  importUrlDialog.value = true
}

function triggerImportUrlToFolder() {
  if (!contextMenuTarget.value || contextMenuTarget.value.type !== 'folder') return
  const folderId = parseInt(contextMenuTarget.value.id.replace('group-', ''), 10)
  contextMenu.value = false
  openImportUrlDialog(folderId, contextMenuTarget.value.name)
}

async function submitImportUrl() {
  const url = importUrl.value.trim()
  if (!url) return

  importingUrl.value = true
  importUrlError.value = null
  uploadError.value = null
  uploadSuccess.value = null

  try {
    await postToLibrary(
      '/api/library/document/url',
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, folderId: importUrlFolderId.value }),
      },
      'Webpage imported. Processing started.',
      'Import failed'
    )
    importUrlDialog.value = false
  } catch (err) {
    // Keep the dialog open so the URL can be corrected.
    importUrlError.value = err instanceof Error ? err.message : 'Import failed'
  } finally {
    importingUrl.value = false
  }
}

// Import a Project Gutenberg book as a new root-level book collection, one
// document per detected chapter.
const gutenbergDialog = ref(false)
const gutenbergUrl = ref('')
const gutenbergScopeId = ref<number | null>(null)
const importingGutenberg = ref(false)
const gutenbergError = ref<string | null>(null)
const gutenbergMode = ref<'search' | 'url'>('search')

// Catalog search (proxied through /api/library/gutenberg/search).
interface GutenbergSearchResult {
  id: number
  title: string
  author: string | null
  url: string
}
const gutenbergQuery = ref('')
const gutenbergChineseOnly = ref(true)
const gutenbergResults = ref<GutenbergSearchResult[]>([])
const gutenbergNextStart = ref<number | null>(null)
const gutenbergSearching = ref(false)
const gutenbergSearched = ref(false)
const gutenbergSelected = ref<GutenbergSearchResult | null>(null)
let gutenbergSearchSeq = 0

async function searchGutenbergCatalog(more = false) {
  const query = gutenbergQuery.value.trim()
  if (!query && !gutenbergChineseOnly.value) {
    gutenbergResults.value = []
    gutenbergNextStart.value = null
    gutenbergSearched.value = false
    return
  }
  const seq = ++gutenbergSearchSeq
  const params = new URLSearchParams({ q: query, chinese: gutenbergChineseOnly.value ? '1' : '0' })
  if (more && gutenbergNextStart.value) params.set('start', String(gutenbergNextStart.value))
  gutenbergSearching.value = true
  gutenbergError.value = null
  try {
    const response = await fetch(`/api/library/gutenberg/search?${params}`)
    const result = await response.json()
    if (seq !== gutenbergSearchSeq) return
    if (!response.ok) throw new Error(result.error || 'Search failed')
    const page = result as { results: GutenbergSearchResult[]; nextStart: number | null }
    if (more) {
      const seen = new Set(gutenbergResults.value.map((r) => r.id))
      gutenbergResults.value = [...gutenbergResults.value, ...page.results.filter((r) => !seen.has(r.id))]
    } else {
      gutenbergResults.value = page.results
      gutenbergSelected.value = null
    }
    gutenbergNextStart.value = page.nextStart
    gutenbergSearched.value = true
  } catch (err) {
    if (seq === gutenbergSearchSeq) gutenbergError.value = err instanceof Error ? err.message : 'Search failed'
  } finally {
    if (seq === gutenbergSearchSeq) gutenbergSearching.value = false
  }
}

const canSubmitGutenberg = computed(() =>
  gutenbergMode.value === 'search' ? gutenbergSelected.value !== null : gutenbergUrl.value.trim() !== ''
)

async function openGutenbergDialog() {
  gutenbergUrl.value = ''
  gutenbergScopeId.value = null
  gutenbergError.value = null
  gutenbergSelected.value = null
  gutenbergDialog.value = true
  // Start with the catalog's Chinese books so there is something to pick from.
  if (!gutenbergSearched.value && !gutenbergSearching.value) void searchGutenbergCatalog()
  await fetchScopes()
}

async function submitGutenbergImport() {
  const url =
    gutenbergMode.value === 'search' ? (gutenbergSelected.value?.url ?? '') : gutenbergUrl.value.trim()
  if (!url) return

  importingGutenberg.value = true
  gutenbergError.value = null
  uploadError.value = null
  uploadSuccess.value = null

  try {
    const response = await fetch('/api/library/gutenberg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, knowledgeScopeId: gutenbergScopeId.value }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(result.error || `Import failed (HTTP ${response.status})`)

    if (result.alreadyExists) {
      uploadSuccess.value = `“${result.title}” is already in the library.`
    } else {
      const skipped = result.skippedChapters
        ? ` (${result.skippedChapters} already in the library were skipped)`
        : ''
      uploadSuccess.value = `Imported “${result.title}” as ${result.documentIds.length} chapter document${result.documentIds.length === 1 ? '' : 's'}${skipped}. Processing started.`
      await Promise.all([fetchDocuments(), fetchDirectoryTree()])
    }
    if (result.folderId !== null && result.folderId !== undefined) {
      const node = `group-${result.folderId}`
      if (!openFolders.value.includes(node)) openFolders.value = [...openFolders.value, node]
    }
    gutenbergDialog.value = false
  } catch (err) {
    gutenbergError.value = err instanceof Error ? err.message : 'Import failed'
  } finally {
    importingGutenberg.value = false
  }
}
</script>

<template>
  <div class="w-100 pa-4">
    <h1 class="text-h4 mb-6">Library</h1>

    <!-- Recent documents: a strip that scrolls sideways, not an auto-advancing carousel -->
    <section v-if="recentDocuments.length > 0" class="mb-8" data-testid="recent-documents">
      <h2 class="text-h5 mb-4">Continue Reading</h2>
      <v-slide-group show-arrows class="recent-strip">
        <v-slide-group-item v-for="doc in recentDocuments" :key="doc.id">
          <v-card
            class="recent-card ma-1"
            :to="`/document/${doc.id}`"
            data-testid="recent-document"
          >
            <v-card-item>
              <div class="recent-card-title text-subtitle-1 font-weight-medium">
                {{ displayName(doc) }}
              </div>
              <v-card-subtitle class="px-0">
                <span v-if="folderOfDocument.get(doc.id)">
                  {{ folderOfDocument.get(doc.id)!.name }} ·
                </span>
                {{ new Date(doc.date_last_accessed!).toLocaleDateString() }}
              </v-card-subtitle>
            </v-card-item>
            <v-card-text class="pt-0 text-caption text-medium-emphasis">
              {{ doc.extracted_doc_char_count !== null
                ? `${doc.extracted_doc_char_count.toLocaleString()} chars`
                : 'Processing…' }}
            </v-card-text>
          </v-card>
        </v-slide-group-item>
      </v-slide-group>
    </section>

    <!-- Directory View -->
    <section class="mb-8">
      <div class="d-flex flex-wrap ga-2 justify-space-between align-center mb-4">
        <h2 class="text-h5">Browse by Folder</h2>
        <v-btn
          variant="outlined"
          prepend-icon="mdi-folder-plus"
          @click="openCreateFolderDialog()"
        >
          Create Folder
        </v-btn>
      </div>

      <v-alert v-if="treeError" type="error" closable class="mb-4" @click:close="treeError = null">
        {{ treeError }}
      </v-alert>

      <v-card :loading="treeLoading">
        <v-card-text v-if="directoryTree.length === 0 && !treeLoading" class="text-medium-emphasis">
          No documents or folders yet.
        </v-card-text>
        <v-treeview
          v-else
          v-model:opened="openFolders"
          :items="directoryTree"
          item-value="id"
          item-title="name"
          item-children="children"
          open-on-click
          data-testid="library-tree"
        >
          <template #prepend="{ item }">
            <template v-if="item.type === 'folder'">
              <v-icon v-if="item.groupType === 'book'" color="brown-darken-1">
                mdi-book
              </v-icon>
              <v-icon v-else-if="item.groupType === 'series'" color="deep-purple">
                mdi-bookshelf
              </v-icon>
              <v-icon v-else color="amber-darken-2">
                mdi-folder
              </v-icon>
            </template>
            <v-icon v-else color="blue-grey">
              mdi-file-document-outline
            </v-icon>
          </template>
          <template #title="{ item }">
            <div @contextmenu="openContextMenu($event, item)" class="tree-item-title">
              <router-link
                v-if="item.type === 'document'"
                :to="`/document/${item.documentId}`"
                class="d-block text-decoration-none"
              >
                {{ item.name }}
              </router-link>
              <span v-else>{{ item.name }}</span>
            </div>
          </template>
          <template #append="{ item }">
            <v-chip v-if="item.type === 'document' && item.charCount" size="x-small" variant="text">
              {{ item.charCount.toLocaleString() }} chars
            </v-chip>
            <v-chip v-else-if="item.type === 'folder'" size="x-small" variant="text">
              {{ countDocuments(item) }} {{ countDocuments(item) === 1 ? 'document' : 'documents' }}
            </v-chip>
            <v-btn
              icon="mdi-dots-vertical"
              size="small"
              variant="text"
              density="comfortable"
              :aria-label="`Actions for ${item.name}`"
              title="Actions"
              data-testid="tree-item-menu"
              @click.stop="openContextMenuFromButton($event, item)"
            />
          </template>
        </v-treeview>
      </v-card>
    </section>

    <!-- All Documents Table -->
    <section>
      <div class="d-flex flex-wrap ga-2 justify-space-between align-center mb-4">
        <h2 class="text-h5">All Documents</h2>
        <div class="d-flex flex-wrap ga-2">
          <input
            ref="fileInput"
            type="file"
            hidden
            :accept="UPLOAD_ACCEPT"
            @change="handleFileUpload"
          />
          <v-btn
            color="primary"
            prepend-icon="mdi-upload"
            :loading="uploading"
            @click="triggerFileInput"
          >
            Upload Document
          </v-btn>
          <v-btn
            variant="tonal"
            color="primary"
            prepend-icon="mdi-web"
            data-testid="import-url-button"
            @click="openImportUrlDialog()"
          >
            Import from URL
          </v-btn>
          <v-btn
            variant="tonal"
            color="primary"
            prepend-icon="mdi-book-open-page-variant"
            data-testid="import-gutenberg-button"
            @click="openGutenbergDialog"
          >
            Import from Gutenberg
          </v-btn>
        </div>
      </div>

      <v-alert v-if="uploadSuccess" type="success" closable class="mb-4" @click:close="uploadSuccess = null">
        {{ uploadSuccess }}
      </v-alert>

      <v-alert v-if="uploadError" type="error" closable class="mb-4" @click:close="uploadError = null">
        {{ uploadError }}
      </v-alert>

      <v-alert v-if="fetchError" type="error" closable class="mb-4" @click:close="fetchError = null">
        {{ fetchError }}
      </v-alert>

      <v-text-field
        v-model="documentSearch"
        prepend-inner-icon="mdi-magnify"
        label="Filter by title, filename or folder"
        variant="outlined"
        density="compact"
        clearable
        hide-details
        class="mb-2"
        data-testid="document-search"
      />

      <v-data-table
        :headers="headers"
        :items="documents"
        :items-per-page="10"
        :loading="loading"
        :search="documentSearch"
        :custom-filter="filterDocument"
        class="elevation-1"
        data-testid="documents-table"
      >
        <template #item.title="{ item }">
          <router-link :to="`/document/${item.id}`" class="text-decoration-none">
            {{ displayName(item) }}
          </router-link>
          <div
            v-if="item.title && item.title !== item.original_doc_filename"
            class="text-caption text-medium-emphasis"
          >
            {{ item.original_doc_filename }}
          </div>
        </template>
        <template #item.folder="{ item }">
          {{ folderOfDocument.get(item.id)?.name ?? '—' }}
        </template>
        <template #item.extracted_doc_char_count="{ item }">
          {{ item.extracted_doc_char_count !== null ? item.extracted_doc_char_count.toLocaleString() : '—' }}
        </template>
        <template #item.extracted_doc_unique_char_count="{ item }">
          {{ item.extracted_doc_unique_char_count !== null ? item.extracted_doc_unique_char_count.toLocaleString() : '—' }}
        </template>
        <template #item.original_doc_mimetype="{ item }">
          <v-chip size="small" variant="outlined" :title="item.original_doc_mimetype">
            {{ typeLabel(item.original_doc_mimetype) }}
          </v-chip>
        </template>
        <template #item.processing_status="{ item }">
          <v-tooltip v-if="item.processing_status === 'failed'" location="top" max-width="420">
            <template #activator="{ props: tip }">
              <v-chip
                v-bind="tip"
                :color="statusChipColor.failed"
                size="small"
                variant="tonal"
                prepend-icon="mdi-alert-circle-outline"
                data-testid="status-failed"
              >
                {{ statusChipLabel.failed }}
              </v-chip>
            </template>
            <span class="failure-summary">{{ failureSummary(item) || 'A processing step failed.' }}</span>
          </v-tooltip>
          <v-chip v-else :color="statusChipColor[item.processing_status]" size="small" variant="tonal">
            {{ statusChipLabel[item.processing_status] }}
          </v-chip>
        </template>
        <template #item.date_uploaded="{ item }">
          {{ new Date(item.date_uploaded).toLocaleDateString() }}
        </template>
        <template #item.date_last_accessed="{ item }">
          {{ item.date_last_accessed ? new Date(item.date_last_accessed).toLocaleDateString() : '—' }}
        </template>
        <template #item.actions="{ item }">
          <div class="d-flex flex-nowrap">
            <v-btn
              v-if="canRetry(item)"
              icon="mdi-refresh"
              size="small"
              variant="text"
              color="error"
              title="Retry processing"
              :loading="retryingIds.has(item.id)"
              data-testid="retry-ingest"
              @click="retryIngest(item)"
            />
            <v-btn
              icon="mdi-folder-move"
              size="small"
              variant="text"
              title="Move to folder"
              @click="openMoveDialog(item)"
            />
            <v-btn
              icon="mdi-layers-triple-outline"
              size="small"
              variant="text"
              title="Assign to knowledge scope"
              @click="openAssignScopeDialog(item)"
            />
            <v-btn
              icon="mdi-download"
              size="small"
              variant="text"
              title="Download"
              @click="downloadDocument(item)"
            />
          </div>
        </template>
      </v-data-table>
    </section>

    <!-- Import from URL Dialog -->
    <v-dialog v-model="importUrlDialog" max-width="560" :persistent="importingUrl">
      <v-card>
        <v-card-title>Import Webpage</v-card-title>
        <v-card-subtitle v-if="importUrlFolderName">Into folder: {{ importUrlFolderName }}</v-card-subtitle>
        <v-card-text>
          <v-alert v-if="importUrlError" type="error" density="compact" class="mb-4">
            {{ importUrlError }}
          </v-alert>
          <v-text-field
            v-model="importUrl"
            label="URL"
            placeholder="https://example.com/article"
            variant="outlined"
            type="url"
            autofocus
            :disabled="importingUrl"
            hint="The page is fetched by the server, its main content converted to Markdown, then processed like an upload. Links to PDFs and other supported files also work."
            persistent-hint
            data-testid="import-url-input"
            @keyup.enter="submitImportUrl"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn :disabled="importingUrl" @click="importUrlDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            :loading="importingUrl"
            :disabled="!importUrl.trim()"
            data-testid="import-url-submit"
            @click="submitImportUrl"
          >
            Import
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Import from Project Gutenberg Dialog -->
    <v-dialog v-model="gutenbergDialog" max-width="640" :persistent="importingGutenberg">
      <v-card>
        <v-card-title>Import from Project Gutenberg</v-card-title>
        <v-card-text>
          <v-alert v-if="gutenbergError" type="error" density="compact" class="mb-4">
            {{ gutenbergError }}
          </v-alert>
          <v-tabs v-model="gutenbergMode" density="compact" class="mb-4" :disabled="importingGutenberg">
            <v-tab value="search" data-testid="gutenberg-tab-search">Search</v-tab>
            <v-tab value="url" data-testid="gutenberg-tab-url">URL or number</v-tab>
          </v-tabs>
          <div v-if="gutenbergMode === 'search'" class="mb-2">
            <v-text-field
              v-model="gutenbergQuery"
              label="Title, author or subject"
              placeholder="紅樓夢, Wu Cheng'en, poetry…"
              variant="outlined"
              density="comfortable"
              autofocus
              :disabled="importingGutenberg"
              :loading="gutenbergSearching"
              append-inner-icon="mdi-magnify"
              hide-details
              data-testid="gutenberg-search-input"
              @keyup.enter="searchGutenbergCatalog()"
              @click:append-inner="searchGutenbergCatalog()"
            />
            <v-checkbox
              v-model="gutenbergChineseOnly"
              label="Chinese books only"
              density="compact"
              hide-details
              :disabled="importingGutenberg"
              data-testid="gutenberg-chinese-only"
              @update:model-value="searchGutenbergCatalog()"
            />
            <v-list
              v-if="gutenbergResults.length"
              density="compact"
              class="border rounded"
              style="max-height: 300px; overflow-y: auto"
              data-testid="gutenberg-search-results"
            >
              <v-list-item
                v-for="book in gutenbergResults"
                :key="book.id"
                :active="gutenbergSelected?.id === book.id"
                color="primary"
                :disabled="importingGutenberg"
                data-testid="gutenberg-search-result"
                @click="gutenbergSelected = book"
              >
                <v-list-item-title>{{ book.title }}</v-list-item-title>
                <v-list-item-subtitle>{{ book.author ?? 'Unknown author' }} · #{{ book.id }}</v-list-item-subtitle>
                <template #append>
                  <v-btn
                    :href="book.url"
                    target="_blank"
                    rel="noopener"
                    icon="mdi-open-in-new"
                    variant="text"
                    size="small"
                    title="Open on gutenberg.org"
                    @click.stop
                  />
                </template>
              </v-list-item>
              <v-list-item v-if="gutenbergNextStart" class="text-center">
                <v-btn
                  variant="text"
                  size="small"
                  :loading="gutenbergSearching"
                  data-testid="gutenberg-search-more"
                  @click="searchGutenbergCatalog(true)"
                >
                  Load more
                </v-btn>
              </v-list-item>
            </v-list>
            <div
              v-else-if="gutenbergSearched && !gutenbergSearching"
              class="text-body-2 text-medium-emphasis py-2"
              data-testid="gutenberg-search-empty"
            >
              No books found.
            </div>
            <div class="text-caption text-medium-emphasis mt-2">
              The book is split into chapters and added as a new book collection at the root of the library, one
              document per chapter.
            </div>
          </div>
          <v-text-field
            v-else
            v-model="gutenbergUrl"
            label="Book URL or ebook number"
            placeholder="https://www.gutenberg.org/ebooks/23962"
            variant="outlined"
            autofocus
            :disabled="importingGutenberg"
            hint="The book is split into chapters (第一回, 第一章, CHAPTER I, …) and added as a new book collection at the root of the library, one document per chapter."
            persistent-hint
            class="mb-4"
            data-testid="import-gutenberg-input"
            @keyup.enter="submitGutenbergImport"
          />
          <KnowledgeScopePicker
            v-model="gutenbergScopeId"
            :items="scopeOptions"
            label="Knowledge scope (optional)"
            placeholder="None"
            :disabled="importingGutenberg"
            @created="fetchScopes"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn :disabled="importingGutenberg" @click="gutenbergDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            :loading="importingGutenberg"
            :disabled="!canSubmitGutenberg"
            data-testid="import-gutenberg-submit"
            @click="submitGutenbergImport"
          >
            Import
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Create Folder Dialog -->
    <v-dialog v-model="createFolderDialog" max-width="400">
      <v-card>
        <v-card-title>Create Folder</v-card-title>
        <v-card-text>
          <v-alert v-if="createFolderError" type="error" density="compact" class="mb-4">
            {{ createFolderError }}
          </v-alert>
          <v-text-field
            v-model="newFolderName"
            label="Folder Name"
            variant="outlined"
            autofocus
            class="mb-4"
            @keyup.enter="createFolder"
          />
          <v-select
            v-model="newFolderType"
            :items="folderTypes"
            label="Folder Type"
            variant="outlined"
            class="mb-4"
          />
          <v-autocomplete
            v-model="newFolderParentId"
            :items="sortedFolders"
            item-title="path"
            item-value="id"
            label="Inside folder"
            variant="outlined"
            clearable
            persistent-placeholder
            placeholder="Library root (no folder)"
            class="mb-4"
            data-testid="new-folder-parent"
          />
          <KnowledgeScopePicker
            v-model="newFolderScopeId"
            label="Knowledge scope affinity (optional)"
            placeholder="None"
            :items="scopeOptions"
            @created="fetchScopes"
          />
          <p class="text-caption text-medium-emphasis">
            Documents added to this folder without a scope of their own inherit this scope (nearest
            ancestor folder wins).
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="createFolderDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :loading="creatingFolder"
            @click="createFolder"
          >
            Create
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Move to Folder Dialog -->
    <v-dialog v-model="moveToFolderDialog" max-width="400">
      <v-card>
        <v-card-title>Move to Folder</v-card-title>
        <v-card-text>
          <v-alert v-if="moveError" type="error" density="compact" class="mb-4">
            {{ moveError }}
          </v-alert>
          <p v-if="selectedDocument" class="text-body-2 mb-1">
            Moving: <strong>{{ displayName(selectedDocument) }}</strong>
          </p>
          <p class="text-caption text-medium-emphasis mb-4" data-testid="move-current-folder">
            Currently in: {{ currentFolderName ?? 'Library root (no folder)' }}
          </p>
          <v-autocomplete
            v-model="selectedFolderId"
            :items="sortedFolders"
            item-title="path"
            item-value="id"
            label="Destination folder"
            variant="outlined"
            clearable
            persistent-placeholder
            placeholder="Library root (no folder)"
            hint="Clear the field to move the document out of every folder."
            persistent-hint
            data-testid="move-folder-select"
          >
            <template #item="{ props, item }">
              <v-list-item v-bind="props">
                <template #append>
                  <v-chip size="x-small" variant="text">{{ item.raw.groupType }}</v-chip>
                </template>
              </v-list-item>
            </template>
          </v-autocomplete>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="moveToFolderDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :loading="movingDocument"
            :disabled="selectedFolderId === currentFolderId"
            data-testid="move-submit"
            @click="moveDocumentToFolder"
          >
            Move
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Move Folder Dialog -->
    <v-dialog v-model="moveFolderDialog" max-width="400">
      <v-card>
        <v-card-title>Move Folder</v-card-title>
        <v-card-text>
          <v-alert v-if="moveFolderError" type="error" density="compact" class="mb-4">
            {{ moveFolderError }}
          </v-alert>
          <p v-if="moveFolderTarget" class="text-body-2 mb-1">
            Moving: <strong>{{ moveFolderTarget.name }}</strong>
          </p>
          <p class="text-caption text-medium-emphasis mb-4" data-testid="move-folder-current">
            Currently in: {{ moveFolderCurrentPath ?? 'Library root' }}
          </p>
          <v-autocomplete
            v-model="moveFolderParentId"
            :items="moveFolderOptions"
            item-title="path"
            item-value="id"
            label="Move into"
            variant="outlined"
            clearable
            persistent-placeholder
            placeholder="Library root"
            hint="Documents keep their knowledge scopes; those without one inherit from their new parent folders."
            persistent-hint
            data-testid="move-folder-parent"
          >
            <template #item="{ props, item }">
              <v-list-item v-bind="props">
                <template #append>
                  <v-chip size="x-small" variant="text">{{ item.raw.groupType }}</v-chip>
                </template>
              </v-list-item>
            </template>
          </v-autocomplete>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="moveFolderDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :loading="movingFolder"
            :disabled="moveFolderParentId === moveFolderCurrentParentId"
            data-testid="move-folder-submit"
            @click="moveFolder"
          >
            Move
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Assign to Knowledge Scope Dialog -->
    <v-dialog v-model="assignScopeDialog" max-width="420">
      <v-card>
        <v-card-title>Assign to Knowledge Scope</v-card-title>
        <v-card-text>
          <v-alert v-if="assignScopeError" type="error" density="compact" class="mb-4">
            {{ assignScopeError }}
          </v-alert>
          <p v-if="selectedDocument" class="text-body-2 mb-2">
            Document: <strong>{{ displayName(selectedDocument) }}</strong>
          </p>
          <p class="text-caption text-medium-emphasis mb-4">
            The universe in which this document's entities and relationships are valid. Independent
            of its folder.
          </p>
          <template v-if="scopeIsPermanent">
            <v-text-field
              :model-value="currentScopeLabel"
              label="Knowledge scope"
              variant="outlined"
              readonly
            />
            <p class="text-caption text-medium-emphasis">
              Knowledge scope is permanent once set and cannot be changed.
            </p>
          </template>
          <KnowledgeScopePicker
            v-else
            v-model="selectedScopeId"
            label="Select knowledge scope"
            placeholder="No scope (document only)"
            :items="scopeOptions"
            @created="fetchScopes"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="assignScopeDialog = false">
            {{ scopeIsPermanent ? 'Close' : 'Cancel' }}
          </v-btn>
          <v-btn
            v-if="!scopeIsPermanent"
            color="primary"
            variant="flat"
            :loading="assigningScope"
            @click="assignDocumentToScope"
          >
            Save
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Rename Folder Dialog -->
    <v-dialog v-model="renameFolderDialog" max-width="400">
      <v-card>
        <v-card-title>Edit Folder</v-card-title>
        <v-card-text>
          <v-alert v-if="renameFolderError" type="error" density="compact" class="mb-4">
            {{ renameFolderError }}
          </v-alert>
          <v-text-field
            v-model="renameFolderName"
            label="Folder Name"
            variant="outlined"
            autofocus
            class="mb-4"
            @keyup.enter="renameFolder"
          />
          <KnowledgeScopePicker
            v-model="renameFolderScopeId"
            label="Knowledge scope affinity (optional)"
            placeholder="None"
            :items="scopeOptions"
            @created="fetchScopes"
          />
          <p class="text-caption text-medium-emphasis">
            Documents added to this folder without a scope of their own inherit this scope (nearest
            ancestor folder wins).
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="renameFolderDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :loading="renamingFolder"
            @click="renameFolder"
          >
            Save
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Context Menu -->
    <v-menu
      v-model="contextMenu"
      :target="[contextMenuX, contextMenuY]"
      location="bottom start"
      close-on-content-click
      data-testid="tree-context-menu"
    >
      <v-list density="compact">
        <template v-if="contextMenuTarget?.type === 'folder'">
          <v-list-item prepend-icon="mdi-upload" @click="triggerUploadToFolder">
            <v-list-item-title>Upload to Folder</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-web" @click="triggerImportUrlToFolder">
            <v-list-item-title>Import URL to Folder</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-folder-plus" @click="openCreateSubfolderDialog">
            <v-list-item-title>New Subfolder</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-pencil" @click="openRenameFolderDialog">
            <v-list-item-title>Edit Folder</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-folder-move" @click="openMoveFolderDialog">
            <v-list-item-title>Move Folder</v-list-item-title>
          </v-list-item>
        </template>
        <template v-else-if="contextMenuTarget?.type === 'document'">
          <v-list-item prepend-icon="mdi-folder-move" @click="moveTreeDocument">
            <v-list-item-title>Move to Folder</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-layers-triple-outline" @click="assignTreeDocumentScope">
            <v-list-item-title>Assign to Knowledge Scope</v-list-item-title>
          </v-list-item>
          <v-list-item prepend-icon="mdi-download" @click="downloadTreeDocument">
            <v-list-item-title>Download</v-list-item-title>
          </v-list-item>
        </template>
      </v-list>
    </v-menu>

    <!-- Hidden file input for folder upload -->
    <input
      ref="folderFileInput"
      type="file"
      hidden
      :accept="UPLOAD_ACCEPT"
      @change="handleFolderFileUpload"
    />
  </div>
</template>

<style scoped>
.tree-item-title {
  flex: 1;
  /* Wrap long chapter titles instead of cutting off the part that tells them apart. */
  white-space: normal;
  overflow-wrap: anywhere;
}

.failure-summary {
  white-space: pre-line;
}

.recent-card {
  width: 260px;
  min-height: 140px;
}

.recent-card-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  line-height: 1.4;
}
</style>