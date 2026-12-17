/**
 * Alignment classification, shared by the browser (instant display) and the Worker (stored, authoritative, agent
 * follow-up, clef judge). Group types and their definitions follow the research repo's labeling schema
 * (../cross-lingual-alignment docs/labeling_schema.md).
 */

export type Span = readonly [number, number]
export type Link = readonly [number, number, number]

export type GroupType = 'equivalent' | 'partial' | 'paraphrase' | 'shifted' | 'function' | 'omission' | 'addition'
export const GROUP_TYPES: readonly GroupType[] = ['equivalent', 'partial', 'paraphrase', 'shifted', 'function', 'omission', 'addition']

/** A unit of classification: an aligned group (both sides non-empty) or an unaligned span (one side empty). */
export interface AlignmentGroup {
  src: number[] // word indices, ascending
  tgt: number[]
  type: GroupType
  /** Who decided the type: the structural rules, or a mistranslation judge (`JudgeName` in clef.ts; it overrides rules
   * on aligned content groups). */
  by: 'rule' | 'clef' | 'glide'
  /** Judged only: calibrated probability of the chosen type, and of `shifted` (mistranslation). */
  p?: number
  pShift?: number
}

export type IssueKind = 'number' | 'entity' | 'untranslated' | 'mistranslation'

export interface AlignmentIssue {
  kind: IssueKind
  src: number[]
  tgt: number[]
  /** Short human-readable description, also used in the agent's follow-up goal. */
  message: string
}

export interface AlignmentClassification {
  version: 1
  groups: AlignmentGroup[]
  issues: AlignmentIssue[]
  /** Set once a judge has run on this alignment (`model` = the latest run's). */
  judged?: { model: string; at: string; groups: number }
}

/** What classification needs: both texts and the aligner output (`src/aligner/protocol.ts` TextAlignment). */
export interface ClassifyInput {
  srcText: string
  tgtText: string
  srcLang: string
  tgtLang: string
  srcWords: readonly Span[]
  tgtWords: readonly Span[]
  links: readonly Link[]
  /** Known entities of the chunk: source surface form and the user's preferred translation. */
  entities?: ReadonlyArray<{ text: string; preferred: string }>
}

/**
 * Identity of an issue for "already handed to the agent" bookkeeping: kind + message (which quotes the words involved),
 * so the same problem keeps its key when the chunk is re-aligned and word indices shift.
 */
export const issueKey = (i: AlignmentIssue) => `${i.kind}:${i.message}`
