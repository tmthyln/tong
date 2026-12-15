/**
 * D1 persistence for the wiki: config, pages, immutable revisions + sections,
 * feedback. Pure SQL over a D1Database so routes, the workflow and the eval
 * share it.
 */
import { DEFAULT_EXCLUDED_TYPES } from './selection'
import { DEFAULT_STRATEGY, STRATEGIES, type ContextStrategy, type WikiContext } from './context'
import type { InfoboxRow } from './infobox'
import type { FactRef } from './facts'
import type { WikiConfig, PageStatus, GenerationMode, WikiPage, StoredSentence, StoredSection, WikiRevision, WikiFeedback, RevisionSummary, WikiReview, PageDelta, ReviewDecision, ReviewStatus } from '../../../shared/wiki/types'
export type { WikiConfig, PageStatus, GenerationMode, WikiPage, StoredSentence, StoredSection, WikiRevision, WikiFeedback, RevisionSummary, WikiReview, PageDelta, ReviewDecision, ReviewStatus }

const now = () => new Date().toISOString()
const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

// ── config ──────────────────────────────────────────────────────────────────

interface ConfigRow {
  knowledge_scope_id: number
  language: string
  strategy: string
  model: string | null
  steering: string | null
  excluded_types_json: string
  review_policy?: string
}

export async function getConfig(db: D1Database, scopeId: number): Promise<WikiConfig> {
  const r = await db.prepare('SELECT * FROM wiki_config WHERE knowledge_scope_id = ?').bind(scopeId).first<ConfigRow>()
  return {
    knowledgeScopeId: scopeId,
    language: r?.language === 'zh' ? 'zh' : 'en',
    strategy: (STRATEGIES as readonly string[]).includes(r?.strategy ?? '') ? (r!.strategy as ContextStrategy) : DEFAULT_STRATEGY,
    model: r?.model ?? null,
    steering: r?.steering ?? null,
    excludedTypes: json(r?.excluded_types_json, DEFAULT_EXCLUDED_TYPES),
    reviewPolicy: r?.review_policy === 'manual' || r?.review_policy === 'revise-only' ? r.review_policy : 'auto',
  }
}

export async function saveConfig(db: D1Database, scopeId: number, patch: Partial<Omit<WikiConfig, 'knowledgeScopeId'>>): Promise<WikiConfig> {
  const cur = await getConfig(db, scopeId)
  const next = { ...cur, ...patch }
  await db
    .prepare(
      `INSERT INTO wiki_config (knowledge_scope_id, language, strategy, model, steering, excluded_types_json, review_policy, date_modified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (knowledge_scope_id) DO UPDATE SET language = excluded.language, strategy = excluded.strategy,
         model = excluded.model, steering = excluded.steering, excluded_types_json = excluded.excluded_types_json,
         review_policy = excluded.review_policy, date_modified = excluded.date_modified`,
    )
    .bind(scopeId, next.language, next.strategy, next.model, next.steering, JSON.stringify(next.excludedTypes), next.reviewPolicy, now())
    .run()
  return next
}

// ── pages ───────────────────────────────────────────────────────────────────

interface PageRow {
  id: number
  knowledge_scope_id: number
  entity_id: number | null
  entity_label: string
  entity_type: string
  entity_aliases_json: string
  title: string
  steering: string | null
  status: string
  error: string | null
  current_revision_id: number | null
  date_created: string
  date_modified: string | null
}

const toPage = (r: PageRow): WikiPage => ({
  id: r.id,
  knowledgeScopeId: r.knowledge_scope_id,
  entityId: r.entity_id,
  entityLabel: r.entity_label,
  entityType: r.entity_type,
  entityAliases: json(r.entity_aliases_json, []),
  title: r.title,
  steering: r.steering,
  status: r.status as PageStatus,
  error: r.error,
  currentRevisionId: r.current_revision_id,
  dateCreated: r.date_created,
  dateModified: r.date_modified,
})

