/**
 * Which wiki entities deserve their own page. Salience mixes mention count,
 * document spread and graph degree (log-damped so a protagonist with 300
 * mentions does not drown everything else); a threshold filters one-off names
 * and extraction noise. Any entity can still get a page on demand.
 */
import { neighboursOf, type ScopeGraph, type WikiEntity } from './graph'

export const DEFAULT_EXCLUDED_TYPES = ['STATE', 'TIME.ABSOLUTE', 'TIME.INTERVAL']

export interface SelectionOptions {
  excludedTypes?: string[]
  minMentions?: number
  limit?: number
}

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

export function salience(mentions: number, documents: number, degree: number): number {
  return Math.log1p(mentions) + 0.6 * documents + 0.5 * Math.log1p(degree)
}

function candidate(graph: ScopeGraph, e: WikiEntity, excluded: Set<string>, minMentions: number): PageCandidate {
  const degree = neighboursOf(graph, e.id).size
  const mentions = e.mentions.length
  const documents = e.documentIds.length
  const eligible = !excluded.has(e.type) && mentions >= minMentions && (documents >= 2 || mentions >= 8 || degree >= 2)
  return {
    entityId: e.id,
    label: e.label,
    type: e.type,
    preferredTranslation: e.preferredTranslation,
    mentions,
    documents,
    degree,
    salience: salience(mentions, documents, degree),
    eligible,
  }
}

/** Every entity scored, most salient first (eligible ones before the rest). */
export function rankEntities(graph: ScopeGraph, opts: SelectionOptions = {}): PageCandidate[] {
  const excluded = new Set(opts.excludedTypes ?? DEFAULT_EXCLUDED_TYPES)
  const minMentions = opts.minMentions ?? 3
  return [...graph.entities.values()]
    .map((e) => candidate(graph, e, excluded, minMentions))
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.salience - a.salience || a.label.localeCompare(b.label))
}

/** The suggested pages: eligible entities, most salient first, capped at `limit` (default 40). */
export function selectPages(graph: ScopeGraph, opts: SelectionOptions = {}): PageCandidate[] {
  return rankEntities(graph, opts)
    .filter((c) => c.eligible)
    .slice(0, opts.limit ?? 40)
}
