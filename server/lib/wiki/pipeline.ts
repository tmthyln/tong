/**
 * Page generation pipeline: draft (graph → context → LLM → parse) → verify →
 * save. Each stage is a plain async function over (D1, LlmClient) so the
 * workflow runs them as retried steps and the eval runs them in Node.
 *
 * Citation ids are kept stable across revisions: feedback and stale-section
 * regenerations start from the previous revision's passages (refreshed when
 * the chunk still exists) and append new ones, so "[E5]" means the same chunk
 * in both revisions and diffs stay readable.
 */
import { addUsage, type ChatUsage, type LlmClient } from '../extraction/llm'
import { assembleContext, type ContextPassage, type ContextStrategy, type EditorNote, type WikiContext } from './context'
import type { ChunkVectors } from './crawl'
import { researchContext } from './research'

/** Starting context of the agentic writer, before research. */
export const AGENTIC_START_CHARS = 5000
import { entityFp, chunkFp, indexGraph, relationFp, subjectKey, type FactRef } from './facts'
import { entityKey, loadScopeGraph, resolvePageEntity, type ScopeGraph, type WikiEntity } from './graph'
import { generateArticle, WIKI_MODEL, type Steering, type WikiLanguage } from './generate'
import { buildInfobox, type EdgeTypeName, type InfoboxRow } from './infobox'
import { parseArticle, splitNotes, type ParsedSection } from './parse'
import {
  getConfig,
  getPage,
  getReview,
  getRevision,
  listPages,
  rebindPage,
  saveRevision,
  type GenerationMode,
  type StoredSection,
  type WikiRevision,
} from './store'
import { verifyArticle, VERIFY_MODEL } from './verify'
import { listThreads, syncVerifierThreads } from './talk'

export interface DraftRequest {
  pageId: number
  mode: GenerationMode
  /** One-off instructions for this generation. */
  instructions?: string | null
  /** Section ordinals to rewrite (stale-sections mode) or expected to change (update mode). */
  sections?: number[]
  /** The change review this generation applies (update mode, or full for a rewrite decision). */
  reviewId?: number | null
  /** feedback mode: the talk threads to address (default: every open critique, question and discussion). */
  threadIds?: number[]
}

export interface DraftDeps {
  client: LlmClient
  /** Ranked chunk ids for a query (semantic strategy). */
  retrieve?: (query: string, topK: number) => Promise<number[]>
  /** Chunk embeddings by id (kg-crawl similarity, agentic semantic search). */
  vectors?: ChunkVectors
  /** Overrides (eval). */
  strategy?: ContextStrategy
  model?: string
  budgetChars?: number
  graph?: ScopeGraph
}

export interface PageDraft {
  pageId: number
  entityId: number
  mode: GenerationMode
  contentMd: string
  notes: string | null
  sections: StoredSection[]
  context: WikiContext
  infobox: InfoboxRow[]
  strategy: ContextStrategy
  model: string
  steering: Steering
  /** Talk threads this revision addresses (feedback mode) or incorporates (talk mode). */
  threadIds: number[]
  reviewId: number | null
  usage: ChatUsage & { latencyMs: number; verifyModel?: string; invalidCitations: string[]; unresolvedLinks: string[]; verifyErrors?: string[] }
}

