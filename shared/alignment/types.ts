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
  /** Asked only when the judge called the pair a mistranslation: probability that the aligner paired the wrong words. At
   * MISPAIRED_MIN_P the link is kicked back (`isMispaired`): not a translation error, and not shown as a counterpart. */
  pMispaired?: number
  /** Of a kicked-back pair, whose words are then unlinked: probability that each side's meaning is missing from the other. */
  gapSrc?: number
  gapTgt?: number
  /** Second pass (counterparts.ts): the counterpart found for this gap's words, per side (a kicked-back pair has two). */
  found?: { src?: Found; tgt?: Found }
}

/** The second pass's answer about one gap: which words of the other text are its counterpart. */
export interface Found {
  /** The gap's words asked about (without grammar words at its ends). */
  gap: number[]
  /** The likeliest counterpart, a link only from FOUND_MIN_P (`recoveredPairs`); empty when there was nothing to choose from. */
  words: number[]
  p: number
  /** The counterpart is a linked neighbour's: the gap is part of that expression. Otherwise the words were loose too. */
  joined?: boolean
  /** The judge's answer about a loose pair, as on a judged group. */
  type?: GroupType
  pShift?: number
  pMispaired?: number
}

/** `number`, `entity`, `untranslated` are claims of the deterministic checks; the rest are raised by the judge. */
export type IssueKind = 'number' | 'entity' | 'untranslated' | 'mistranslation' | 'omission' | 'addition'

/** The judge's answer to one claim. */
export interface IssueVerdict {
  real: boolean
  /** Probability that the claim is a real error. */
  p: number
  by: 'clef' | 'glide'
  /** Not an error because the aligner paired the wrong words. */
  mispaired?: boolean
}

export interface AlignmentIssue {
  kind: IssueKind
  src: number[]
  tgt: number[]
  /** Short human-readable description, also given to the agent. */
  message: string
  /** Absent until judged. Only issues with a `real` verdict are shown or acted on (`validatedIssues`). */
  verdict?: IssueVerdict
}

export interface AlignmentClassification {
  version: 1
  groups: AlignmentGroup[]
  issues: AlignmentIssue[]
  /** Set once a judge has run on this alignment (`model` = the latest run's). */
  judged?: {
    model: string; at: string; groups: number
    /** What judging this chunk has cost on `day` (UTC date), for the per-document daily cap. */
    spent?: { day: string; usd: number }
  }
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
