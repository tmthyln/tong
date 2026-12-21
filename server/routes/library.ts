import { Hono, type Context } from 'hono'
import {
  uploadedFileMimetype,
  storeOriginalFile,
  type NewFileInfo,
  type UploadedFileInfo,
} from '../lib/documents'
import { loadExtractedContent, isSupportedMimetype } from '../lib/extract-content'
import {
  fetchWebpage,
  filenameForUrl,
  parseImportUrl,
  WebpageImportError,
  type FetchedWebpage,
} from '../lib/webpage'
import {
  fetchGutenbergText,
  MAX_GUTENBERG_CHAPTERS,
  parseGutenbergId,
  parseGutenbergText,
  searchGutenberg,
  splitChapters,
} from '../lib/gutenberg'
import { importBook } from '../lib/book-import'
import { naturalCompare } from '../../shared/natural-order'
import { removeOverlaps } from '../lib/entity-extraction'
import { getUserId, userType } from '../lib/auth'
import { reembedDocument, type ReembedResult } from '../lib/reembed'
import { fetchVectorsByIds } from '../lib/chunk-vectors'
import { extractTermsFromText } from '../lib/text-terms'
import { runScopePromotion } from '../lib/scope-promotion-run'
import { rerunDocumentCoreference } from '../lib/agent/entities'
import { createStream, getStream, headsByChunk, lineageOf, listStreams, mayWrite, saveDraft } from '../lib/drafts'
import type { StreamKind } from '../lib/drafts'
import {
  computeProcessingStatus,
  processingFailures,
  type EnrichmentRunSummary,
  type ProcessingFailure,
} from '../lib/enrichment-run'

const libraryRoutes = new Hono<{ Bindings: Env }>()

/**
 * One translation draft as the draft history shows it: who wrote it, when, its opening words, and its place in the
 * draft tree (stream; the draft it was written from; for a merge, the other stream's draft).
 */
export interface DraftMeta {
  id: number
  draftNumber: number
  translator: string
  dateLastModified: string | null
  preview: string
  streamId: number | null
  parentId: number | null
  mergeParentId: number | null
}
type DraftMetaRow = {
  id: number; draft_number: number; translator: string; date_last_modified: string | null; preview: string
  stream_id: number | null; parent_id: number | null; merge_parent_id: number | null
}
const DRAFT_META_COLUMNS = 'id, draft_number, translator, date_last_modified, substr(content, 1, 120) AS preview, stream_id, parent_id, merge_parent_id'
const draftMeta = (r: DraftMetaRow): DraftMeta => ({
  id: r.id, draftNumber: r.draft_number, translator: r.translator, dateLastModified: r.date_last_modified, preview: r.preview,
  streamId: r.stream_id, parentId: r.parent_id, mergeParentId: r.merge_parent_id,
})

/**
 * Per chunk, the history shown for a stream: the stream's own drafts plus everything its head descends from (for a
 * forked stream, the drafts it was forked from), oldest first, so the head is the last one.
 */
function historyByChunk<R extends { id: number; text_chunk_id: number; draft_number: number; stream_id: number | null; parent_id: number | null }>(
  all: readonly R[], heads: ReadonlyMap<number, R>, streamId: number | null,
): Map<number, R[]> {
  const byId = new Map(all.map((r) => [r.id, r]))
  const keep = new Map<number, Set<R>>()
  for (const r of all) if (r.stream_id === streamId) (keep.get(r.text_chunk_id) ?? keep.set(r.text_chunk_id, new Set()).get(r.text_chunk_id)!).add(r)
  for (const [chunkId, head] of heads) {
    const set = keep.get(chunkId) ?? keep.set(chunkId, new Set()).get(chunkId)!
    const seen = new Set<number>()
    for (let d: R | undefined = head; d && !seen.has(d.id); d = d.parent_id != null ? byId.get(d.parent_id) : undefined) {
      seen.add(d.id)
      set.add(d)
    }
  }
  return new Map([...keep].map(([k, set]) => [k, [...set].sort((a, b) => a.draft_number - b.draft_number)]))
}

/** `?stream=<id>` (absent = main), checked against the document's streams; undefined when it names no stream of it. */
async function requestedStream(c: { env: Env; req: { query: (k: string) => string | undefined } }, documentId: number) {
  const streams = await listStreams(c.env.DB, documentId)
  const raw = c.req.query('stream')
  if (raw == null || raw === '' || raw === 'main') return { streams, stream: null, lineage: [null] as Array<number | null> }
  const stream = streams.find((s) => s.id === Number(raw))
  if (!stream) return undefined
  return { streams, stream, lineage: lineageOf(stream.id, streams) }
}

export interface FolderAffinityRow {
  id: number
  parent_id: number | null
  knowledge_scope_id: number | null
}

// Pure nearest-ancestor walk: starting at folderId, climb the parent_id chain
// and return the first non-null knowledge_scope_id. Cycle-safe.
export function nearestAncestorAffinity(
  folders: FolderAffinityRow[],
  folderId: number | null
): number | null {
  if (folderId === null) return null

  const byId = new Map(folders.map((r) => [r.id, r]))
  const seen = new Set<number>()
  let cursor: number | null = folderId
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor)
    const folder = byId.get(cursor)
    if (!folder) break
    if (folder.knowledge_scope_id !== null) return folder.knowledge_scope_id
    cursor = folder.parent_id
  }
  return null
}

// Would re-parenting folderId under newParentId create a cycle? True when the
// new parent is the folder itself or one of its descendants: climbing from the
// new parent reaches the folder. Null (the root) never does. Cycle-safe.
export function wouldCreateFolderCycle(
  folders: Pick<FolderAffinityRow, 'id' | 'parent_id'>[],
  folderId: number,
  newParentId: number | null
): boolean {
  const parentOf = new Map(folders.map((r) => [r.id, r.parent_id]))
  const seen = new Set<number>()
  let cursor: number | null = newParentId
  while (cursor !== null && !seen.has(cursor)) {
    if (cursor === folderId) return true
    seen.add(cursor)
    cursor = parentOf.get(cursor) ?? null
  }
  return false
}

// A folder id from a request body: undefined (absent), null (the root) or a
// positive integer; anything else is invalid.
function parseFolderIdField(value: unknown): number | null | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (value === null) return null
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 'invalid'
}

// Document → knowledge-scope assignment is permanent: once a document has a
// non-null scope, it cannot be re-pointed at a different scope or cleared.
// Idempotent re-assert (same id) is fine.
export function canAssignDocumentScope(
  currentScopeId: number | null,
  requestedScopeId: number | null
): boolean {
  if (currentScopeId === null) return true
  return requestedScopeId === currentScopeId
}

// Resolve a folder's knowledge-scope affinity using nearest-ancestor inheritance.
async function resolveFolderAffinity(
  db: D1Database,
  folderId: number | null
): Promise<number | null> {
  if (folderId === null) return null

  const rows = await db
    .prepare('SELECT id, parent_id, knowledge_scope_id FROM document_group')
    .all<FolderAffinityRow>()
  return nearestAncestorAffinity(rows.results, folderId)
}

// Get directory tree structure
export interface LibraryTreeNode {
  id: string
  name: string
  type: 'folder' | 'document'
  groupType?: string
  children?: LibraryTreeNode[]
  documentId?: number
  charCount?: number
}

export interface LibraryTreeGroupRow {
  id: number
  name: string
  parent_id: number | null
  group_type: string
}

export interface LibraryTreeDocumentRow {
  id: number
  title: string | null
  original_doc_filename: string
  parent_id: number | null
  extracted_doc_char_count: number | null
  sort_index: number | null
}

/**
 * Build the library's folder tree. Within each parent, folders come before
 * documents; folders sort by name and documents by explicit sort_index, then
 * by display name in natural order (第二章 before 第十章, ch2 before ch10),
 * then by filename — the reading order a learner expects.
 */