/** Build the draft of a new revision. Throws when the page's entity is gone from the graph. */
export async function draftPage(db: D1Database, req: DraftRequest, deps: DraftDeps): Promise<PageDraft> {
  const page = await getPage(db, req.pageId)
  if (!page) throw new Error(`wiki page ${req.pageId} not found`)
  const config = await getConfig(db, page.knowledgeScopeId)
  const graph = deps.graph ?? (await loadScopeGraph(db, page.knowledgeScopeId))
  const entity = resolvePageEntity(graph, { entityId: page.entityId, label: page.entityLabel, type: page.entityType, aliases: page.entityAliases })
  if (!entity) throw new Error(`entity "${page.entityLabel}" (${page.entityType}) is no longer in the knowledge graph`)
  const aliases = entity.aliases.map((a) => a.text)
  if (entity.id !== page.entityId || entity.label !== page.entityLabel || entity.type !== page.entityType) {
    await rebindPage(db, page.id, { id: entity.id, label: entity.label, type: entity.type, aliases })
  }

  const previous = page.currentRevisionId && req.mode !== 'full' ? await getRevision(db, page.currentRevisionId) : null
  const feedback = req.mode === 'feedback' ? await notesThreads(db, page.id, req.threadIds) : []
  const notes: EditorNote[] = feedback.map((f, i) => ({ id: `U${i + 1}`, threadId: f.id, kind: f.kind, text: f.comment, quote: f.quote }))
  const review = req.reviewId ? await getReview(db, req.reviewId) : null
  const extraChunkIds = [
    ...(review?.delta.chunkIds ?? []),
    ...(feedback.length ? await chunksForFeedback(db, graph, entity, feedback.map((f) => `${f.quote ?? ''} ${f.comment}`)) : []),
  ]

  const strategy = deps.strategy ?? config.strategy
  const pagedEntityIds = await pagedEntities(db, graph, page.knowledgeScopeId)
  let context = await assembleContext(db, graph, entity.id, {
    strategy,
    // The agentic writer starts small and researches the rest.
    budgetChars: deps.budgetChars ?? (strategy === 'agentic' ? AGENTIC_START_CHARS : undefined),
    retrieve: deps.retrieve,
    vectors: deps.vectors,
    pagedEntityIds,
    excludedTypes: config.excludedTypes,
    extraChunkIds,
    notes,
  })
  let researchUsage: ChatUsage | null = null
  if (strategy === 'agentic') {
    const r = await researchContext(db, graph, context, deps.client, { model: deps.model ?? config.model ?? WIKI_MODEL, retrieve: deps.retrieve })
    context = r.context
    researchUsage = r.usage
  }
  if (previous?.context) context = mergeContexts(previous.context, context)

  const rewriteSections =
    req.mode === 'stale-sections' && previous
      ? previous.sections.filter((s) => (req.sections ?? []).includes(s.ordinal)).map((s) => s.heading ?? '(lead)')
      : undefined
  const steering: Steering = { wiki: config.steering, page: page.steering, once: req.instructions ?? null }
  const model = deps.model ?? config.model ?? WIKI_MODEL
  const res = await generateArticle(
    deps.client,
    {
      context,
      steering,
      language: config.language as WikiLanguage,
      previous: previous?.contentMd ?? null,
      rewriteSections,
      changes: req.mode === 'update' ? review?.delta.lines : undefined,
      focusSections: req.mode === 'update' && previous ? previous.sections.filter((s) => (req.sections ?? []).includes(s.ordinal)).map((s) => s.heading ?? '(lead)') : undefined,
    },
    { model },
  )

  const validCitations = new Set([...context.passages.map((p) => p.id), ...context.notes.map((n) => n.id)])
  const resolveLink = linkResolver(graph, context, config.excludedTypes)
  const parsed = parseArticle(res.content!, { validCitations, resolveLink })
  let sections = parsed.sections
  if (rewriteSections && previous) sections = spliceSections(previous, parsed.sections, req.sections ?? [])

  const index = indexGraph(graph)
  const stored: StoredSection[] = sections.map((s) => ({
    ordinal: s.ordinal,
    heading: s.heading,
    md: s.md,
    sentences: s.sentences,
    facts: sectionFacts(s, context, graph, index, entity),
  }))
  const edgeTypes = await loadEdgeTypes(db)
  return {
    pageId: page.id,
    entityId: entity.id,
    mode: req.mode,
    contentMd: rewriteSections ? joinSections(stored) : splitNotes(res.content!).article,
    notes: parsed.notes,
    sections: stored,
    context,
    infobox: buildInfobox(graph, entity.id, edgeTypes, config.excludedTypes),
    strategy,
    model,
    steering,
    threadIds: feedback.map((f) => f.id),
    reviewId: req.reviewId ?? null,
    usage: { ...(researchUsage ? addUsage(res.usage, researchUsage) : res.usage), latencyMs: res.latencyMs, invalidCitations: parsed.invalidCitations, unresolvedLinks: parsed.unresolvedLinks },
  }
}

/** Judge every cited sentence; merges verdicts into the draft's sentences. Never throws. */
export async function verifyDraft(client: LlmClient, draft: PageDraft, opts: { model?: string } = {}): Promise<PageDraft> {
  const sections: ParsedSection[] = draft.sections.map((s) => ({ ordinal: s.ordinal, heading: s.heading, md: s.md, sentences: s.sentences }))
  const result = await verifyArticle(client, sections, draft.context.passages, draft.context.notes, { model: opts.model ?? VERIFY_MODEL })
  const out = structuredClone(draft)
  for (const v of result.verdicts) {
    const sent = out.sections[v.section]?.sentences[v.sentence]
    if (sent) Object.assign(sent, { verdict: v.verdict, relevant: v.relevant })
  }
  out.usage = { ...addUsage(draft.usage, result.usage), latencyMs: draft.usage.latencyMs, invalidCitations: draft.usage.invalidCitations, unresolvedLinks: draft.usage.unresolvedLinks, verifyModel: result.model, verifyErrors: result.errors }
  return out
}