export async function getPage(db: D1Database, pageId: number): Promise<WikiPage | null> {
  const r = await db.prepare('SELECT * FROM wiki_page WHERE id = ?').bind(pageId).first<PageRow>()
  return r ? toPage(r) : null
}

export async function listPages(db: D1Database, scopeId: number): Promise<WikiPage[]> {
  const rows = await db.prepare('SELECT * FROM wiki_page WHERE knowledge_scope_id = ? ORDER BY title').bind(scopeId).all<PageRow>()
  return rows.results.map(toPage)
}

/** Create (or return the existing) page for an entity. */
export async function ensurePage(
  db: D1Database,
  scopeId: number,
  entity: { id: number; label: string; type: string; aliases: string[] },
): Promise<WikiPage> {
  const existing = await db
    .prepare('SELECT * FROM wiki_page WHERE knowledge_scope_id = ? AND (entity_id = ? OR (entity_type = ? AND entity_label = ?)) ORDER BY id LIMIT 1')
    .bind(scopeId, entity.id, entity.type, entity.label)
    .first<PageRow>()
  if (existing) return toPage(existing)
  const r = await db
    .prepare(
      `INSERT INTO wiki_page (knowledge_scope_id, entity_id, entity_label, entity_type, entity_aliases_json, title, status, date_created)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING *`,
    )
    .bind(scopeId, entity.id, entity.label, entity.type, JSON.stringify(entity.aliases.slice(0, 12)), entity.label, now())
    .first<PageRow>()
  return toPage(r!)
}

export async function rebindPage(db: D1Database, pageId: number, entity: { id: number; label: string; type: string; aliases: string[] }) {
  await db
    .prepare('UPDATE wiki_page SET entity_id = ?, entity_label = ?, entity_type = ?, entity_aliases_json = ?, title = ? WHERE id = ?')
    .bind(entity.id, entity.label, entity.type, JSON.stringify(entity.aliases.slice(0, 12)), entity.label, pageId)
    .run()
}

export async function setPageStatus(db: D1Database, pageId: number, status: PageStatus, error: string | null = null) {
  await db.prepare('UPDATE wiki_page SET status = ?, error = ?, date_modified = ? WHERE id = ?').bind(status, error, now(), pageId).run()
}

export async function updatePage(db: D1Database, pageId: number, patch: { steering?: string | null }) {
  if (patch.steering !== undefined) await db.prepare('UPDATE wiki_page SET steering = ?, date_modified = ? WHERE id = ?').bind(patch.steering, now(), pageId).run()
}

export async function deletePage(db: D1Database, pageId: number) {
  await db.prepare('DELETE FROM wiki_page WHERE id = ?').bind(pageId).run()
}

// ── revisions ───────────────────────────────────────────────────────────────

export interface NewRevision {
  pageId: number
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
  reviewId?: number | null
  sections: StoredSection[]
}