export function buildLibraryTree(
  groups: LibraryTreeGroupRow[],
  docs: LibraryTreeDocumentRow[]
): LibraryTreeNode[] {
  const groupMap = new Map<number, LibraryTreeNode>()
  const rootNodes: LibraryTreeNode[] = []

  const sortedGroups = [...groups].sort((a, b) => naturalCompare(a.name, b.name) || a.id - b.id)
  for (const group of sortedGroups) {
    groupMap.set(group.id, {
      id: `group-${group.id}`,
      name: group.name,
      type: 'folder',
      groupType: group.group_type,
      children: [],
    })
  }

  for (const group of sortedGroups) {
    const node = groupMap.get(group.id)!
    const parent = group.parent_id === null ? undefined : groupMap.get(group.parent_id)
    if (group.parent_id === null) rootNodes.push(node)
    else parent?.children?.push(node)
  }

  const displayName = (d: LibraryTreeDocumentRow) => d.title || d.original_doc_filename
  const sortedDocs = [...docs].sort(
    (a, b) =>
      (a.sort_index === null ? 1 : 0) - (b.sort_index === null ? 1 : 0) ||
      (a.sort_index ?? 0) - (b.sort_index ?? 0) ||
      naturalCompare(displayName(a), displayName(b)) ||
      naturalCompare(a.original_doc_filename, b.original_doc_filename) ||
      a.id - b.id
  )
  for (const doc of sortedDocs) {
    const node: LibraryTreeNode = {
      id: `doc-${doc.id}`,
      name: displayName(doc),
      type: 'document',
      documentId: doc.id,
      charCount: doc.extracted_doc_char_count ?? undefined,
    }
    if (doc.parent_id === null) rootNodes.push(node)
    else groupMap.get(doc.parent_id)?.children?.push(node)
  }

  return rootNodes
}

libraryRoutes.get('/', async (c) => {
  const groupsResult = await c.env.DB.prepare(
    'SELECT id, name, parent_id, group_type FROM document_group'
  ).all<LibraryTreeGroupRow>()

  const docsResult = await c.env.DB.prepare(
    `SELECT id, title, original_doc_filename, parent_id, extracted_doc_char_count, sort_index
     FROM document`
  ).all<LibraryTreeDocumentRow>()

  return c.json({ tree: buildLibraryTree(groupsResult.results, docsResult.results) })
})

libraryRoutes.get('/document', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '20', 10)))
  const nextToken = c.req.query('nextToken')

  let cursor: { date: string; id: number } | null = null
  if (nextToken) {
    try {
      cursor = JSON.parse(atob(nextToken))
    } catch {
      return c.json({ error: 'Invalid nextToken' }, 400)
    }
  }

  // Use COALESCE to fall back to date_uploaded when date_last_accessed is null
  // Query one extra to determine if there's a next page
  let query: string
  let bindings: (string | number)[]

  if (cursor) {
    query = `
      SELECT
        id,
        title,
        original_doc_filename,
        original_doc_mimetype,
        date_uploaded,
        date_last_accessed,
        date_last_modified,
        extracted_doc_char_count,
        extracted_doc_unique_char_count,
        parent_id,
        COALESCE(date_last_accessed, date_uploaded) as effective_date
      FROM document
      WHERE COALESCE(date_last_accessed, date_uploaded) < ?
         OR (COALESCE(date_last_accessed, date_uploaded) = ? AND id < ?)
      ORDER BY effective_date DESC, id DESC
      LIMIT ?`
    bindings = [cursor.date, cursor.date, cursor.id, limit + 1]
  } else {
    query = `
      SELECT
        id,
        title,
        original_doc_filename,
        original_doc_mimetype,
        date_uploaded,
        date_last_accessed,
        date_last_modified,
        extracted_doc_char_count,
        extracted_doc_unique_char_count,
        parent_id,
        COALESCE(date_last_accessed, date_uploaded) as effective_date
      FROM document
      ORDER BY effective_date DESC, id DESC
      LIMIT ?`
    bindings = [limit + 1]
  }

  const result = await c.env.DB.prepare(query)
    .bind(...bindings)
    .all()

  const documents = result.results.slice(0, limit) as Array<
    Record<string, unknown> & { id: number; effective_date: string }
  >
  const hasMore = result.results.length > limit

  let responseNextToken: string | null = null
  if (hasMore && documents.length > 0) {
    const lastDoc = documents[documents.length - 1]
    responseNextToken = btoa(JSON.stringify({ date: lastDoc.effective_date, id: lastDoc.id }))
  }

  const docIds = documents.map((d) => d.id)
  const statusByDocId = new Map<number, ReturnType<typeof computeProcessingStatus>>()
  const failuresByDocId = new Map<number, ProcessingFailure[]>()
  if (docIds.length > 0) {
    const placeholders = docIds.map(() => '?').join(', ')
    const runsResult = await c.env.DB.prepare(
      `SELECT document_id, id, kind, status, started_at, error
       FROM document_enrichment_run
       WHERE document_id IN (${placeholders})`
    )
      .bind(...docIds)
      .all<{
        document_id: number
        id: number
        kind: string
        status: string
        started_at: string
        error: string | null
      }>()

    const runsByDoc = new Map<number, EnrichmentRunSummary[]>()
    for (const r of runsResult.results) {
      const list = runsByDoc.get(r.document_id) ?? []
      list.push({ id: r.id, kind: r.kind, status: r.status, startedAt: r.started_at, error: r.error })
      runsByDoc.set(r.document_id, list)
    }
    for (const id of docIds) {
      const runs = runsByDoc.get(id) ?? []
      const status = computeProcessingStatus(runs)
      statusByDocId.set(id, status)
      if (status === 'failed') failuresByDocId.set(id, processingFailures(runs))
    }
  }

  const documentsWithStatus = documents.map((d) => ({
    ...d,
    processing_status: statusByDocId.get(d.id) ?? 'pending',
    // Which preprocessing steps failed (and why), when the status is failed.
    processing_failures: failuresByDocId.get(d.id) ?? [],
  }))

  return c.json({
    documents: documentsWithStatus,
    nextToken: responseNextToken,
  })
})

