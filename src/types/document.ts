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
  draftNumber: number
  translator: string
  dateLastModified: string | null
  preview: string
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
}
