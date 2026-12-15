/**
 * Knowledge wiki API (docs/superpowers/specs/2026-12-14-knowledge-wiki-design.md).
 * Reads are public; generation, feedback and settings need a signed-in user.
 * Generation runs in GenerateWikiWorkflow — this module must not import
 * cloudflare:* (route tests load it in Node).
 */
import { Hono, type Context } from 'hono'
import { getUserId, userType } from '../lib/auth'
import { describePassages, STRATEGIES, type ContextStrategy } from '../lib/wiki/context'
import { loadScopeGraph, resolvePageEntity, type ScopeGraph } from '../lib/wiki/graph'
import { buildInfobox } from '../lib/wiki/infobox'
import { loadEdgeTypes } from '../lib/wiki/pipeline'
import { rankEntities } from '../lib/wiki/selection'
import { newFacts, staleSections } from '../lib/wiki/staleness'
import { sweepAndReview } from '../lib/wiki/sweep'
import {
  addFeedback,
  currentSectionFacts,
  deletePage,
  ensurePage,
  getConfig,
  getPage,
  getReview,
  listReviews,
  updateReview,
  getRevision,
  listFeedback,
  listPages,
  listRevisions,
  saveConfig,
  setFeedbackStatus,
  setPageStatus,
  updatePage,
  type GenerationMode,
  type WikiConfig,
} from '../lib/wiki/store'

type C = Context<{ Bindings: Env }>

const wikiRoutes = new Hono<{ Bindings: Env }>()

const canWrite = (c: C) => userType(getUserId(c)) !== 'public'
const intParam = (c: C, name: string) => {
  const n = parseInt(c.req.param(name) ?? '', 10)
  return Number.isNaN(n) ? null : n
}

async function startGeneration(
  c: C,
  scopeId: number,
  pageIds: number[],
  mode: GenerationMode,
  extra: { instructions?: string | null; sections?: Record<string, number[]> } = {},
) {
  if (pageIds.length === 0) return null
  for (const id of pageIds) await setPageStatus(c.env.DB, id, 'pending')
  const instance = await c.env.GENERATE_WIKI_WORKFLOW.create({
    params: { scopeId, pageIds, mode, instructions: extra.instructions ?? null, sections: extra.sections, userId: getUserId(c) },
  })
  return instance.id
}

/** Entity id → { pageId, label, type, preferredTranslation } for link rendering (blue vs red links). */
async function linkTargets(c: C, graph: ScopeGraph, entityIds: number[]) {
  const pages = await listPages(c.env.DB, graph.scopeId)
  const pageByEntity = new Map<number, number>()
  for (const p of pages) {
    const e = resolvePageEntity(graph, { entityId: p.entityId, label: p.entityLabel, type: p.entityType, aliases: p.entityAliases })
    if (e) pageByEntity.set(e.id, p.id)
  }
  const out: Record<number, { pageId: number | null; label: string; type: string; preferredTranslation: string | null }> = {}
  for (const raw of new Set(entityIds)) {
    const id = graph.ownerOf.get(raw) ?? raw
    const e = graph.entities.get(id)
    if (!e) continue
    out[raw] = { pageId: pageByEntity.get(id) ?? null, label: e.label, type: e.type, preferredTranslation: e.preferredTranslation }
  }
  return out
}