/** Save the draft as the page's new revision, then sync the verifier's talk threads with it. */
export async function saveDraft(db: D1Database, draft: PageDraft, createdBy: string | null): Promise<number> {
  const id = await saveRevision(db, {
    pageId: draft.pageId,
    mode: draft.mode,
    contentMd: draft.contentMd,
    infobox: draft.infobox,
    context: draft.context,
    strategy: draft.strategy,
    model: draft.model,
    steering: { wiki: draft.steering.wiki ?? null, page: draft.steering.page ?? null, once: draft.steering.once ?? null },
    threadIds: draft.threadIds,
    notes: draft.notes,
    usage: draft.usage as unknown as Record<string, unknown>,
    createdBy,
    reviewId: draft.reviewId,
    sections: draft.sections,
  })
  await syncVerifierThreads(db, draft.pageId, id, draft.sections)
  return id
}

/**
 * Open talk threads as editor notes: the thread's topic, its human posts and the
 * agents' replies (so a critique the editor disagreed with arrives with the
 * evidence). Proposal threads are incorporated by splicing instead.
 */
async function notesThreads(db: D1Database, pageId: number, ids?: number[]): Promise<Array<{ id: number; kind: string; comment: string; quote: string | null }>> {
  const threads = (await listThreads(db, pageId, { status: ['open'] })).filter((t) => t.kind !== 'proposal' && (!ids || ids.includes(t.id)))
  return threads
    .sort((a, b) => a.id - b.id)
    .map((t) => ({
      id: t.id,
      kind: t.kind,
      quote: t.quote,
      comment: t.posts
        .filter((p) => p.kind === 'comment')
        .map((p, i) => (i === 0 ? p.body : `(${p.author?.startsWith('agent:') ? p.author.slice(6) : 'reply'}${p.stance ? `, ${p.stance}s` : ''}) ${p.body}`))
        .join(' ')
        .slice(0, 1200),
    }))
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Entity ids (graph representatives) that have a wiki page in the scope. */
export async function pagedEntities(db: D1Database, graph: ScopeGraph, scopeId: number): Promise<Set<number>> {
  const out = new Set<number>()
  for (const p of await listPages(db, scopeId)) {
    const e = resolvePageEntity(graph, { entityId: p.entityId, label: p.entityLabel, type: p.entityType, aliases: p.entityAliases })
    if (e) out.add(e.id)
  }
  return out
}

export async function loadEdgeTypes(db: D1Database): Promise<EdgeTypeName[]> {
  const rows = await db.prepare('SELECT name, reverse_name FROM edge_type WHERE is_current = 1').all<{ name: string; reverse_name: string | null }>()
  return rows.results.map((r) => ({ name: r.name, reverseName: r.reverse_name }))
}

/**
 * Wikilink label → entity id. One label can name several entities (same name,
 * different types: 唐门 as ORGANIZATION and, by extraction noise, TIME.ABSOLUTE),
 * so candidates rank by: type not excluded, in the context, exact label over
 * alias, more mentions.
 */
export function linkResolver(graph: ScopeGraph, context: WikiContext, excludedTypes: string[] = []): (label: string) => number | null {
  const excluded = new Set(excludedTypes)
  const inContext = new Set(context.entities.map((e) => e.id))
  const best = new Map<string, { id: number; score: number }>()
  const offer = (name: string, id: number, exact: boolean) => {
    const e = graph.entities.get(id)
    const mentions = e?.mentions.length ?? context.entities.find((x) => x.id === id)?.mentions ?? 0
    const type = e?.type ?? context.entities.find((x) => x.id === id)?.type ?? ''
    const score = (excluded.has(type) ? 0 : 8) + (inContext.has(id) ? 4 : 0) + (exact ? 2 : 0) + Math.min(1, mentions / 1000)
    const cur = best.get(name)
    if (!cur || score > cur.score) best.set(name, { id, score })
  }
  for (const e of context.entities) {
    offer(e.label, e.id, true)
    for (const a of e.aliases) offer(a, e.id, false)
  }
  for (const e of graph.entities.values()) offer(e.label, e.id, true)
  return (label) => best.get(label)?.id ?? null
}

/**
 * Keep the previous revision's passage ids: a passage whose chunk is in the new
 * context takes the fresh text/highlights under its old id; one whose chunk is
 * not keeps its snapshot (still citable from untouched sections); new chunks
 * are appended as E{max+1}…. Facts' passage ids are remapped accordingly.
 */
export function mergeContexts(previous: WikiContext, fresh: WikiContext): WikiContext {
  const freshByChunk = new Map(fresh.passages.map((p) => [p.chunkId, p]))
  const remap = new Map<string, string>()
  const passages: ContextPassage[] = previous.passages.map((p) => {
    const f = freshByChunk.get(p.chunkId)
    if (!f) return p
    remap.set(f.id, p.id)
    return { ...f, id: p.id }
  })
  let n = Math.max(0, ...previous.passages.map((p) => Number(p.id.slice(1)) || 0))
  for (const f of fresh.passages) {
    if (remap.has(f.id)) continue
    const id = `E${++n}`
    remap.set(f.id, id)
    passages.push({ ...f, id })
  }
  return {
    ...fresh,
    passages,
    facts: fresh.facts.map((f) => ({ ...f, passageIds: f.passageIds.map((id) => remap.get(id) ?? id) })),
  }
}

/** Replace the targeted sections of the previous revision with the regenerated ones (matched by heading, then ordinal). */
export function spliceSections(previous: WikiRevision, regenerated: ParsedSection[], ordinals: number[]): ParsedSection[] {
  return previous.sections.map((old) => {
    if (!ordinals.includes(old.ordinal)) return { ordinal: old.ordinal, heading: old.heading, md: old.md, sentences: old.sentences }
    const match = regenerated.find((s) => s.heading === old.heading) ?? regenerated.find((s) => s.ordinal === old.ordinal)
    return match ? { ...match, ordinal: old.ordinal, heading: old.heading } : { ordinal: old.ordinal, heading: old.heading, md: old.md, sentences: old.sentences }
  })
}

export function joinSections(sections: Array<{ heading: string | null; md: string }>): string {
  return sections
    .map((s) => (s.heading ? `## ${s.heading}\n\n${s.md}` : s.md))
    .filter((x) => x.trim())
    .join('\n\n')
}

/**
 * The graph facts a section depends on: its cited chunks, the relations
 * evidenced in them whose both endpoints the section is about (the subject or
 * an entity it links), the linked entities themselves, and (lead only) the
 * subject's names.
 */
export function sectionFacts(
  section: ParsedSection,
  context: WikiContext,
  graph: ScopeGraph,
  index: ReturnType<typeof indexGraph>,
  subject: WikiEntity,
): FactRef[] {
  const out = new Map<string, string>()
  const passages = new Map(context.passages.map((p) => [p.id, p]))
  const linked = new Set(section.sentences.flatMap((s) => s.links))
  linked.add(subject.id)
  for (const sent of section.sentences) {
    for (const c of sent.citations) {
      const p = passages.get(c)
      if (!p) continue
      out.set(`chunk:${p.chunkId}`, chunkFp(p.text))
      for (const key of p.factKeys) {
        const r = index.relations.get(key)
        if (r && linked.has(r.from) && linked.has(r.to)) {
          out.set(key, relationFp(r))
        }
      }
    }
  }
  for (const id of linked) {
    const e = graph.entities.get(id)
    if (e && id !== subject.id) out.set(entityKey(e.type, e.label), entityFp(e, false))
  }
  if (section.ordinal === 0) out.set(subjectKey(subject), entityFp(subject, true))
  return [...out].map(([key, fp]) => ({ key, fp })).sort((a, b) => a.key.localeCompare(b.key))
}

/**
 * Chunks that feedback points at: chunks co-mentioning the subject and an
 * entity named in the feedback, then chunks containing quoted CJK terms.
 * Capped at 6 so feedback cannot crowd out the regular context.
 */
export async function chunksForFeedback(db: D1Database, graph: ScopeGraph, subject: WikiEntity, texts: string[]): Promise<number[]> {
  const text = texts.join('\n')
  const out: number[] = []
  const subjectChunks = new Set(subject.mentions.map((m) => m.chunkId))
  for (const e of graph.entities.values()) {
    if (e.id === subject.id) continue
    const names = [e.label, ...e.aliases.map((a) => a.text)].filter((n) => n.length >= 2)
    if (!names.some((n) => text.includes(n))) continue
    for (const m of e.mentions) if (subjectChunks.has(m.chunkId) && !out.includes(m.chunkId)) out.push(m.chunkId)
  }
  const terms = [...new Set(text.match(/[㐀-鿿]{2,}/g) ?? [])].slice(0, 6)
  for (const t of terms) {
    const rows = await db
      .prepare(
        `SELECT id FROM text_chunk WHERE source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?) AND instr(content, ?) > 0 ORDER BY id LIMIT 3`,
      )
      .bind(graph.scopeId, t)
      .all<{ id: number }>()
    for (const r of rows.results) if (!out.includes(r.id)) out.push(r.id)
  }
  return out.slice(0, 6)
}