export async function saveRevision(db: D1Database, rev: NewRevision): Promise<number> {
  const n = await db.prepare('SELECT COALESCE(MAX(revision_number), 0) + 1 AS n FROM wiki_revision WHERE page_id = ?').bind(rev.pageId).first<{ n: number }>()
  const inserted = await db
    .prepare(
      `INSERT INTO wiki_revision (page_id, revision_number, mode, content_md, infobox_json, context_json, strategy, model,
         steering_json, feedback_ids_json, notes, usage_json, created_by, date_created, review_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      rev.pageId,
      n?.n ?? 1,
      rev.mode,
      rev.contentMd,
      JSON.stringify(rev.infobox),
      JSON.stringify(rev.context),
      rev.strategy,
      rev.model,
      JSON.stringify(rev.steering),
      JSON.stringify(rev.feedbackIds),
      rev.notes,
      JSON.stringify(rev.usage),
      rev.createdBy,
      now(),
      rev.reviewId ?? null,
    )
    .first<{ id: number }>()
  const id = inserted!.id
  const stmts: D1PreparedStatement[] = rev.sections.map((s) =>
    db
      .prepare('INSERT INTO wiki_section (revision_id, ordinal, heading, content_md, sentences_json, facts_json) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, s.ordinal, s.heading, s.md, JSON.stringify(s.sentences), JSON.stringify(s.facts)),
  )
  stmts.push(db.prepare(`UPDATE wiki_page SET current_revision_id = ?, status = 'ready', error = NULL, date_modified = ? WHERE id = ?`).bind(id, now(), rev.pageId))
  if (rev.feedbackIds.length) {
    stmts.push(
      db
        .prepare(`UPDATE wiki_feedback SET status = 'applied', applied_revision_id = ? WHERE status = 'open' AND id IN (${rev.feedbackIds.map(() => '?').join(', ')})`)
        .bind(id, ...rev.feedbackIds),
    )
  }
  await db.batch(stmts)
  return id
}

interface RevisionRow {
  id: number
  page_id: number
  revision_number: number
  mode: string
  content_md: string
  infobox_json: string
  context_json: string
  strategy: string
  model: string
  steering_json: string
  feedback_ids_json: string
  notes: string | null
  usage_json: string
  created_by: string | null
  date_created: string
  review_id: number | null
}

export async function getRevision(db: D1Database, revisionId: number): Promise<WikiRevision | null> {
  const r = await db.prepare('SELECT * FROM wiki_revision WHERE id = ?').bind(revisionId).first<RevisionRow>()
  if (!r) return null
  const sections = await db
    .prepare('SELECT ordinal, heading, content_md, sentences_json, facts_json FROM wiki_section WHERE revision_id = ? ORDER BY ordinal')
    .bind(revisionId)
    .all<{ ordinal: number; heading: string | null; content_md: string; sentences_json: string; facts_json: string }>()
  return {
    id: r.id,
    pageId: r.page_id,
    revisionNumber: r.revision_number,
    mode: r.mode as GenerationMode,
    contentMd: r.content_md,
    infobox: json(r.infobox_json, []),
    context: json(r.context_json, null as unknown as WikiContext),
    strategy: r.strategy,
    model: r.model,
    steering: json(r.steering_json, {}),
    feedbackIds: json(r.feedback_ids_json, []),
    notes: r.notes,
    usage: json(r.usage_json, {}),
    createdBy: r.created_by,
    dateCreated: r.date_created,
    reviewId: r.review_id ?? null,
    sections: sections.results.map((s) => ({
      ordinal: s.ordinal,
      heading: s.heading,
      md: s.content_md,
      sentences: json(s.sentences_json, []),
      facts: json(s.facts_json, []),
    })),
  }
}

export async function listRevisions(db: D1Database, pageId: number): Promise<RevisionSummary[]> {
  const rows = await db
    .prepare(
      `SELECT id, revision_number, mode, model, strategy, feedback_ids_json, steering_json, created_by, date_created, review_id
       FROM wiki_revision WHERE page_id = ? ORDER BY revision_number DESC`,
    )
    .bind(pageId)
    .all<RevisionRow>()
  return rows.results.map((r) => ({
    id: r.id,
    revisionNumber: r.revision_number,
    mode: r.mode as GenerationMode,
    reviewId: r.review_id ?? null,
    model: r.model,
    strategy: r.strategy,
    feedbackIds: json(r.feedback_ids_json, []),
    steering: json(r.steering_json, {}),
    createdBy: r.created_by,
    dateCreated: r.date_created,
  }))
}

/** Section facts of the current revision of every page in a scope (staleness check). */
export async function currentSectionFacts(db: D1Database, scopeId: number) {
  const rows = await db
    .prepare(
      `SELECT p.id AS page_id, s.ordinal, s.heading, s.facts_json
       FROM wiki_page p JOIN wiki_section s ON s.revision_id = p.current_revision_id
       WHERE p.knowledge_scope_id = ?`,
    )
    .bind(scopeId)
    .all<{ page_id: number; ordinal: number; heading: string | null; facts_json: string }>()
  return rows.results.map((r) => ({ pageId: r.page_id, ordinal: r.ordinal, heading: r.heading, facts: json<FactRef[]>(r.facts_json, []) }))
}

// ── feedback ────────────────────────────────────────────────────────────────

interface FeedbackRow {
  id: number
  page_id: number
  revision_id: number | null
  section_ordinal: number | null
  quote: string | null
  kind: string
  comment: string
  status: string
  applied_revision_id: number | null
  created_by: string | null
  date_created: string
}

const toFeedback = (r: FeedbackRow): WikiFeedback => ({
  id: r.id,
  pageId: r.page_id,
  revisionId: r.revision_id,
  sectionOrdinal: r.section_ordinal,
  quote: r.quote,
  kind: r.kind,
  comment: r.comment,
  status: r.status as WikiFeedback['status'],
  appliedRevisionId: r.applied_revision_id,
  createdBy: r.created_by,
  dateCreated: r.date_created,
})

export async function addFeedback(
  db: D1Database,
  f: { pageId: number; revisionId: number | null; sectionOrdinal: number | null; quote: string | null; kind: string; comment: string; createdBy: string | null },
): Promise<WikiFeedback> {
  const r = await db
    .prepare(
      `INSERT INTO wiki_feedback (page_id, revision_id, section_ordinal, quote, kind, comment, status, created_by, date_created)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING *`,
    )
    .bind(f.pageId, f.revisionId, f.sectionOrdinal, f.quote, f.kind, f.comment, f.createdBy, now())
    .first<FeedbackRow>()
  return toFeedback(r!)
}

export async function listFeedback(db: D1Database, pageId: number, status?: WikiFeedback['status']): Promise<WikiFeedback[]> {
  const rows = status
    ? await db.prepare('SELECT * FROM wiki_feedback WHERE page_id = ? AND status = ? ORDER BY id').bind(pageId, status).all<FeedbackRow>()
    : await db.prepare('SELECT * FROM wiki_feedback WHERE page_id = ? ORDER BY id DESC').bind(pageId).all<FeedbackRow>()
  return rows.results.map(toFeedback)
}

export async function setFeedbackStatus(db: D1Database, id: number, status: WikiFeedback['status']): Promise<boolean> {
  const r = await db.prepare('UPDATE wiki_feedback SET status = ? WHERE id = ?').bind(status, id).run()
  return (r.meta.changes ?? 0) > 0
}

// ── change propagation: scope snapshots and reviews ─────────────────────────

export interface ScopeState {
  facts: Record<string, string>
  factsFp: string
  pendingFp: string | null
  dateReviewed: string | null
  dateChecked: string | null
}

export async function getScopeState(db: D1Database, scopeId: number): Promise<ScopeState | null> {
  const r = await db
    .prepare('SELECT facts_json, facts_fp, pending_fp, date_reviewed, date_checked FROM wiki_scope_state WHERE knowledge_scope_id = ?')
    .bind(scopeId)
    .first<{ facts_json: string; facts_fp: string; pending_fp: string | null; date_reviewed: string | null; date_checked: string | null }>()
  return r ? { facts: json(r.facts_json, {}), factsFp: r.facts_fp, pendingFp: r.pending_fp, dateReviewed: r.date_reviewed, dateChecked: r.date_checked } : null
}

/** Set the reviewed baseline (clears the pending fingerprint). */
export async function setScopeBaseline(db: D1Database, scopeId: number, facts: Record<string, string>, factsFp: string) {
  const t = now()
  await db
    .prepare(
      `INSERT INTO wiki_scope_state (knowledge_scope_id, facts_json, facts_fp, pending_fp, date_reviewed, date_checked)
       VALUES (?, ?, ?, NULL, ?, ?)
       ON CONFLICT (knowledge_scope_id) DO UPDATE SET facts_json = excluded.facts_json, facts_fp = excluded.facts_fp,
         pending_fp = NULL, date_reviewed = excluded.date_reviewed, date_checked = excluded.date_checked`,
    )
    .bind(scopeId, JSON.stringify(facts), factsFp, t, t)
    .run()
}

export async function setScopePending(db: D1Database, scopeId: number, pendingFp: string | null) {
  await db.prepare('UPDATE wiki_scope_state SET pending_fp = ?, date_checked = ? WHERE knowledge_scope_id = ?').bind(pendingFp, now(), scopeId).run()
}

interface ReviewRow {
  id: number
  knowledge_scope_id: number
  page_id: number | null
  trigger: string
  delta_json: string
  decision: string | null
  sections_json: string
  rationale: string | null
  status: string
  revision_id: number | null
  model: string | null
  error: string | null
  date_created: string
  date_resolved: string | null
}

const toReview = (r: ReviewRow): WikiReview => ({
  id: r.id,
  knowledgeScopeId: r.knowledge_scope_id,
  pageId: r.page_id,
  trigger: r.trigger as WikiReview['trigger'],
  delta: json(r.delta_json, { added: [], removed: [], changed: [], lines: [], chunkIds: [] }),
  decision: r.decision as ReviewDecision | null,
  sections: json(r.sections_json, []),
  rationale: r.rationale,
  status: r.status as ReviewStatus,
  revisionId: r.revision_id,
  model: r.model,
  error: r.error,
  dateCreated: r.date_created,
  dateResolved: r.date_resolved,
})

export async function createReview(
  db: D1Database,
  r: { scopeId: number; pageId: number | null; trigger: WikiReview['trigger']; delta: PageDelta; decision?: ReviewDecision | null; status?: ReviewStatus },
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO wiki_review (knowledge_scope_id, page_id, trigger, delta_json, decision, status, date_created)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(r.scopeId, r.pageId, r.trigger, JSON.stringify(r.delta), r.decision ?? null, r.status ?? 'pending', now())
    .first<{ id: number }>()
  return row!.id
}

export async function getReview(db: D1Database, id: number): Promise<WikiReview | null> {
  const r = await db.prepare('SELECT * FROM wiki_review WHERE id = ?').bind(id).first<ReviewRow>()
  return r ? toReview(r) : null
}

export async function listReviews(db: D1Database, filter: { scopeId?: number; pageId?: number; limit?: number }): Promise<WikiReview[]> {
  const where = filter.pageId !== undefined ? 'page_id = ?' : 'knowledge_scope_id = ?'
  const rows = await db
    .prepare(`SELECT * FROM wiki_review WHERE ${where} ORDER BY id DESC LIMIT ?`)
    .bind(filter.pageId ?? filter.scopeId ?? -1, filter.limit ?? 100)
    .all<ReviewRow>()
  return rows.results.map(toReview)
}

export async function updateReview(
  db: D1Database,
  id: number,
  patch: Partial<{ decision: ReviewDecision; sections: number[]; rationale: string | null; status: ReviewStatus; revisionId: number | null; model: string; error: string | null }>,
) {
  const sets: string[] = []
  const binds: unknown[] = []
  const add = (col: string, v: unknown) => {
    sets.push(`${col} = ?`)
    binds.push(v)
  }
  if (patch.decision !== undefined) add('decision', patch.decision)
  if (patch.sections !== undefined) add('sections_json', JSON.stringify(patch.sections))
  if (patch.rationale !== undefined) add('rationale', patch.rationale)
  if (patch.revisionId !== undefined) add('revision_id', patch.revisionId)
  if (patch.model !== undefined) add('model', patch.model)
  if (patch.error !== undefined) add('error', patch.error)
  if (patch.status !== undefined) {
    add('status', patch.status)
    if (['applied', 'dismissed', 'failed', 'assessed'].includes(patch.status)) add('date_resolved', now())
  }
  if (!sets.length) return
  await db.prepare(`UPDATE wiki_review SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, id).run()
}