libraryRoutes.get('/document/:id/similar', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) {
    return c.json({ error: 'Invalid document ID' }, 400)
  }

  // 1. Fetch all chunk IDs for this document
  const chunksResult = await c.env.DB.prepare(
    'SELECT id FROM text_chunk WHERE source_document_id = ?'
  )
    .bind(id)
    .all<{ id: number }>()

  const chunkIds = chunksResult.results.map((r) => r.id)
  if (chunkIds.length === 0) {
    return c.json([])
  }

  // 2. Fetch all embeddings (parallel batches of 20)
  const vectorMap = await fetchVectorsByIds(c.env.CHUNK_VECTORS, chunkIds.map(String))
  const validVectors = chunkIds.flatMap((id) => {
    const values = vectorMap.get(String(id))
    return values ? [{ id: String(id), values: Array.from(values) }] : []
  })

  if (validVectors.length === 0) {
    return c.json([])
  }

  // 3. Query nearest neighbors for each chunk vector (parallel)
  const queryResults = await Promise.all(
    validVectors.map((vector) =>
      c.env.CHUNK_VECTORS.query(vector.values, {
        topK: 8,
        namespace: 'document',
        returnMetadata: 'all',
        filter: { sourceDocumentId: { $ne: id } },
      })
    )
  )

  // 4. Build matchCount and bestMatch maps keyed by candidate doc ID
  const matchCount = new Map<number, number>()
  const bestMatch = new Map<number, { chunkId: number; score: number }>()

  for (const result of queryResults) {
    for (const match of result.matches) {
      const meta = match.metadata as { sourceDocumentId?: number; chunkId?: number } | undefined
      const docId = meta?.sourceDocumentId
      const chunkId = meta?.chunkId
      if (docId == null || chunkId == null) continue

      matchCount.set(docId, (matchCount.get(docId) ?? 0) + 1)

      const existing = bestMatch.get(docId)
      if (!existing || match.score > existing.score) {
        bestMatch.set(docId, { chunkId, score: match.score })
      }
    }
  }

  if (matchCount.size === 0) {
    return c.json([])
  }

  // 5. Fetch total chunk counts for all candidate docs in one query
  const candidateDocIds = [...matchCount.keys()]
  const countsPlaceholders = candidateDocIds.map(() => '?').join(', ')
  const countsResult = await c.env.DB.prepare(
    `SELECT source_document_id, COUNT(*) as total
     FROM text_chunk
     WHERE source_document_id IN (${countsPlaceholders})
     GROUP BY source_document_id`
  )
    .bind(...candidateDocIds)
    .all<{ source_document_id: number; total: number }>()

  const totalChunksMap = new Map<number, number>()
  for (const row of countsResult.results) {
    totalChunksMap.set(row.source_document_id, row.total)
  }

  // 6. Compute Jaccard score, sort descending, take top 4
  const scored = candidateDocIds
    .map((docId) => ({
      docId,
      score: (matchCount.get(docId) ?? 0) / (totalChunksMap.get(docId) ?? 1),
      bestChunkId: bestMatch.get(docId)!.chunkId,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)

  if (scored.length === 0) {
    return c.json([])
  }

  // 7. Fetch document metadata + snippet chunk content for top 4
  const top4DocIds = scored.map((s) => s.docId)
  const top4ChunkIds = scored.map((s) => s.bestChunkId)
  const docPlaceholders = top4DocIds.map(() => '?').join(', ')
  const chunkPlaceholders = top4ChunkIds.map(() => '?').join(', ')

  const [docsResult, snippetsResult] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, title, original_doc_filename FROM document WHERE id IN (${docPlaceholders})`
    )
      .bind(...top4DocIds)
      .all<{ id: number; title: string | null; original_doc_filename: string }>(),
    c.env.DB.prepare(
      `SELECT id, content FROM text_chunk WHERE id IN (${chunkPlaceholders})`
    )
      .bind(...top4ChunkIds)
      .all<{ id: number; content: string }>(),
  ])

  const docMap = new Map(docsResult.results.map((d) => [d.id, d]))
  const chunkMap = new Map(snippetsResult.results.map((ch) => [ch.id, ch]))

  const similar = scored
    .map((s) => {
      const doc = docMap.get(s.docId)
      const snippet = chunkMap.get(s.bestChunkId)
      if (!doc) return null
      return {
        id: doc.id,
        title: doc.title,
        filename: doc.original_doc_filename,
        jaccardScore: s.score,
        snippet: (snippet?.content ?? '').slice(0, 300),
      }
    })
    .filter((s): s is NonNullable<typeof s> => s != null)

  return c.json(similar)
})

libraryRoutes.get('/document/:id', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) {
    return c.json({ error: 'Invalid document ID' }, 400)
  }

  const doc = await c.env.DB.prepare(
    `SELECT
      id,
      title,
      original_doc_filename,
      original_doc_mimetype,
      date_uploaded,
      date_last_accessed,
      date_last_modified,
      extracted_doc_location,
      extracted_doc_char_count,
      extracted_doc_unique_char_count,
      parent_id,
      knowledge_scope_id
    FROM document WHERE id = ?`
  )
    .bind(id)
    .first<{
      id: number
      title: string | null
      original_doc_filename: string
      original_doc_mimetype: string
      date_uploaded: string
      date_last_accessed: string | null
      date_last_modified: string | null
      extracted_doc_location: string
      extracted_doc_char_count: number
      extracted_doc_unique_char_count: number
      parent_id: number | null
      knowledge_scope_id: number | null
    }>()

  if (!doc) {
    return c.json({ error: 'Document not found' }, 404)
  }

  // Update last accessed timestamp (non-blocking)
  c.env.DB.prepare('UPDATE document SET date_last_accessed = ? WHERE id = ?')
    .bind(new Date().toISOString(), id)
    .run()

  const extractedContent = await loadExtractedContent(doc.extracted_doc_location, c.env)

  // Fetch text chunks
  const chunksResult = await c.env.DB.prepare(
    `SELECT
      id,
      chunk_order,
      extracted_doc_start_index,
      extracted_doc_end_index,
      content,
      char_count,
      unique_char_count
    FROM text_chunk
    WHERE source_document_id = ?
    ORDER BY chunk_order`
  )
    .bind(id)
    .all<{
      id: number
      chunk_order: number
      extracted_doc_start_index: number
      extracted_doc_end_index: number
      content: string
      char_count: number
      unique_char_count: number
    }>()

  const chunkIds = chunksResult.results.map((c) => c.id)

  // Fetch extracted entities for all chunks
  let entitiesByChunkId: Record<number, Array<{
    id: number
    entityType: string
    extractedText: string | null
    startIndex: number | null
    endIndex: number | null
    label: string | null
    scope: string
    parentId: number | null
    preferredTranslation: string | null
  }>> = {}

  if (chunkIds.length > 0) {
    const entitiesResult = await c.env.DB.prepare(
      `SELECT
        id,
        source_chunk_id,
        entity_type,
        extracted_text,
        chunk_start_index,
        chunk_end_index,
        label,
        scope,
        parent_id,
        preferred_translation
      FROM extracted_entity
      WHERE source_chunk_id IN (SELECT id FROM text_chunk WHERE source_document_id = ?)`
    )
      .bind(id)
      .all<{
        id: number
        source_chunk_id: number
        entity_type: string
        extracted_text: string | null
        chunk_start_index: number | null
        chunk_end_index: number | null
        label: string | null
        scope: string
        parent_id: number | null
        preferred_translation: string | null
      }>()

    for (const entity of entitiesResult.results) {
      const chunkId = entity.source_chunk_id
      if (!entitiesByChunkId[chunkId]) {
        entitiesByChunkId[chunkId] = []
      }
      entitiesByChunkId[chunkId].push({
        id: entity.id,
        entityType: entity.entity_type,
        extractedText: entity.extracted_text,
        startIndex: entity.chunk_start_index,
        endIndex: entity.chunk_end_index,
        label: entity.label,
        scope: entity.scope,
        parentId: entity.parent_id,
        preferredTranslation: entity.preferred_translation,
      })
    }

    // Apply cross-type overlap removal per chunk (entities are now inserted independently per type)
    for (const chunkId of Object.keys(entitiesByChunkId)) {
      const chunkEntities = entitiesByChunkId[Number(chunkId)]
      const positioned = chunkEntities.filter(
        (e) => e.startIndex !== null && e.endIndex !== null
      )
      const unpositioned = chunkEntities.filter(
        (e) => e.startIndex === null || e.endIndex === null
      )
      const dedupedPositioned = removeOverlaps(
        positioned.map((e) => ({
          nodeType: e.entityType,
          text: e.extractedText ?? '',
          startIndex: e.startIndex!,
          endIndex: e.endIndex!,
        }))
      )
      const dedupedIds = new Set(
        dedupedPositioned.map((d) =>
          positioned.find(
            (e) => e.startIndex === d.startIndex && e.endIndex === d.endIndex && e.entityType === d.nodeType
          )?.id
        )
      )
      entitiesByChunkId[Number(chunkId)] = [
        ...positioned.filter((e) => dedupedIds.has(e.id)),
        ...unpositioned,
      ]
    }
  }

  // Fetch document-scope entities + both relationship scopes in parallel
  const [allEntitiesResult, chunkRelsResult, docRelsResult] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, source_chunk_id, entity_type, extracted_text,
              chunk_start_index, chunk_end_index, label, scope, parent_id,
              preferred_translation
       FROM extracted_entity
       WHERE source_document_id = ? AND scope = 'document'
       ORDER BY id`
    )
      .bind(id)
      .all<{
        id: number
        source_chunk_id: number | null
        entity_type: string
        extracted_text: string | null
        chunk_start_index: number | null
        chunk_end_index: number | null
        label: string | null
        scope: string
        parent_id: number | null
        preferred_translation: string | null
      }>(),
    c.env.DB.prepare(
      `SELECT er.id, er.from_entity_id, er.to_entity_id, er.edge_type, er.explanation,
              fe.extracted_text AS from_text, fe.entity_type AS from_type,
              te.extracted_text AS to_text, te.entity_type AS to_type,
              et.reverse_name AS edge_reverse_name
       FROM extracted_relationship er
       JOIN extracted_entity fe ON fe.id = er.from_entity_id
       JOIN extracted_entity te ON te.id = er.to_entity_id
       LEFT JOIN edge_type et ON et.name = er.edge_type
       WHERE er.source_document_id = ? AND er.scope = 'chunk'`
    )
      .bind(id)
      .all<{
        id: number
        from_entity_id: number
        to_entity_id: number
        edge_type: string
        explanation: string | null
        from_text: string | null
        from_type: string
        to_text: string | null
        to_type: string
        edge_reverse_name: string | null
      }>(),
    c.env.DB.prepare(
      `SELECT er.id, er.from_entity_id, er.to_entity_id, er.edge_type, er.explanation,
              fe.label AS from_label, fe.entity_type AS from_type,
              te.label AS to_label, te.entity_type AS to_type,
              et.reverse_name AS edge_reverse_name
       FROM extracted_relationship er
       JOIN extracted_entity fe ON fe.id = er.from_entity_id
       JOIN extracted_entity te ON te.id = er.to_entity_id
       LEFT JOIN edge_type et ON et.name = er.edge_type
       WHERE er.source_document_id = ? AND er.scope = 'document'`
    )
      .bind(id)
      .all<{
        id: number
        from_entity_id: number
        to_entity_id: number
        edge_type: string
        explanation: string | null
        from_label: string | null
        from_type: string
        to_label: string | null
        to_type: string
        edge_reverse_name: string | null
      }>(),
  ])

  const entities = allEntitiesResult.results.map((e) => ({
    id: e.id,
    chunkId: e.source_chunk_id,
    entityType: e.entity_type,
    extractedText: e.extracted_text,
    startIndex: e.chunk_start_index,
    endIndex: e.chunk_end_index,
    label: e.label,
    scope: e.scope,
    parentId: e.parent_id,
    preferredTranslation: e.preferred_translation,
  }))

  const chunkRelationships = chunkRelsResult.results.map((r) => ({
    id: r.id,
    fromEntityId: r.from_entity_id,
    toEntityId: r.to_entity_id,
    edgeType: r.edge_type,
    edgeReverseName: r.edge_reverse_name,
    explanation: r.explanation,
    fromText: r.from_text,
    fromType: r.from_type,
    toText: r.to_text,
    toType: r.to_type,
  }))

  const relationships = docRelsResult.results.map((r) => ({
    id: r.id,
    fromEntityId: r.from_entity_id,
    toEntityId: r.to_entity_id,
    edgeType: r.edge_type,
    edgeReverseName: r.edge_reverse_name,
    explanation: r.explanation,
    fromLabel: r.from_label,
    fromType: r.from_type,
    toLabel: r.to_label,
    toType: r.to_type,
  }))

  // Fetch latest translation draft and all available draft numbers for each chunk
  const translationsByChunkId: Record<number, { content: string; draftNumber: number; translator: string; dateLastModified: string | null }> = {}
  const availableDraftsByChunkId: Record<number, number[]> = {}
  const draftsByChunkId: Record<number, DraftMeta[]> = {}
  // The stream shown (?stream=, main by default): each passage's head and history are read through its lineage.
  const shown = await requestedStream(c, id)
  if (!shown) return c.json({ error: 'Unknown stream' }, 404)
  const inLineage = new Set(shown.lineage)
  if (chunkIds.length > 0) {
    const allDraftsResult = await c.env.DB.prepare(
      `SELECT text_chunk_id, ${DRAFT_META_COLUMNS}, content
       FROM translation_chunk
       WHERE text_chunk_id IN (SELECT id FROM text_chunk WHERE source_document_id = ?)
       ORDER BY draft_number`
    )
      .bind(id)
      .all<DraftMetaRow & { text_chunk_id: number; content: string }>()
    const all = allDraftsResult.results
    const heads = headsByChunk(all.filter((r) => inLineage.has(r.stream_id)), shown.lineage)
    for (const [chunkId, row] of heads) {
      translationsByChunkId[chunkId] = { content: row.content, draftNumber: row.draft_number, translator: row.translator, dateLastModified: row.date_last_modified }
    }
    for (const [chunkId, rows] of historyByChunk(all, heads, shown.stream?.id ?? null)) {
      availableDraftsByChunkId[chunkId] = rows.map((r) => r.draft_number)
      draftsByChunkId[chunkId] = rows.map(draftMeta)
    }
  }

  // Map chunks with their entities
  const chunks = chunksResult.results.map((chunk) => ({
    id: chunk.id,
    order: chunk.chunk_order,
    startIndex: chunk.extracted_doc_start_index,
    endIndex: chunk.extracted_doc_end_index,
    content: chunk.content,
    charCount: chunk.char_count,
    uniqueCharCount: chunk.unique_char_count,
    entities: entitiesByChunkId[chunk.id] || [],
    translation: translationsByChunkId[chunk.id]?.content ?? null,
    translationDraftNumber: translationsByChunkId[chunk.id]?.draftNumber ?? null,
    translationTranslator: translationsByChunkId[chunk.id]?.translator ?? null,
    translationDateLastModified: translationsByChunkId[chunk.id]?.dateLastModified ?? null,
    availableTranslationDrafts: availableDraftsByChunkId[chunk.id] ?? [],
    translationDrafts: draftsByChunkId[chunk.id] ?? [],
  }))

  return c.json({
    id: doc.id,
    title: doc.title,
    filename: doc.original_doc_filename,
    mimetype: doc.original_doc_mimetype,
    dateUploaded: doc.date_uploaded,
    dateLastAccessed: doc.date_last_accessed,
    dateLastModified: doc.date_last_modified,
    charCount: doc.extracted_doc_char_count,
    uniqueCharCount: doc.extracted_doc_unique_char_count,
    parentId: doc.parent_id,
    knowledgeScopeId: doc.knowledge_scope_id,
    extractedContent,
    entities,
    chunks,
    chunkRelationships,
    translationStream: shown.stream,
    relationships,
  })
})

