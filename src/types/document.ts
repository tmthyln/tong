export interface Entity {
  id: number
  entityType: string
  extractedText: string | null
  startIndex: number | null
  endIndex: number | null
  label: string | null
  scope: string
  parentId: number | null
  knowledgeScopeId?: number | null
  preferredTranslation: string | null
}

export interface KnowledgeScope {
  id: number
  name: string
  parentId: number | null
}

export interface Chunk {
  id: number
  order: number
  startIndex: number
  endIndex: number
  content: string
  charCount: number
  uniqueCharCount: number
  entities: Entity[]
  translation: string | null
  translationDraftNumber: number | null
  translationTranslator: string | null
  translationDateLastModified: string | null
  availableTranslationDrafts: number[]
  /** Who wrote each draft and when (same order as availableTranslationDrafts; absent from older servers). */
  translationDrafts?: DraftMeta[]
}

/** One translation draft in a chunk's history (GET /api/library/chunk/:id/drafts). */
export interface DraftMeta {
  /** Row id (absent from older servers): what `parentId` refers to. */
  id?: number
  draftNumber: number
  translator: string
  dateLastModified: string | null
  preview: string
  /** The stream it was written in (null = main). */
  streamId?: number | null
  /** The draft it was written from, and for a merge the other stream's draft (ids). */
  parentId?: number | null
  mergeParentId?: number | null
}

/**
 * A document-wide translation stream besides main: a human-only practice stream (AI drafts and suggestions hidden) or an
 * AI stream. It starts empty or follows the stream it was forked from until a passage is written in it.
 */
export interface TranslationStream {
  id: number
  documentId: number
  name: string
  kind: 'human' | 'ai'
  owner: string | null
  forkedFrom: number | null
  startsEmpty: boolean
  dateCreated: string
}

export interface Relationship {
  id: number
  fromEntityId: number
  toEntityId: number
  edgeType: string
  edgeReverseName: string | null
  explanation: string | null
  fromLabel: string | null
  toLabel: string | null
}

export interface ChunkRelationship {
  id: number
  fromEntityId: number
  toEntityId: number
  edgeType: string
  edgeReverseName: string | null
  explanation: string | null
  fromText: string | null
  toText: string | null
}

export interface SimilarDoc {
  id: number
  title: string | null
  filename: string
  jaccardScore: number
  snippet: string
}

export interface Document {
  id: number
  title: string | null
  filename: string
  mimetype: string
  dateUploaded: string
  dateLastAccessed: string | null
  dateLastModified: string | null
  charCount: number
  uniqueCharCount: number
  parentId: number | null
  knowledgeScopeId: number | null
  extractedContent: string
  entities: Entity[]
  chunks: Chunk[]
  relationships: Relationship[]
  chunkRelationships: ChunkRelationship[]
  /** The stream shown (null or absent = main). */
  translationStream?: TranslationStream | null
}