// GET /api/wiki/scopes — knowledge scopes with document and page counts.
wikiRoutes.get('/scopes', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT ks.id, ks.name,
            (SELECT COUNT(*) FROM document d WHERE d.knowledge_scope_id = ks.id) AS documents,
            (SELECT COUNT(*) FROM wiki_page p WHERE p.knowledge_scope_id = ks.id) AS pages
     FROM knowledge_scope ks ORDER BY ks.name`,
  ).all<{ id: number; name: string; documents: number; pages: number }>()
  return c.json({ scopes: rows.results })
})

// GET /api/wiki/scope/:id — config, pages, ranked page candidates.
wikiRoutes.get('/scope/:id', async (c) => {
  const scopeId = intParam(c, 'id')
  if (scopeId === null) return c.json({ error: 'Invalid scope id' }, 400)
  const scope = await c.env.DB.prepare('SELECT id, name FROM knowledge_scope WHERE id = ?').bind(scopeId).first<{ id: number; name: string }>()
  if (!scope) return c.json({ error: 'Scope not found' }, 404)
  // Lazy change sweep (debounced inside: a change is reviewed once two sweeps agree).
  let sweep: { status: string } | null = null
  if ((await c.env.DB.prepare('SELECT 1 FROM wiki_page WHERE knowledge_scope_id = ? LIMIT 1').bind(scopeId).first()) && canWrite(c)) {
    sweep = await sweepAndReview(c.env, scopeId, { userId: getUserId(c) }).catch((err) => {
      console.error('[wiki] lazy sweep failed', err)
      return null
    })
  }
  const [config, pages, graph, feedbackCounts, reviews] = await Promise.all([
    getConfig(c.env.DB, scopeId),
    listPages(c.env.DB, scopeId),
    loadScopeGraph(c.env.DB, scopeId),
    c.env.DB.prepare(
      `SELECT f.page_id, COUNT(*) AS n FROM wiki_feedback f JOIN wiki_page p ON p.id = f.page_id
       WHERE p.knowledge_scope_id = ? AND f.status = 'open' GROUP BY f.page_id`,
    )
      .bind(scopeId)
      .all<{ page_id: number; n: number }>(),
    listReviews(c.env.DB, { scopeId, limit: 100 }),
  ])
  const openFeedback = new Map(feedbackCounts.results.map((r) => [r.page_id, r.n]))
  const pageByEntity = new Map<number, number>()
  const entityByPage = new Map<number, { preferredTranslation: string | null }>()
  for (const p of pages) {
    const e = resolvePageEntity(graph, { entityId: p.entityId, label: p.entityLabel, type: p.entityType, aliases: p.entityAliases })
    if (!e) continue
    pageByEntity.set(e.id, p.id)
    entityByPage.set(p.id, e)
  }
  const stale = await staleSections(c.env.DB, graph, await currentSectionFacts(c.env.DB, scopeId))
  const candidates = rankEntities(graph, { excludedTypes: config.excludedTypes })
    .slice(0, 300)
    .map((cand) => ({ ...cand, pageId: pageByEntity.get(cand.entityId) ?? null }))
  return c.json({
    scope,
    config,
    pages: pages.map((p) => ({
      ...p,
      preferredTranslation: entityByPage.get(p.id)?.preferredTranslation ?? null,
      openFeedback: openFeedback.get(p.id) ?? 0,
      staleSections: stale.get(p.id)?.length ?? 0,
      // The entity left the graph (deleted / re-resolved beyond recognition).
      orphaned: !entityByPage.has(p.id),
    })),
    candidates,
    reviews: reviews.map((r) => ({ ...r, pageTitle: pages.find((p) => p.id === r.pageId)?.title ?? null })),
    sweep,
    stats: { entities: graph.entities.size, relations: graph.relations.length, documents: graph.documents.size },
  })
})

// PUT /api/wiki/scope/:id/config
wikiRoutes.put('/scope/:id/config', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const scopeId = intParam(c, 'id')
  if (scopeId === null) return c.json({ error: 'Invalid scope id' }, 400)
  const body = await c.req.json<Partial<WikiConfig>>()
  const patch: Partial<WikiConfig> = {}
  if (body.language === 'en' || body.language === 'zh') patch.language = body.language
  if (body.strategy && (STRATEGIES as readonly string[]).includes(body.strategy)) patch.strategy = body.strategy as ContextStrategy
  if (body.model !== undefined) patch.model = body.model?.trim() || null
  if (body.steering !== undefined) patch.steering = body.steering?.trim() || null
  if (Array.isArray(body.excludedTypes)) patch.excludedTypes = body.excludedTypes.map(String)
  if (body.reviewPolicy === 'auto' || body.reviewPolicy === 'revise-only' || body.reviewPolicy === 'manual') patch.reviewPolicy = body.reviewPolicy
  return c.json({ config: await saveConfig(c.env.DB, scopeId, patch) })
})

// POST /api/wiki/scope/:id/pages { entityIds, generate? } — create pages (and generate them).
wikiRoutes.post('/scope/:id/pages', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const scopeId = intParam(c, 'id')
  if (scopeId === null) return c.json({ error: 'Invalid scope id' }, 400)
  const body = await c.req.json<{ entityIds: number[]; generate?: boolean }>()
  if (!Array.isArray(body.entityIds) || body.entityIds.length === 0) return c.json({ error: 'entityIds is required' }, 400)
  if (body.entityIds.length > 50) return c.json({ error: 'At most 50 pages per request' }, 400)
  const graph = await loadScopeGraph(c.env.DB, scopeId)
  const pageIds: number[] = []
  for (const raw of body.entityIds) {
    const e = graph.entities.get(graph.ownerOf.get(raw) ?? raw)
    if (!e) continue
    const page = await ensurePage(c.env.DB, scopeId, { id: e.id, label: e.label, type: e.type, aliases: e.aliases.map((a) => a.text) })
    pageIds.push(page.id)
  }
  const workflowId = body.generate === false ? null : await startGeneration(c, scopeId, pageIds, 'full')
  return c.json({ pageIds, workflowId }, 201)
})

// POST /api/wiki/scope/:id/passages { chunkIds, entityIds } — highlighted passages for evidence chips.
wikiRoutes.post('/scope/:id/passages', async (c) => {
  const scopeId = intParam(c, 'id')
  if (scopeId === null) return c.json({ error: 'Invalid scope id' }, 400)
  const body = await c.req.json<{ chunkIds: number[]; entityIds?: number[] }>()
  const chunkIds = (body.chunkIds ?? []).map(Number).filter(Number.isFinite).slice(0, 50)
  const graph = await loadScopeGraph(c.env.DB, scopeId)
  const focus = (body.entityIds ?? []).map((id) => graph.ownerOf.get(Number(id)) ?? Number(id))
  return c.json({ passages: await describePassages(c.env.DB, graph, chunkIds, focus) })
})

// GET /api/wiki/page/:id[?revision=<id>] — page, revision, live infobox, links, history, feedback.
wikiRoutes.get('/page/:id', async (c) => {
  const pageId = intParam(c, 'id')
  if (pageId === null) return c.json({ error: 'Invalid page id' }, 400)
  const page = await getPage(c.env.DB, pageId)
  if (!page) return c.json({ error: 'Page not found' }, 404)
  const requested = parseInt(c.req.query('revision') ?? '', 10)
  const revisionId = Number.isNaN(requested) ? page.currentRevisionId : requested
  const [revision, revisions, feedback, graph, edgeTypes, reviews] = await Promise.all([
    revisionId ? getRevision(c.env.DB, revisionId) : Promise.resolve(null),
    listRevisions(c.env.DB, pageId),
    listFeedback(c.env.DB, pageId),
    loadScopeGraph(c.env.DB, page.knowledgeScopeId),
    loadEdgeTypes(c.env.DB),
    listReviews(c.env.DB, { pageId, limit: 30 }),
  ])
  if (revision && revision.pageId !== pageId) return c.json({ error: 'Revision belongs to another page' }, 400)
  const entity = resolvePageEntity(graph, { entityId: page.entityId, label: page.entityLabel, type: page.entityType, aliases: page.entityAliases })
  const config = await getConfig(c.env.DB, page.knowledgeScopeId)
  const infobox = entity ? buildInfobox(graph, entity.id, edgeTypes, config.excludedTypes) : (revision?.infobox ?? [])
  const linked = [
    ...(revision?.sections.flatMap((s) => s.sentences.flatMap((t) => t.links)) ?? []),
    ...(revision?.context?.entities.map((e) => e.id) ?? []),
    ...infobox.flatMap((r) => r.values.map((v) => v.entityId).filter((x): x is number => x !== null)),
  ]
  const scope = await c.env.DB.prepare('SELECT id, name FROM knowledge_scope WHERE id = ?').bind(page.knowledgeScopeId).first<{ id: number; name: string }>()
  // Staleness only means something for the current revision.
  const staleness =
    revision && revision.id === page.currentRevisionId
      ? {
          sections:
            (
              await staleSections(
                c.env.DB,
                graph,
                revision.sections.map((s) => ({ pageId, ordinal: s.ordinal, heading: s.heading, facts: s.facts })),
              )
            ).get(pageId) ?? [],
          newFacts: entity ? newFacts(graph, entity.id, revision.context) : [],
        }
      : null
  return c.json({
    page,
    scope,
    entity: entity
      ? { id: entity.id, label: entity.label, type: entity.type, preferredTranslation: entity.preferredTranslation, aliases: entity.aliases.slice(0, 8) }
      : null,
    revision,
    infobox,
    links: await linkTargets(c, graph, linked),
    revisions,
    feedback,
    staleness,
    reviews,
  })
})

// PUT /api/wiki/page/:id { steering }
wikiRoutes.put('/page/:id', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const pageId = intParam(c, 'id')
  if (pageId === null) return c.json({ error: 'Invalid page id' }, 400)
  const body = await c.req.json<{ steering?: string | null }>()
  await updatePage(c.env.DB, pageId, { steering: body.steering === undefined ? undefined : body.steering?.trim() || null })
  return c.json({ page: await getPage(c.env.DB, pageId) })
})

// DELETE /api/wiki/page/:id
wikiRoutes.delete('/page/:id', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const pageId = intParam(c, 'id')
  if (pageId === null) return c.json({ error: 'Invalid page id' }, 400)
  await deletePage(c.env.DB, pageId)
  return new Response(null, { status: 204 })
})

// POST /api/wiki/page/:id/generate { mode, instructions?, sections? }
wikiRoutes.post('/page/:id/generate', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const pageId = intParam(c, 'id')
  if (pageId === null) return c.json({ error: 'Invalid page id' }, 400)
  const page = await getPage(c.env.DB, pageId)
  if (!page) return c.json({ error: 'Page not found' }, 404)
  const body = await c.req.json<{ mode?: GenerationMode; instructions?: string; sections?: number[] }>().catch(() => ({}) as { mode?: GenerationMode; instructions?: string; sections?: number[] })
  const mode: GenerationMode = body.mode === 'feedback' || body.mode === 'stale-sections' ? body.mode : 'full'
  if (mode !== 'full' && !page.currentRevisionId) return c.json({ error: `${mode} needs an existing revision` }, 400)
  if (mode === 'stale-sections' && !body.sections?.length) return c.json({ error: 'sections is required' }, 400)
  const workflowId = await startGeneration(c, page.knowledgeScopeId, [pageId], mode, {
    instructions: body.instructions?.trim() || null,
    sections: body.sections ? { [String(pageId)]: body.sections.map(Number) } : undefined,
  })
  return c.json({ workflowId }, 202)
})

// POST /api/wiki/page/:id/feedback { revisionId?, sectionOrdinal?, quote?, kind?, comment }
wikiRoutes.post('/page/:id/feedback', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const pageId = intParam(c, 'id')
  if (pageId === null) return c.json({ error: 'Invalid page id' }, 400)
  const page = await getPage(c.env.DB, pageId)
  if (!page) return c.json({ error: 'Page not found' }, 404)
  const body = await c.req.json<{ revisionId?: number; sectionOrdinal?: number | null; quote?: string | null; kind?: string; comment: string }>()
  const comment = body.comment?.trim()
  if (!comment) return c.json({ error: 'comment is required' }, 400)
  const kind = ['correction', 'suggestion', 'question'].includes(body.kind ?? '') ? body.kind! : 'suggestion'
  const feedback = await addFeedback(c.env.DB, {
    pageId,
    revisionId: body.revisionId ?? page.currentRevisionId,
    sectionOrdinal: body.sectionOrdinal ?? null,
    quote: body.quote?.trim().slice(0, 500) || null,
    kind,
    comment: comment.slice(0, 2000),
    createdBy: getUserId(c),
  })
  return c.json({ feedback }, 201)
})

// PATCH /api/wiki/feedback/:id { status }
wikiRoutes.patch('/feedback/:id', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const id = intParam(c, 'id')
  if (id === null) return c.json({ error: 'Invalid feedback id' }, 400)
  const { status } = await c.req.json<{ status: string }>()
  if (status !== 'open' && status !== 'dismissed') return c.json({ error: 'status must be open or dismissed' }, 400)
  if (!(await setFeedbackStatus(c.env.DB, id, status))) return c.json({ error: 'Feedback not found' }, 404)
  return c.json({ ok: true })
})

// POST /api/wiki/scope/:id/review — sweep now (no debounce) and review touched pages.
wikiRoutes.post('/scope/:id/review', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const scopeId = intParam(c, 'id')
  if (scopeId === null) return c.json({ error: 'Invalid scope id' }, 400)
  return c.json(await sweepAndReview(c.env, scopeId, { force: true, trigger: 'manual', userId: getUserId(c) }))
})

// POST /api/wiki/review/:id/apply — apply a queued review's decision.
wikiRoutes.post('/review/:id/apply', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const id = intParam(c, 'id')
  if (id === null) return c.json({ error: 'Invalid review id' }, 400)
  const review = await getReview(c.env.DB, id)
  if (!review) return c.json({ error: 'Review not found' }, 404)
  if (!review.pageId || (review.decision !== 'revise' && review.decision !== 'rewrite')) return c.json({ error: 'Nothing to apply' }, 400)
  if (review.status !== 'queued' && review.status !== 'failed') return c.json({ error: `Review is ${review.status}` }, 409)
  await updateReview(c.env.DB, id, { status: 'applying', error: null })
  const instance = await c.env.GENERATE_WIKI_WORKFLOW.create({
    params: { scopeId: review.knowledgeScopeId, pageIds: [], mode: 'full', reviewIds: [id], approved: true, userId: getUserId(c) },
  })
  return c.json({ workflowId: instance.id }, 202)
})

// POST /api/wiki/review/:id/dismiss
wikiRoutes.post('/review/:id/dismiss', async (c) => {
  if (!canWrite(c)) return c.json({ error: 'Unauthorized' }, 401)
  const id = intParam(c, 'id')
  if (id === null) return c.json({ error: 'Invalid review id' }, 400)
  if (!(await getReview(c.env.DB, id))) return c.json({ error: 'Review not found' }, 404)
  await updateReview(c.env.DB, id, { status: 'dismissed' })
  return c.json({ ok: true })
})

export default wikiRoutes