libraryRoutes.post('/chunks/seen', async (c) => {
  const userId = getUserId(c)
  if (userType(userId) === 'public') {
    return new Response(null, { status: 204 })
  }

  const body = await c.req.json<{ chunkIds: unknown }>().catch(() => null)
  if (!body || !Array.isArray(body.chunkIds)) {
    return new Response(null, { status: 204 })
  }

  const chunkIds = Array.from(
    new Set(
      body.chunkIds
        .map((v) => (typeof v === 'number' ? v : parseInt(String(v), 10)))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  ).slice(0, 200)

  if (chunkIds.length === 0) {
    return new Response(null, { status: 204 })
  }

  c.executionCtx.waitUntil(
    (async () => {
      const contents: string[] = []
      for (let i = 0; i < chunkIds.length; i += 99) {
        const batch = chunkIds.slice(i, i + 99)
        const placeholders = batch.map(() => '?').join(', ')
        const result = await c.env.DB.prepare(
          `SELECT content FROM text_chunk WHERE id IN (${placeholders})`
        )
          .bind(...batch)
          .all<{ content: string }>()
        for (const row of result.results) contents.push(row.content)
      }
      if (contents.length === 0) return
      const terms = await extractTermsFromText(contents.join('\n'), c.env.DB)
      if (terms.length === 0) return
      const lexicon = c.env.LEXICON.get(c.env.LEXICON.idFromName(userId))
      await lexicon.markSeenBulk(terms)
    })()
  )

  return new Response(null, { status: 204 })
})

libraryRoutes.get('/chunk/:chunkId/translation', async (c) => {
  const chunkId = parseInt(c.req.param('chunkId'), 10)
  const draftNumber = parseInt(c.req.query('draft') ?? '', 10)
  if (isNaN(chunkId) || isNaN(draftNumber)) {
    return c.json({ error: 'Invalid parameters' }, 400)
  }

  const row = await c.env.DB.prepare(
    'SELECT content FROM translation_chunk WHERE text_chunk_id = ? AND draft_number = ? LIMIT 1'
  )
    .bind(chunkId, draftNumber)
    .first<{ content: string }>()

  if (!row) return c.json({ error: 'Not found' }, 404)
  return c.json({ content: row.content })
})

// GET /api/library/chunk/:chunkId/drafts?stream=
// A chunk's translation history in a stream (who, when, a preview, its place in the draft tree) and the head's content
// — the draft history menu, and how an open document picks up drafts written in the background (retranslation).
libraryRoutes.get('/chunk/:chunkId/drafts', async (c) => {
  const chunkId = parseInt(c.req.param('chunkId'), 10)
  if (isNaN(chunkId)) return c.json({ error: 'Invalid chunk ID' }, 400)
  const chunk = await c.env.DB.prepare('SELECT source_document_id FROM text_chunk WHERE id = ?').bind(chunkId)
    .first<{ source_document_id: number }>()
  if (!chunk) return c.json({ error: 'Not found' }, 404)
  const shown = await requestedStream(c, chunk.source_document_id)
  if (!shown) return c.json({ error: 'Unknown stream' }, 404)
  const { results } = await c.env.DB.prepare(
    `SELECT text_chunk_id, ${DRAFT_META_COLUMNS}, content FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number`
  )
    .bind(chunkId)
    .all<DraftMetaRow & { text_chunk_id: number; content: string }>()
  const inLineage = new Set(shown.lineage)
  const heads = headsByChunk(results.filter((r) => inLineage.has(r.stream_id)), shown.lineage)
  const head = heads.get(chunkId)
  return c.json({
    drafts: (historyByChunk(results, heads, shown.stream?.id ?? null).get(chunkId) ?? []).map(draftMeta),
    latest: head ? { draftNumber: head.draft_number, content: head.content, translator: head.translator, dateLastModified: head.date_last_modified } : null,
  })
})

// GET /api/library/document/:id/streams — the document's translation streams besides main.
libraryRoutes.get('/document/:id/streams', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  return c.json(await listStreams(c.env.DB, id))
})

