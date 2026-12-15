/**
 * Scope promotion for one trigger document with its enrichment-run records:
 * one `entity_resolution` run for the trigger, and one
 * `entity_resolution_retroactive` run for every other document whose entities
 * were linked in the process (their relationships are promoted too). Shared by
 * ingest, late scope assignment, the manual re-run route, and the re-run after
 * an entity change.
 */
import {
  promoteDocumentToScope,
  promoteDocumentRelationshipsToScope,
  SCOPE_PROMOTION_LINKER,
  type PromoteEntitiesResult,
} from './scope-promotion'
import { startEnrichmentRun, completeEnrichmentRun, failEnrichmentRun, type OntologyRef } from './enrichment-run'

export async function loadOntologyForRun(db: D1Database): Promise<OntologyRef[]> {
  const [nodeRows, edgeRows] = await Promise.all([
    db.prepare('SELECT name, version FROM node_type WHERE is_current = 1').all<{ name: string; version: number }>(),
    db.prepare('SELECT name, version FROM edge_type WHERE is_current = 1').all<{ name: string; version: number }>(),
  ])
  return [
    ...nodeRows.results.map((r) => ({ kind: 'node' as const, name: r.name, version: r.version })),
    ...edgeRows.results.map((r) => ({ kind: 'edge' as const, name: r.name, version: r.version })),
  ]
}

export interface ScopePromotionRunResult {
  entities: PromoteEntitiesResult
  /** Scope relationships promoted for the trigger and the affected documents. */
  relationshipsPromoted: number
}

export interface ScopePromotionRunOptions {
  /** Recorded in the runs' params (e.g. `trigger: 'manual_rerun'`). */
  params?: Record<string, unknown>
  /** Defaults to the current ontology. */
  ontology?: OntologyRef[]
}

/**
 * Promote one document's entities and relationships to its knowledge scope.
 * On failure the trigger's run is marked failed and the error rethrown.
 */
export async function runScopePromotion(
  env: Env,
  triggerDocumentId: number,
  knowledgeScopeId: number,
  opts: ScopePromotionRunOptions = {},
): Promise<ScopePromotionRunResult> {
  const ontology = opts.ontology ?? (await loadOntologyForRun(env.DB))
  const params = { knowledge_scope_id: knowledgeScopeId, ...opts.params }
  const runId = await startEnrichmentRun(env.DB, {
    documentId: triggerDocumentId,
    kind: 'entity_resolution',
    model: SCOPE_PROMOTION_LINKER,
    params,
    ontology,
  })
  try {
    const entities = await promoteDocumentToScope(triggerDocumentId, knowledgeScopeId, env)
    if (entities.skipped) {
      await completeEnrichmentRun(env.DB, runId, { skipped: entities.skipped })
      return { entities, relationshipsPromoted: 0 }
    }
    const rel = await promoteDocumentRelationshipsToScope(triggerDocumentId, knowledgeScopeId, env)
    let relationshipsPromoted = rel.relationshipsPromoted
    for (const m of entities.affectedDocumentIds) {
      const retro = await promoteDocumentRelationshipsToScope(m, knowledgeScopeId, env)
      relationshipsPromoted += retro.relationshipsPromoted
      const retroId = await startEnrichmentRun(env.DB, {
        documentId: m,
        kind: 'entity_resolution_retroactive',
        model: SCOPE_PROMOTION_LINKER,
        params: { ...params, triggered_by_document_id: triggerDocumentId },
        ontology,
      })
      await completeEnrichmentRun(env.DB, retroId, { scope_relationships_promoted: retro.relationshipsPromoted })
    }
    await completeEnrichmentRun(env.DB, runId, {
      scope_entities_created: entities.scopeEntitiesCreated,
      scope_entities_linked: entities.scopeEntitiesLinked,
      scope_relationships_promoted: rel.relationshipsPromoted,
      affected_document_ids: entities.affectedDocumentIds,
    })
    return { entities, relationshipsPromoted }
  } catch (err) {
    await failEnrichmentRun(env.DB, runId, err instanceof Error ? err.message : String(err))
    throw err
  }
}

/**
 * Re-run scope promotion for a document whose document-scope entities were
 * just rebuilt (coreference re-run): the rebuild deletes them, so their links
 * to scope entities are gone and the fresh entities start unpromoted. No-op
 * when the document has no knowledge scope.
 */
export async function repromoteDocument(env: Env, documentId: number, trigger: string): Promise<ScopePromotionRunResult | null> {
  const row = await env.DB.prepare('SELECT knowledge_scope_id FROM document WHERE id = ?')
    .bind(documentId)
    .first<{ knowledge_scope_id: number | null }>()
  if (row?.knowledge_scope_id == null) return null
  return runScopePromotion(env, documentId, row.knowledge_scope_id, { params: { trigger } })
}
