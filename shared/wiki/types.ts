/**
 * Data shapes of the knowledge wiki shared by the Worker (server/lib/wiki/*)
 * and the client (src/views/Wiki*.vue). Pure types + constants: no D1, no DOM.
 */

export const STRATEGIES = ['mentions', 'semantic', 'kg-1hop', 'kg-2hop', 'kg-cover', 'kg-crawl', 'agentic'] as const
export type ContextStrategy = (typeof STRATEGIES)[number]

export interface ContextEntity {
  id: number
  label: string
  type: string
  preferredTranslation: string | null
  aliases: string[]
  mentions: number
  /** Has its own wiki page: the writer keeps it to a sentence or two plus a link. */
  hasPage?: boolean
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
  /** The talk thread it comes from. */
  threadId: number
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
  /** kg-crawl: visited nodes with their crawl priority and depth (inspector / debugging). */
  crawl?: Array<{ id: number; priority: number; depth: number; similarity: number; expanded: boolean }>
  /** agentic: the writer's research requests and what each returned. */
  research?: Array<{ round: number; tool: string; args: Record<string, string>; reason?: string; passageIds: string[]; note?: string }>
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
  reviewPolicy: ReviewPolicy
}

export type PageStatus = 'pending' | 'generating' | 'ready' | 'failed'

/**
 * full: fresh; feedback: regenerate around open talk threads (editor notes); stale-sections: rewrite flagged
 * sections; update: integrate graph changes (review); talk: splice accepted talk proposals in verbatim.
 */
export type GenerationMode = 'full' | 'feedback' | 'stale-sections' | 'update' | 'talk'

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
  /** Talk threads this revision addressed (as notes) or incorporated (proposals). */
  threadIds: number[]
  notes: string | null
  usage: Record<string, unknown>
  createdBy: string | null
  dateCreated: string
  /** The change review that produced this revision, if any. */
  reviewId: number | null
  sections: StoredSection[]
}

export interface RevisionSummary {
  id: number
  revisionNumber: number
  mode: GenerationMode
  reviewId: number | null
  model: string
  strategy: string
  threadIds: number[]
  steering: Record<string, string | null>
  createdBy: string | null
  dateCreated: string
}

// ── talk pages (spec §7) ────────────────────────────────────────────────────

export type TalkKind = 'critique' | 'question' | 'proposal' | 'discussion'
export type TalkStatus = 'open' | 'accepted' | 'incorporated' | 'declined' | 'resolved' | 'outdated'
export type TalkStance = 'agree' | 'disagree' | 'unsure'
export const AGENT_AUTHORS = ['agent:verifier', 'agent:critic', 'agent:editor'] as const

export interface TalkProposalSection {
  /** The section it replaces, or null for a new section (appended). */
  ordinal: number | null
  heading: string | null
  /** Fingerprint of the replaced section's Markdown when drafted: a mismatch means it changed since (outdated). */
  baseFp: string | null
  md: string
  sentences: StoredSentence[]
}

export interface TalkProposal {
  baseRevisionId: number
  sections: TalkProposalSection[]
  /** Passages the draft cites that the base revision's context did not have (merged in on incorporation). */
  passages: ContextPassage[]
  /** Share of cited sentences judged supported (NaN-free: null when nothing was judged). */
  support: number | null
  invalidCitations: string[]
}

export interface TalkPost {
  id: number
  threadId: number
  author: string | null
  kind: 'comment' | 'proposal' | 'status'
  body: string
  stance: TalkStance | null
  proposal: TalkProposal | null
  dateCreated: string
}

export interface TalkThread {
  id: number
  pageId: number
  revisionId: number | null
  sectionOrdinal: number | null
  sectionHeading: string | null
  quote: string | null
  kind: TalkKind
  topic: string
  status: TalkStatus
  author: string | null
  fingerprint: string | null
  acceptedPostId: number | null
  incorporatedRevisionId: number | null
  dateCreated: string
  dateUpdated: string
  posts: TalkPost[]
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

/** What happens to a review's decision: auto applies all; revise-only queues rewrites; manual queues everything. */
export type ReviewPolicy = 'auto' | 'revise-only' | 'manual'
export type ReviewDecision = 'none' | 'revise' | 'rewrite' | 'suggest'
export type ReviewStatus = 'pending' | 'assessed' | 'queued' | 'applying' | 'applied' | 'dismissed' | 'failed'

/** The slice of a scope-wide graph change that concerns one page. */
export interface PageDelta {
  added: string[]
  removed: string[]
  changed: string[]
  /** Human-readable change lines (shown to the reviewer model and the user). */
  lines: string[]
  /** Evidence chunks for added/changed facts and new appearances, most relevant first. */
  chunkIds: number[]
  /** Scope-level item: newly eligible entities without a page. */
  newEntities?: Array<{ entityId: number; label: string; type: string }>
}

export interface WikiReview {
  id: number
  knowledgeScopeId: number
  pageId: number | null
  trigger: 'graph-change' | 'manual'
  delta: PageDelta
  decision: ReviewDecision | null
  sections: number[]
  rationale: string | null
  status: ReviewStatus
  revisionId: number | null
  model: string | null
  error: string | null
  dateCreated: string
  dateResolved: string | null
}
