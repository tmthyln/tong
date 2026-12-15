/**
 * Data shapes of the knowledge wiki shared by the Worker (server/lib/wiki/*)
 * and the client (src/views/Wiki*.vue). Pure types + constants: no D1, no DOM.
 */

export const STRATEGIES = ['mentions', 'semantic', 'kg-1hop', 'kg-2hop', 'kg-cover'] as const
export type ContextStrategy = (typeof STRATEGIES)[number]

export interface ContextEntity {
  id: number
  label: string
  type: string
  preferredTranslation: string | null
  aliases: string[]
  mentions: number
}

export interface ContextFact {
  key: string
  from: number
  to: number
  edgeType: string
  /** Distinct evidence quotes (up to 3). */
  explanations: string[]
  evidenceCount: number
  /** Passage ids (E-numbers) that evidence this fact. */
  passageIds: string[]
  /** 1 = touches the subject, 2 = between neighbours. */
  hop: 1 | 2
}

export interface Span {
  start: number
  end: number
}

export interface ContextPassage {
  id: string
  chunkId: number
  documentId: number
  documentTitle: string
  chunkOrder: number
  text: string
  highlights: Array<Span & { entityId: number }>
  quotes: Array<Span & { factKey: string }>
  /** Keys of graph facts (relations) with evidence in this chunk among context entities. */
  factKeys: string[]
  /** Why it was picked (debugging / inspector): 'fact', 'mention', 'semantic', 'feedback'. */
  reason: string
}

export interface EditorNote {
  id: string
  feedbackId: number
  kind: string
  text: string
  quote: string | null
}

export interface WikiContext {
  strategy: ContextStrategy
  subjectId: number
  entities: ContextEntity[]
  /** Facts shown to the model (empty for graph-free strategies). */
  facts: ContextFact[]
  passages: ContextPassage[]
  notes: EditorNote[]
  /** Keys of every relation of the subject in the graph at assembly time (shown or not), for "new facts". */
  subjectFactKeys?: string[]
  stats: {
    chars: number
    budgetChars: number
    subjectMentions: number
    subjectDocuments: number
    coveredDocuments: number
    oneHopFacts: number
    coveredOneHopFacts: number
  }
}

export interface InfoboxValue {
  /** Linked entity id, or null for a plain value. */
  entityId: number | null
  text: string
  /** Evidence chunk ids (first few) and quotes backing this value. */
  chunkIds: number[]
  quotes: string[]
}

export interface InfoboxRow {
  label: string
  values: InfoboxValue[]
}

export interface FactRef {
  key: string
  fp: string
}

export type Verdict = 'supported' | 'partial' | 'unsupported' | 'uncited'

export interface ParsedSentence {
  /** Paragraph (or list item) index within the section. */
  p: number
  list?: boolean
  md: string
  /** Citation ids in order, deduplicated: 'E3', 'U1'. */
  citations: string[]
  /** Resolved wikilink entity ids. */
  links: number[]
}

export interface WikiConfig {
  knowledgeScopeId: number
  language: WikiLanguage
  strategy: ContextStrategy
  model: string | null
  steering: string | null
  excludedTypes: string[]
}

export type PageStatus = 'pending' | 'generating' | 'ready' | 'failed'

export type GenerationMode = 'full' | 'feedback' | 'stale-sections'

export interface WikiPage {
  id: number
  knowledgeScopeId: number
  entityId: number | null
  entityLabel: string
  entityType: string
  entityAliases: string[]
  title: string
  steering: string | null
  status: PageStatus
  error: string | null
  currentRevisionId: number | null
  dateCreated: string
  dateModified: string | null
}

export interface StoredSentence extends ParsedSentence {
  verdict?: Verdict
  relevant?: string[]
}

export interface StoredSection {
  ordinal: number
  heading: string | null
  md: string
  sentences: StoredSentence[]
  facts: FactRef[]
}

export interface WikiRevision {
  id: number
  pageId: number
  revisionNumber: number
  mode: GenerationMode
  contentMd: string
  infobox: InfoboxRow[]
  context: WikiContext
  strategy: string
  model: string
  steering: Record<string, string | null>
  feedbackIds: number[]
  notes: string | null
  usage: Record<string, unknown>
  createdBy: string | null
  dateCreated: string
  sections: StoredSection[]
}

export interface WikiFeedback {
  id: number
  pageId: number
  revisionId: number | null
  sectionOrdinal: number | null
  quote: string | null
  kind: string
  comment: string
  status: 'open' | 'applied' | 'dismissed'
  appliedRevisionId: number | null
  createdBy: string | null
  dateCreated: string
}

export interface RevisionSummary {
  id: number
  revisionNumber: number
  mode: GenerationMode
  model: string
  strategy: string
  feedbackIds: number[]
  steering: Record<string, string | null>
  createdBy: string | null
  dateCreated: string
}

export type WikiLanguage = 'en' | 'zh'

export interface PageCandidate {
  entityId: number
  label: string
  type: string
  preferredTranslation: string | null
  mentions: number
  documents: number
  degree: number
  salience: number
  eligible: boolean
}

/** A section of a page's current revision whose graph facts changed since it was written. */
export interface StaleSection {
  ordinal: number
  heading: string | null
  /** Fact keys that no longer exist (relation deleted, entity merged/renamed, chunk gone). */
  removed: string[]
  /** Fact keys whose fingerprint changed (new evidence, preferred translation, chunk text). */
  changed: string[]
}

export interface PageStaleness {
  sections: StaleSection[]
  /** Relations of the subject that the revision's context did not contain. */
  newFacts: string[]
}
