// Dictionary search API shapes (server/lib/dictionary/*).

import type { QueryPart } from '../../shared/dictionary/query'

export interface DictEntry {
  id: number
  traditional: string
  simplified: string
  pinyin: string
  definitions: string[]
  freq?: number
  match?: 'exact' | 'prefix' | 'contains' | 'definition' | 'meaning'
  /** Cosine similarity, for 'meaning' matches. */
  score?: number
}

export interface SearchGroup {
  kind: 'hanzi' | 'pinyin' | 'english' | 'meaning'
  results: DictEntry[]
  hasMore: boolean
}

export interface BasicSearchResponse {
  results: DictEntry[]
  groups: SearchGroup[]
  parts: QueryPart[]
  errors: string[]
}

export interface SequenceSegment {
  kind: 'word' | 'unmatched' | 'separator'
  text: string
  from: number
  to: number
  entries: DictEntry[]
}

export interface Sequence {
  segments: SequenceSegment[]
  score: number
}

export interface SequenceResponse {
  query: string
  parts: QueryPart[]
  errors: string[]
  segmentations: Sequence[]
}

export interface StructureChar {
  character: string
  codepoint: string
  strokes: number | null
  radical: number | null
  freq: number
  pinyin: string[]
  gloss: string | null
  variant: string | null
}

export interface StructureResponse {
  chars: StructureChar[]
  total: number
  expanded: Record<string, string[]>
  notes: string[]
  error?: string
}

export interface CharDetailResponse {
  character: string
  codepoint: string
  strokes: number | null
  radical: number | null
  radicalStrokes: number | null
  freq: number
  components: string[]
  entries: Array<{ id: number; idsString: string | null; tags: string | null }>
}

export interface DictionaryStats {
  entries: number
  wordFrequencies: number
  characters: number
  decompositions: number
  /** Entries with a meaning-search vector (DICT_VECTORS). */
  vectors: number
  /** When the newest vector was embedded (UTC, SQLite datetime), or null. */
  vectorsUpdatedAt: string | null
}

export interface ScoredEntry extends DictEntry {
  /** Cosine similarity to the query / entry. */
  score: number
}

export interface SimilarResponse {
  /** False when the entry has no vector yet (index not built). */
  indexed: boolean
  results: ScoredEntry[]
}

export type MeaningKind = 'any' | 'char' | 'word' | 'idiom'

export interface MeaningResult extends DictEntry {
  /** query: the word itself; ai: suggested by the AI and found in CC-CEDICT; definition: defined with the query; related: vector neighbour. */
  source: 'query' | 'ai' | 'definition' | 'related'
  score?: number
}

export interface MeaningResponse {
  query: string
  mode: 'describe' | 'similar'
  results: MeaningResult[]
  degraded: boolean
  indexed: boolean
  /** Proper nouns the AI suggested that the names filter hid. */
  hiddenNames?: number
  error?: string
}

// ── Define (the reader's selection popup; server/lib/dictionary/define.ts) ──

export type DefineReason = 'miss' | 'gaps' | 'pieces' | 'readings' | 'senses' | 'weak' | 'boundary' | 'names'

export interface DefinePart {
  text: string
  /** [] for text no entry covers. */
  entries: DictEntry[]
}

export interface DefineStep {
  step: 'headword' | 'context' | 'segment' | 'ai'
  outcome: 'hit' | 'miss' | 'error'
  detail?: string
}

export interface DefineResponse {
  term: string
  entries: DictEntry[]
  parts: DefinePart[] | null
  context: DefinePart[] | null
  reasons: DefineReason[]
  needsAi: boolean
  ai?: {
    word: string
    entryId: number | null
    /** 0-based indexes into the entry's definitions. */
    senses: number[]
    gloss: string | null
    /** The selection cuts across words here; `word` lists them. */
    split?: boolean
    model: string
  }
  aiEntry?: DictEntry
  aiError?: string
  steps: DefineStep[]
  error?: string
}
