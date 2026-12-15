/**
 * Change review (spec §6.3): sweep a scope for graph changes, open one review
 * per touched page, let a cheap model decide none / revise / rewrite, and say
 * whether policy lets the decision apply on its own.
 */
import { extractJsonObject } from '../llm-utils'
import type { LlmClient } from '../extraction/llm'
import { diffFactMaps, factMapFp, isEmptyDiff, newlyEligible, pageDelta, scopeFactMap } from './changes'
import { loadScopeGraph, resolvePageEntity, type ScopeGraph } from './graph'
import { plainText } from './parse'
import {
  createReview,
  getConfig,
  getRevision,
  getScopeState,
  listPages,
  setScopeBaseline,
  setScopePending,
  type ReviewDecision,
  type WikiRevision,
} from './store'
import type { PageDelta, ReviewPolicy } from '../../../shared/wiki/types'
export type { ReviewPolicy }

export const REVIEW_MODEL = '@cf/google/gemma-4-26b-a4b-it'

export interface SweepResult {
  status: 'initialized' | 'unchanged' | 'settling' | 'reviewed'
  /** Page reviews to assess (scope-level suggestions are created already assessed). */
  reviewIds: number[]
  changes?: { added: number; removed: number; changed: number }
}

/**
 * Compare the scope's graph with its last reviewed snapshot. A change must be
 * seen by two consecutive sweeps before it is reviewed (an ingest in progress
 * keeps moving the graph); `force` (the manual button) skips that wait.
 */
export async function sweepScope(
  db: D1Database,
  scopeId: number,
  opts: { force?: boolean; trigger?: 'graph-change' | 'manual'; graph?: ScopeGraph } = {},
): Promise<SweepResult> {
  const graph = opts.graph ?? (await loadScopeGraph(db, scopeId))
  const config = await getConfig(db, scopeId)
  const map = scopeFactMap(graph, { excludedTypes: config.excludedTypes })
  const fp = factMapFp(map)
  const state = await getScopeState(db, scopeId)
  if (!state) {
    await setScopeBaseline(db, scopeId, map, fp)
    return { status: 'initialized', reviewIds: [] }
  }
  if (fp === state.factsFp) {
    if (state.pendingFp) await setScopePending(db, scopeId, null)
    return { status: 'unchanged', reviewIds: [] }
  }
  if (!opts.force && state.pendingFp !== fp) {
    await setScopePending(db, scopeId, fp)
    return { status: 'settling', reviewIds: [] }
  }

  const diff = diffFactMaps(state.facts, map)
  const trigger = opts.trigger ?? 'graph-change'
  const reviewIds: number[] = []
  const pageEntityIds = new Set<number>()
  if (!isEmptyDiff(diff)) {
    for (const page of await listPages(db, scopeId)) {
      const entity = resolvePageEntity(graph, { entityId: page.entityId, label: page.entityLabel, type: page.entityType, aliases: page.entityAliases })
      if (entity) pageEntityIds.add(entity.id)
      if (!page.currentRevisionId) continue
      const revision = await getRevision(db, page.currentRevisionId)
      if (!revision) continue
      const delta = pageDelta(
        { pageId: page.id, entityId: page.entityId, label: page.entityLabel, type: page.entityType, aliases: page.entityAliases, sections: revision.sections },
        withoutKnown(diff, revision),
        state.facts,
        map,
        graph,
        { excludedTypes: config.excludedTypes },
      )
      if (delta) reviewIds.push(await createReview(db, { scopeId, pageId: page.id, trigger, delta }))
    }
    const fresh = newlyEligible(graph, diff, pageEntityIds, { excludedTypes: config.excludedTypes, before: state.facts })
    if (fresh.length) {
      await createReview(db, {
        scopeId,
        pageId: null,
        trigger,
        decision: 'suggest',
        status: 'assessed',
        delta: { added: [], removed: [], changed: [], lines: fresh.map((e) => `+ ${e.label} (${e.type}) is now prominent enough for a page`), chunkIds: [], newEntities: fresh },
      })
    }
  }
  await setScopeBaseline(db, scopeId, map, fp)
  return { status: 'reviewed', reviewIds, changes: { added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length } }
}

/** Drop added facts the revision was already written from (it may be newer than the snapshot). */
function withoutKnown(diff: ReturnType<typeof diffFactMaps>, revision: WikiRevision) {
  const known = new Set([...(revision.context?.subjectFactKeys ?? []), ...(revision.context?.passages.flatMap((p) => p.factKeys) ?? [])])
  return { ...diff, added: diff.added.filter((k) => !known.has(k)) }
}

// ── assessment ──────────────────────────────────────────────────────────────

const SYSTEM = `You maintain a wiki article that is generated from source texts and a knowledge graph. The graph changed. Decide what the article needs:
- "none": the changes are trivial, already covered by the article, or extraction noise.
- "revise": some facts should be added, corrected or removed; most of the article stays. List the affected section numbers (a new section counts as the closest existing one).
- "rewrite": the changes alter what the subject is or add a major part of its story (e.g. many new facts from new documents), so the article should be regenerated.
Lines starting with "+" are new, "~" changed, "−" removed. A removed relation was deleted from the graph (often as a correction).
Answer with JSON only: {"decision":"none|revise|rewrite","sections":[0,2],"rationale":"one or two sentences"}`

export interface Assessment {
  decision: Exclude<ReviewDecision, 'suggest'>
  sections: number[]
  rationale: string
}

export function assessmentPrompt(revision: WikiRevision, delta: PageDelta, subject: string): string {
  const outline = revision.sections
    .map((s) => `[${s.ordinal}] ${s.heading ?? '(lead)'}\n${s.sentences.map((t) => plainText(t.md)).join(' ').slice(0, 900)}`)
    .join('\n\n')
  return `ARTICLE about ${subject} (section numbers in brackets):\n${outline}\n\nGRAPH CHANGES (${delta.lines.length}):\n${delta.lines.slice(0, 40).join('\n')}${delta.lines.length > 40 ? `\n… and ${delta.lines.length - 40} more` : ''}`
}

export function parseAssessment(content: string | null, sectionCount: number): Assessment | null {
  if (!content) return null
  try {
    const raw = JSON.parse(extractJsonObject(content)) as { decision?: unknown; sections?: unknown; rationale?: unknown }
    const d = String(raw.decision ?? '').toLowerCase()
    const decision = d === 'none' || d === 'revise' || d === 'rewrite' ? d : null
    if (!decision) return null
    const sections = Array.isArray(raw.sections)
      ? [...new Set(raw.sections.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < sectionCount))]
      : []
    return { decision, sections, rationale: String(raw.rationale ?? '').slice(0, 600) }
  } catch {
    return null
  }
}

export async function assessReview(client: LlmClient, revision: WikiRevision, delta: PageDelta, subject: string, opts: { model?: string } = {}): Promise<Assessment> {
  const res = await client.chat({
    model: opts.model ?? REVIEW_MODEL,
    json: true,
    maxCompletionTokens: 300,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: assessmentPrompt(revision, delta, subject) },
    ],
  })
  const a = parseAssessment(res.content, revision.sections.length)
  if (!a) throw new Error(`review assessment unparseable: ${(res.content ?? '').slice(0, 200)}`)
  return a
}

/** Whether policy lets a decision apply without the user. */
export function autoApplies(policy: ReviewPolicy, decision: Assessment['decision']): boolean {
  if (decision === 'none') return true
  if (policy === 'manual') return false
  if (policy === 'revise-only') return decision === 'revise'
  return true
}