// POST /api/library/document/:id/streams { name, kind: 'human' | 'ai', from?: streamId | 'main' | null }
// `from` absent or null: the stream starts empty (a human stream for practice); 'main' or a stream id: it follows that
// stream until a passage is first written in it.
libraryRoutes.post('/document/:id/streams', async (c) => {
  const userId = getUserId(c)
  if (userType(userId) === 'public') return c.json({ error: 'Unauthorized' }, 401)
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const body = await c.req.json<{ name?: string; kind?: StreamKind; from?: number | 'main' | null }>()
  const name = body.name?.trim()
  if (!name || name.length > 60) return c.json({ error: 'A name (up to 60 characters) is required' }, 400)
  if (name.toLowerCase() === 'main') return c.json({ error: '“Main” is the shared stream' }, 400)
  if (body.kind !== 'human' && body.kind !== 'ai') return c.json({ error: 'kind must be human or ai' }, 400)
  const exists = await c.env.DB.prepare('SELECT 1 FROM document WHERE id = ?').bind(id).first()
  if (!exists) return c.json({ error: 'Not found' }, 404)
  const streams = await listStreams(c.env.DB, id)
  if (streams.some((s) => s.name.toLowerCase() === name.toLowerCase())) return c.json({ error: 'A stream with that name exists' }, 409)
  let forkedFrom: number | null = null
  if (typeof body.from === 'number') {
    if (!streams.some((s) => s.id === body.from)) return c.json({ error: 'Unknown stream to start from' }, 400)
    forkedFrom = body.from
  }
  const stream = await createStream(c.env.DB, {
    documentId: id, name, kind: body.kind, owner: body.kind === 'human' ? userId : null,
    forkedFrom, startsEmpty: body.from == null,
  })
  return c.json(stream, 201)
})

libraryRoutes.put('/chunk/:chunkId/translation', async (c) => {
  const userId = getUserId(c)
  if (userType(userId) === 'public') {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const chunkId = parseInt(c.req.param('chunkId'), 10)
  if (isNaN(chunkId)) {
    return c.json({ error: 'Invalid chunk ID' }, 400)
  }

  // baseDraft: the draft number the edit started from. Editing an older draft (or restoring one) must not overwrite
  // the latest draft, even the user's own: it becomes a new draft. streamId: the stream written to (absent = main).
  const body = await c.req.json<{ content: string; baseDraft?: number | null; streamId?: number | null; mergeParentId?: number | null }>()
  if (typeof body.content !== 'string') {
    return c.json({ error: 'content is required' }, 400)
  }

  const chunkRow = await c.env.DB.prepare('SELECT source_document_id FROM text_chunk WHERE id = ?').bind(chunkId)
    .first<{ source_document_id: number }>()
  if (!chunkRow) return c.json({ error: 'Not found' }, 404)
  const streamId = typeof body.streamId === 'number' ? body.streamId : null
  const stream = streamId == null ? null : await getStream(c.env.DB, streamId)
  if (streamId != null && (!stream || stream.documentId !== chunkRow.source_document_id)) {
    return c.json({ error: 'Unknown stream' }, 404)
  }
  if (!mayWrite(stream, userId)) return c.json({ error: 'This practice stream belongs to someone else' }, 403)

  const { draftNumber, created, dateLastModified: now } = await saveDraft(c.env, chunkId, body.content, userId, {
    stream, baseDraft: body.baseDraft, mergeParentId: typeof body.mergeParentId === 'number' ? body.mergeParentId : null,
  })

  if (created) {
    c.executionCtx.waitUntil(
      c.env.DB.prepare('SELECT content FROM text_chunk WHERE id = ?')
        .bind(chunkId)
        .first<{ content: string }>()
        .then((row) => {
          if (!row) return
          return extractTermsFromText(row.content, c.env.DB).then((terms) => {
            if (terms.length === 0) return
            const lexicon = c.env.LEXICON.get(c.env.LEXICON.idFromName(userId))
            return lexicon.markLearnedBulk(terms)
          })
        })
    )
  }

  return c.json({ draftNumber, translator: userId, dateLastModified: now, created })
})

// POST /api/library/document/:id/reembed
// Re-embeds the document's chunks with the current embedding model. Run after
// EMBEDDING_MODEL changes; each run is recorded as a chunk_embedding enrichment.
libraryRoutes.post('/document/:id/reembed', async (c) => {
  if (userType(getUserId(c)) === 'public') {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)

  const doc = await c.env.DB.prepare('SELECT id FROM document WHERE id = ?').bind(id).first()
  if (!doc) return c.json({ error: 'Document not found' }, 404)

  try {
    return c.json(await reembedDocument(c.env, id))
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Re-embed failed' }, 500)
  }
})

// POST /api/library/document/:id/recoreference
// Re-runs within-document coreference over the stored chunk mentions, rebuilds
// the document-scope relationships, and re-links the document to its knowledge
// scope. Use after coreference fixes, or when a document's entities were merged
// wrongly. Takes one LLM call (10–60 s); the response carries the result.
libraryRoutes.post('/document/:id/recoreference', async (c) => {
  if (userType(getUserId(c)) === 'public') {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)

  const doc = await c.env.DB.prepare('SELECT id FROM document WHERE id = ?').bind(id).first()
  if (!doc) return c.json({ error: 'Document not found' }, 404)

  try {
    return c.json(await rerunDocumentCoreference(c.env, id))
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Coreference failed' }, 500)
  }
})

// POST /api/library/document/:id/reingest
// Re-runs the ingestion workflow (extract, chunk, embed, entities, relationships,
// initial translation) for a document that has no chunks — e.g. after a table
// rebuild cascade-deleted them. Refuses when chunks exist, since ingestion would
// add a second set rather than replace the first.
libraryRoutes.post('/document/:id/reingest', async (c) => {
  if (userType(getUserId(c)) === 'public') {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)

  const doc = await c.env.DB.prepare(
    `SELECT original_doc_location, original_doc_filename, original_doc_mimetype, original_doc_content_hash,
            date_uploaded, parent_id, knowledge_scope_id,
            (SELECT COUNT(*) FROM text_chunk WHERE source_document_id = document.id) AS chunk_count
     FROM document WHERE id = ?`
  )
    .bind(id)
    .first<{
      original_doc_location: string
      original_doc_filename: string
      original_doc_mimetype: string
      original_doc_content_hash: string
      date_uploaded: string
      parent_id: number | null
      knowledge_scope_id: number | null
      chunk_count: number
    }>()
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.chunk_count > 0) {
    return c.json({ error: `Document already has ${doc.chunk_count} chunks` }, 409)
  }

  const instance = await c.env.INGEST_DOCUMENT_WORKFLOW.create({
    params: {
      documentId: id,
      location: doc.original_doc_location,
      filename: doc.original_doc_filename,
      mimetype: doc.original_doc_mimetype,
      contentHash: doc.original_doc_content_hash,
      dateUploaded: doc.date_uploaded,
      parentId: doc.parent_id,
      knowledgeScopeId: doc.knowledge_scope_id,
    },
  })
  return c.json({ documentId: id, workflowId: instance.id }, 202)
})

// POST /api/library/reembed
// Re-embeds every document's chunks. Documents run sequentially; one failing
// doesn't stop the rest. The response lists per-document outcomes.
libraryRoutes.post('/reembed', async (c) => {
  if (userType(getUserId(c)) === 'public') {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const docs = await c.env.DB.prepare('SELECT id FROM document ORDER BY id').all<{ id: number }>()

  const succeeded: ReembedResult[] = []
  const failed: Array<{ documentId: number; error: string }> = []
  for (const d of docs.results) {
    try {
      succeeded.push(await reembedDocument(c.env, d.id))
    } catch (err) {
      failed.push({ documentId: d.id, error: err instanceof Error ? err.message : String(err) })
    }
  }

  return c.json({
    documentsProcessed: succeeded.length,
    chunksEmbedded: succeeded.reduce((n, r) => n + r.chunksEmbedded, 0),
    failed,
  })
})

/** A run this old that never finished is not running any more (its workflow died, e.g. with the dev server). */
const RUN_STALE_MS = 60 * 60_000

// GET /api/library/document/:id/changes — what the document has now, as versions to compare: per chunk its current shared
// draft and its stored alignment, its content (chunks, entities, relationships), and the latest run of each kind of
// background work. How an open page notices work done without it (src/composables/useBackgroundWork.ts).
libraryRoutes.get('/document/:id/changes', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const db = c.env.DB
  const [drafts, alignments, content, runs] = await Promise.all([
    db.prepare(
      `SELECT d.text_chunk_id AS chunk, MAX(d.draft_number) AS n, d.date_last_modified AS at
       FROM translation_chunk d JOIN text_chunk t ON t.id = d.text_chunk_id
       WHERE t.source_document_id = ? AND d.stream_id IS NULL GROUP BY d.text_chunk_id`, // with MAX, `at` is that draft's
    ).bind(id).all<{ chunk: number; n: number; at: string | null }>(),
    db.prepare(
      `SELECT a.text_chunk_id AS chunk, substr(a.target_hash, 1, 16) AS target, length(a.classification) AS size,
              json_extract(a.classification, '$.judged.at') AS judged
       FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id WHERE t.source_document_id = ?`,
    ).bind(id).all<{ chunk: number; target: string; size: number | null; judged: string | null }>(),
    db.prepare(
      `SELECT (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) FROM text_chunk WHERE source_document_id = ?1) || ' ' ||
              (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COALESCE(MAX(preferred_translation_date), '') FROM extracted_entity
               WHERE source_document_id = ?1 OR source_chunk_id IN (SELECT id FROM text_chunk WHERE source_document_id = ?1)) || ' ' ||
              (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) FROM extracted_relationship WHERE source_document_id = ?1) AS v`,
    ).bind(id).first<{ v: string }>(),
    db.prepare('SELECT kind, status, started_at FROM document_enrichment_run WHERE document_id = ? ORDER BY started_at DESC, id DESC')
      .bind(id).all<{ kind: string; status: string; started_at: string }>(),
  ])
  const latest = new Map<string, { kind: string; status: string }>()
  for (const r of runs.results) {
    if (latest.has(r.kind)) continue
    const stale = r.status === 'in_progress' && Date.now() - Date.parse(r.started_at) > RUN_STALE_MS
    latest.set(r.kind, { kind: r.kind, status: stale ? 'stale' : r.status })
  }
  return c.json({
    drafts: Object.fromEntries(drafts.results.map((r) => [r.chunk, `${r.n}@${r.at ?? ''}`])),
    alignments: Object.fromEntries(alignments.results.map((r) => [r.chunk, `${r.target}:${r.size ?? 0}:${r.judged ?? ''}`])),
    content: content?.v ?? '',
    runs: [...latest.values()],
  })
})

libraryRoutes.get('/document/:id/enrichments', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)

  const rows = await c.env.DB.prepare(
    `SELECT id, kind, status, model, params_json, ontology_json,
            result_summary_json, error, started_at, completed_at
     FROM document_enrichment_run
     WHERE document_id = ?
     ORDER BY started_at DESC, id DESC`
  )
    .bind(id)
    .all<{
      id: number
      kind: string
      status: string
      model: string | null
      params_json: string
      ontology_json: string
      result_summary_json: string | null
      error: string | null
      started_at: string
      completed_at: string | null
    }>()

  const parse = (s: string | null) => {
    if (s === null) return null
    try {
      return JSON.parse(s)
    } catch {
      return null
    }
  }

  return c.json({
    enrichments: rows.results.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      model: r.model,
      params: parse(r.params_json),
      ontology: parse(r.ontology_json),
      resultSummary: parse(r.result_summary_json),
      error: r.error,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    })),
  })
})

libraryRoutes.get('/document/:id/original', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) {
    return c.json({ error: 'Invalid document ID' }, 400)
  }

  const doc = await c.env.DB.prepare(
    'SELECT original_doc_location, original_doc_filename, original_doc_mimetype FROM document WHERE id = ?'
  )
    .bind(id)
    .first<{
      original_doc_location: string
      original_doc_filename: string
      original_doc_mimetype: string
    }>()

  if (!doc) {
    return c.json({ error: 'Document not found' }, 404)
  }

  const object = await c.env.DOCUMENTS.get(doc.original_doc_location)
  if (!object) {
    return c.json({ error: 'File not found in storage' }, 404)
  }

  const headers = new Headers()
  headers.set('Content-Type', doc.original_doc_mimetype)
  headers.set(
    'Content-Disposition',
    `attachment; filename="${doc.original_doc_filename.replace(/"/g, '\\"')}"`
  )

  return new Response(object.body, { headers })
})

// List all folders
libraryRoutes.get('/folder', async (c) => {
  const result = await c.env.DB.prepare(
    'SELECT id, name, parent_id, group_type, knowledge_scope_id FROM document_group ORDER BY name'
  ).all<{
    id: number
    name: string
    parent_id: number | null
    group_type: string
    knowledge_scope_id: number | null
  }>()

  const folders = result.results.map((f) => ({
    id: f.id,
    name: f.name,
    parentId: f.parent_id,
    groupType: f.group_type,
    knowledgeScopeId: f.knowledge_scope_id,
  }))

  return c.json({ folders })
})

// Create a new folder, at the root or inside parentId
libraryRoutes.post('/folder', async (c) => {
  const body = await c.req.json<{
    name: string
    groupType: string
    knowledgeScopeId?: number | null
    parentId?: number | null
  }>()

  if (!body.name || body.name.trim() === '') {
    return c.json({ error: 'Folder name is required' }, 400)
  }

  const validTypes = ['book', 'series', 'collection']
  if (!validTypes.includes(body.groupType)) {
    return c.json({ error: `Invalid folder type. Must be one of: ${validTypes.join(', ')}` }, 400)
  }

  const parentField = parseFolderIdField(body.parentId)
  if (parentField === 'invalid') return c.json({ error: 'Invalid parentId' }, 400)
  const parentId = parentField ?? null
  if (parentId !== null && !(await folderExists(c.env.DB, parentId))) {
    return c.json({ error: 'Parent folder not found' }, 404)
  }

  const knowledgeScopeId = body.knowledgeScopeId ?? null
  if (knowledgeScopeId !== null) {
    const scope = await c.env.DB.prepare('SELECT id FROM knowledge_scope WHERE id = ?')
      .bind(knowledgeScopeId)
      .first()
    if (!scope) return c.json({ error: 'Knowledge scope not found' }, 404)
  }

  const result = await c.env.DB.prepare(
    'INSERT INTO document_group (name, parent_id, group_type, knowledge_scope_id) VALUES (?, ?, ?, ?) RETURNING id'
  )
    .bind(body.name.trim(), parentId, body.groupType, knowledgeScopeId)
    .first<{ id: number }>()

  if (!result) {
    return c.json({ error: 'Failed to create folder' }, 500)
  }

  return c.json(
    { id: result.id, name: body.name.trim(), groupType: body.groupType, knowledgeScopeId, parentId },
    201
  )
})

// Rename a folder, change its scope affinity, or move it (parentId; null =
// root). Moving never touches documents: a document's knowledge scope is
// permanent once set, and those without one keep inheriting from their
// nearest ancestor folder, wherever that now is. Everything is validated
// before anything is written.
libraryRoutes.patch('/folder/:id', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) {
    return c.json({ error: 'Invalid folder ID' }, 400)
  }

  const body = await c.req.json<{
    name?: string
    knowledgeScopeId?: number | null
    parentId?: number | null
  }>()

  if (!(await folderExists(c.env.DB, id))) {
    return c.json({ error: 'Folder not found' }, 404)
  }

  if (body.name !== undefined && body.name.trim() === '') {
    return c.json({ error: 'Folder name is required' }, 400)
  }

  if (body.knowledgeScopeId !== undefined && body.knowledgeScopeId !== null) {
    const scope = await c.env.DB.prepare('SELECT id FROM knowledge_scope WHERE id = ?')
      .bind(body.knowledgeScopeId)
      .first()
    if (!scope) return c.json({ error: 'Knowledge scope not found' }, 404)
  }

  const parentId = parseFolderIdField(body.parentId)
  if (parentId === 'invalid') return c.json({ error: 'Invalid parentId' }, 400)
  if (parentId !== undefined && parentId !== null) {
    const rows = await c.env.DB.prepare('SELECT id, parent_id FROM document_group').all<{
      id: number
      parent_id: number | null
    }>()
    if (!rows.results.some((r) => r.id === parentId)) {
      return c.json({ error: 'Parent folder not found' }, 404)
    }
    if (wouldCreateFolderCycle(rows.results, id, parentId)) {
      return c.json({ error: 'A folder cannot be moved into itself or one of its subfolders' }, 400)
    }
  }

  if (body.name !== undefined) {
    await c.env.DB.prepare('UPDATE document_group SET name = ? WHERE id = ?')
      .bind(body.name.trim(), id)
      .run()
  }

  if (body.knowledgeScopeId !== undefined) {
    await c.env.DB.prepare('UPDATE document_group SET knowledge_scope_id = ? WHERE id = ?')
      .bind(body.knowledgeScopeId, id)
      .run()
  }

  if (parentId !== undefined) {
    await c.env.DB.prepare('UPDATE document_group SET parent_id = ? WHERE id = ?')
      .bind(parentId, id)
      .run()
  }

  return c.json({ success: true })
})

// Move document to folder
libraryRoutes.patch('/document/:id', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) {
    return c.json({ error: 'Invalid document ID' }, 400)
  }

  const body = await c.req.json<{ folderId?: number | null; knowledgeScopeId?: number | null }>()

  // Verify document exists
  const doc = await c.env.DB.prepare(
    'SELECT id, knowledge_scope_id FROM document WHERE id = ?'
  )
    .bind(id)
    .first<{ id: number; knowledge_scope_id: number | null }>()

  if (!doc) {
    return c.json({ error: 'Document not found' }, 404)
  }

  // Move between folders (organization) — independent of knowledge scope.
  if (body.folderId !== undefined) {
    if (body.folderId !== null) {
      const folder = await c.env.DB.prepare('SELECT id FROM document_group WHERE id = ?')
        .bind(body.folderId)
        .first()
      if (!folder) {
        return c.json({ error: 'Folder not found' }, 404)
      }
    }
    await c.env.DB.prepare('UPDATE document SET parent_id = ? WHERE id = ?')
      .bind(body.folderId, id)
      .run()

    // Apply the destination folder's knowledge-scope affinity when the document
    // has no scope yet and the caller didn't set one explicitly in this request.
    if (
      body.folderId !== null &&
      doc.knowledge_scope_id === null &&
      body.knowledgeScopeId === undefined
    ) {
      const affinity = await resolveFolderAffinity(c.env.DB, body.folderId)
      if (affinity !== null) {
        await c.env.DB.prepare('UPDATE document SET knowledge_scope_id = ? WHERE id = ?')
          .bind(affinity, id)
          .run()
      }
    }
  }

  // Assign to a knowledge scope (entity universe) — independent of folder.
  // Once set, the assignment is permanent (changing or clearing is rejected).
  let promoteAfterAssign: { documentId: number; scopeId: number } | null = null
  if (body.knowledgeScopeId !== undefined) {
    if (!canAssignDocumentScope(doc.knowledge_scope_id, body.knowledgeScopeId ?? null)) {
      return c.json(
        { error: 'Document knowledge scope is permanent and cannot be changed' },
        409
      )
    }
    if (body.knowledgeScopeId !== null) {
      const scope = await c.env.DB.prepare('SELECT id FROM knowledge_scope WHERE id = ?')
        .bind(body.knowledgeScopeId)
        .first()
      if (!scope) {
        return c.json({ error: 'Knowledge scope not found' }, 404)
      }
    }
    if (body.knowledgeScopeId !== doc.knowledge_scope_id) {
      await c.env.DB.prepare('UPDATE document SET knowledge_scope_id = ? WHERE id = ?')
        .bind(body.knowledgeScopeId, id)
        .run()
      // First-time assignment (null → scopeX) — kick off scope promotion async.
      if (doc.knowledge_scope_id === null && body.knowledgeScopeId !== null) {
        promoteAfterAssign = { documentId: id, scopeId: body.knowledgeScopeId }
      }
    }
  }

  if (promoteAfterAssign) {
    const { documentId, scopeId } = promoteAfterAssign
    c.executionCtx.waitUntil(runScopePromotionAsync(c.env, documentId, scopeId))
  }

  return c.json({ success: true })
})

async function runScopePromotionAsync(
  env: Env,
  triggerDocumentId: number,
  knowledgeScopeId: number
): Promise<void> {
  // Failures are recorded as a failed enrichment run.
  await runScopePromotion(env, triggerDocumentId, knowledgeScopeId, { params: { trigger: 'late_assignment' } }).catch(() => {})
}

async function folderExists(db: D1Database, folderId: number): Promise<boolean> {
  const folder = await db.prepare('SELECT id FROM document_group WHERE id = ?').bind(folderId).first()
  return folder !== null
}

type IngestStartResult =
  | { ok: true; documentId: number; workflowId: string }
  | { ok: false; error: string }

// Create the document row for a newly stored original and kick off ingestion.
async function createDocumentAndIngest(
  env: Env,
  fileInfo: NewFileInfo,
  folderId: number | null
): Promise<IngestStartResult> {
  // A document uploaded into a folder inherits that folder's nearest-ancestor
  // knowledge-scope affinity (it has no scope of its own yet).
  const knowledgeScopeId = await resolveFolderAffinity(env.DB, folderId)
  const dateUploaded = new Date().toISOString()

  // Create the document row immediately (extraction fields are NULL until the
  // workflow's first phase completes) so it shows up as "Pending" right away,
  // and so a failed extraction still leaves a visible row.
  const created = await env.DB.prepare(
    `INSERT INTO document (
      original_doc_location,
      original_doc_filename,
      original_doc_mimetype,
      original_doc_content_hash,
      date_uploaded,
      parent_id,
      knowledge_scope_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    RETURNING id`
  )
    .bind(
      fileInfo.location,
      fileInfo.filename,
      fileInfo.mimetype,
      fileInfo.contentHash,
      dateUploaded,
      folderId,
      knowledgeScopeId
    )
    .first<{ id: number }>()

  if (!created) {
    return { ok: false, error: 'Failed to create document record' }
  }

  // Kick off the ingestion workflow for new documents
  const instance = await env.INGEST_DOCUMENT_WORKFLOW.create({
    params: {
      documentId: created.id,
      location: fileInfo.location,
      filename: fileInfo.filename,
      mimetype: fileInfo.mimetype,
      contentHash: fileInfo.contentHash,
      dateUploaded,
      parentId: folderId,
      knowledgeScopeId,
    },
  })

  return { ok: true, documentId: created.id, workflowId: instance.id }
}

// Shared tail of the upload and URL-import routes: report a duplicate, or
// create the document row, start ingestion, and respond 201.
async function respondWithIngest(
  c: Context<{ Bindings: Env }>,
  fileInfo: UploadedFileInfo,
  folderId: number | null,
  message: string,
  extra: Record<string, string> = {}
) {
  if (fileInfo.alreadyExists) {
    return c.json({
      message: 'Document already exists',
      documentId: fileInfo.existingId,
      alreadyExists: true,
    })
  }

  const started = await createDocumentAndIngest(c.env, fileInfo, folderId)
  if (!started.ok) {
    return c.json({ error: started.error }, 500)
  }

  return c.json(
    {
      message,
      workflowId: started.workflowId,
      documentId: started.documentId,
      ...extra,
      alreadyExists: false,
    },
    201
  )
}

libraryRoutes.post('/document', async (c) => {
  const formData = await c.req.formData()
  const file = formData.get('file')
  const folderIdStr = formData.get('folderId')
  const folderId = folderIdStr ? parseInt(folderIdStr as string, 10) : null

  if (!file || !(file instanceof File)) {
    return c.json({ error: 'No file provided' }, 400)
  }

  // Verify folder exists if provided
  if (folderId !== null && !(await folderExists(c.env.DB, folderId))) {
    return c.json({ error: 'Folder not found' }, 404)
  }

  // Reject what ingestion can't read before storing it, or the document would
  // sit at "Pending" forever after its extraction step throws.
  const data = await file.arrayBuffer()
  const mimetype = uploadedFileMimetype(file, data)
  if (!isSupportedMimetype(mimetype)) {
    return c.json({ error: `Unsupported file type: ${file.name} (${mimetype})` }, 415)
  }

  const fileInfo = await storeOriginalFile({ data, filename: file.name, mimetype }, c.env)
  return respondWithIngest(c, fileInfo, folderId, 'Document uploaded and processing started')
})

// Import a webpage (or any supported file) by URL (issue #8). The page is
// fetched server-side with a browser user agent, its raw bytes stored as the
// original, and the normal ingestion pipeline converts it to Markdown.
libraryRoutes.post('/document/url', async (c) => {
  const body = await c.req.json<{ url?: unknown; folderId?: unknown }>().catch(() => null)
  if (!body || typeof body.url !== 'string' || !body.url.trim()) {
    return c.json({ error: 'No URL provided' }, 400)
  }
  const folderId =
    body.folderId === null || body.folderId === undefined || body.folderId === ''
      ? null
      : Number(body.folderId)
  if (folderId !== null && !Number.isInteger(folderId)) {
    return c.json({ error: 'Invalid folderId' }, 400)
  }
  if (folderId !== null && !(await folderExists(c.env.DB, folderId))) {
    return c.json({ error: 'Folder not found' }, 404)
  }

  let page: FetchedWebpage
  try {
    page = await fetchWebpage(parseImportUrl(body.url))
  } catch (err) {
    if (err instanceof WebpageImportError) {
      return c.json({ error: err.message }, err.status)
    }
    throw err
  }

  if (!isSupportedMimetype(page.mimetype)) {
    return c.json({ error: `Unsupported content type at URL: ${page.mimetype}` }, 415)
  }

  const fileInfo = await storeOriginalFile(
    {
      data: page.data,
      filename: filenameForUrl(page.url, page.mimetype),
      mimetype: page.mimetype,
      customMetadata: {
        sourceUrl: page.url,
        ...(page.charset ? { charset: page.charset } : {}),
      },
    },
    c.env
  )
  return respondWithIngest(c, fileInfo, folderId, 'Webpage imported and processing started', {
    sourceUrl: page.url,
  })
})

// Import a Project Gutenberg book as a new root-level `book` collection, one
// document per chapter (chapters are detected from heading lines; a book with
// none becomes a single document).
// Search the Project Gutenberg catalog (proxied: gutenberg.org sends no CORS
// headers). `chinese=0` searches every language; otherwise only Chinese books,
// and an empty query lists them all, most popular first.
libraryRoutes.get('/gutenberg/search', async (c) => {
  const query = c.req.query('q') ?? ''
  const chineseOnly = c.req.query('chinese') !== '0'
  const start = Number(c.req.query('start') ?? 1)
  if (!Number.isInteger(start) || start < 1) return c.json({ error: 'Invalid start' }, 400)
  try {
    return c.json(await searchGutenberg(query, { chineseOnly, start }))
  } catch (err) {
    if (err instanceof WebpageImportError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

libraryRoutes.post('/gutenberg', async (c) => {
  const body = await c.req
    .json<{ url?: unknown; knowledgeScopeId?: unknown }>()
    .catch(() => null)
  if (!body || (typeof body.url !== 'string' && typeof body.url !== 'number') || !String(body.url).trim()) {
    return c.json({ error: 'No Project Gutenberg URL or ebook number provided' }, 400)
  }
  const knowledgeScopeId =
    body.knowledgeScopeId === null || body.knowledgeScopeId === undefined ? null : Number(body.knowledgeScopeId)
  if (knowledgeScopeId !== null) {
    if (!Number.isInteger(knowledgeScopeId)) return c.json({ error: 'Invalid knowledgeScopeId' }, 400)
    const scope = await c.env.DB.prepare('SELECT id FROM knowledge_scope WHERE id = ?')
      .bind(knowledgeScopeId)
      .first()
    if (!scope) return c.json({ error: 'Knowledge scope not found' }, 404)
  }

  let ebookId: number
  let raw: string
  try {
    ebookId = parseGutenbergId(String(body.url))
    raw = (await fetchGutenbergText(ebookId)).text
  } catch (err) {
    if (err instanceof WebpageImportError) return c.json({ error: err.message }, err.status)
    throw err
  }

  const book = parseGutenbergText(raw)
  const title = book.title ?? `Project Gutenberg #${ebookId}`
  const chapters = splitChapters(book.body, title)
  if (chapters.length === 0) {
    return c.json({ error: 'The book has no text' }, 422)
  }
  if (chapters.length > MAX_GUTENBERG_CHAPTERS) {
    return c.json({ error: `Too many chapters detected (${chapters.length})` }, 422)
  }

  const result = await importBook(c.env, {
    title,
    chapters,
    sourceUrl: `https://www.gutenberg.org/ebooks/${ebookId}`,
    knowledgeScopeId,
  })
  const summary = { ebookId, title, author: book.author, chapterCount: chapters.length }
  if (result.alreadyExists) {
    return c.json({ message: 'Book already imported', ...summary, ...result })
  }
  return c.json({ message: 'Book imported and processing started', ...summary, ...result }, 201)
})

export default libraryRoutes
