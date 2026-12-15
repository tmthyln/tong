/**
 * Context assembly for a wiki page: which graph facts and which source passages
 * the model sees. Every strategy returns the same WikiContext, so generation,
 * citation parsing, the evidence inspector and the benchmark are strategy-agnostic.
 *
 *   mentions  — no graph: chunks mentioning the subject, round-robin across documents
 *   semantic  — no graph: top chunks by embedding similarity (injected retriever)
 *   kg-1hop   — 1-hop lifted relations; their evidence chunks first, mentions fill
 *   kg-2hop   — kg-1hop plus relations among the subject's neighbours
 *   kg-cover  — greedy weighted set cover over (documents, facts, first appearance)
 *
 * Passages are whole chunks (short in practice: ~200 CJK chars), numbered E1…En
 * in reading order, with highlight spans for every context entity mentioned and
 * the located evidence quotes of the facts they support.
 */
import { loadChunks, neighboursOf, relationsOf, type ChunkText, type ScopeGraph, type WikiRelation } from './graph'
import { crawlGraph, type ChunkVectors, type CrawlResult } from './crawl'
import { STRATEGIES } from '../../../shared/wiki/types'
export { STRATEGIES }
import type { ContextStrategy, ContextEntity, ContextFact, Span, ContextPassage, EditorNote, WikiContext } from '../../../shared/wiki/types'
export type { ContextStrategy, ContextEntity, ContextFact, Span, ContextPassage, EditorNote, WikiContext }

export const DEFAULT_STRATEGY: ContextStrategy = 'kg-cover'
export const DEFAULT_BUDGET_CHARS = 9000

export interface AssembleOptions {
  strategy?: ContextStrategy
  budgetChars?: number
  /** Ranked chunk ids for a free-text query (semantic strategy). */
  retrieve?: (query: string, topK: number) => Promise<number[]>
  /** Chunks that must be included first (e.g. found from feedback terms). */
  extraChunkIds?: number[]
  notes?: EditorNote[]
  /** Chunk embeddings (kg-crawl similarity; co-occurrence when absent). */
  vectors?: ChunkVectors
  /** Entities that have their own page: crawl boundaries, marked for the writer. */
  pagedEntityIds?: Set<number>
  excludedTypes?: string[]
}

const MAX_CRAWL_FACTS = 60

const MAX_CONTEXT_ENTITIES = 80
const MAX_TWO_HOP_FACTS = 30

/** Assemble the context for one subject entity. */
export async function assembleContext(
  db: D1Database,
  graph: ScopeGraph,
  subjectId: number,
  opts: AssembleOptions = {},
): Promise<WikiContext> {
  const strategy = opts.strategy ?? DEFAULT_STRATEGY
  const budget = opts.budgetChars ?? DEFAULT_BUDGET_CHARS
  const subject = graph.entities.get(subjectId)
  if (!subject) throw new Error(`entity ${subjectId} is not in scope ${graph.scopeId}`)

  const oneHop = relationsOf(graph, subjectId)
  const neighbours = neighboursOf(graph, subjectId)
  const twoHop =
    strategy === 'kg-2hop'
      ? graph.relations.filter((r) => r.from !== subjectId && r.to !== subjectId && neighbours.has(r.from) && neighbours.has(r.to)).slice(0, MAX_TWO_HOP_FACTS)
      : []

  const crawl: CrawlResult | null =
    strategy === 'kg-crawl'
      ? await crawlGraph(graph, subjectId, { vectors: opts.vectors, boundaries: opts.pagedEntityIds, excludedTypes: opts.excludedTypes })
      : null
  const crawlRelations = crawl?.relations.slice(0, MAX_CRAWL_FACTS) ?? []

  // Candidate chunk ids, by role.
  const mentionChunks = unique(subject.mentions.map((m) => m.chunkId))
  const crawlChunks = unique(crawlRelations.flatMap((r) => r.evidence.flatMap((e) => e.chunkIds)))
  const factChunks = unique(oneHop.flatMap((r) => r.evidence.flatMap((e) => e.chunkIds)))
  const twoHopChunks = unique(twoHop.flatMap((r) => r.evidence.flatMap((e) => e.chunkIds)))
  const semanticChunks =
    strategy === 'semantic' && opts.retrieve
      ? (await opts.retrieve(semanticQuery(subject.label, subject.aliases.map((a) => a.text), subject.type), 50)).filter((id) => graph.chunks.has(id))
      : []
  const extra = (opts.extraChunkIds ?? []).filter((id) => graph.chunks.has(id))
  const texts = await loadChunks(db, [...mentionChunks, ...factChunks, ...twoHopChunks, ...semanticChunks, ...crawlChunks, ...extra])
  const len = (id: number) => texts.get(id)?.content.length ?? 0

  const picked = new Map<number, string>()
  let used = 0
  const take = (id: number, reason: string): boolean => {
    if (picked.has(id) || !texts.has(id)) return false
    if (used + len(id) > budget && picked.size > 0) return false
    picked.set(id, reason)
    used += len(id)
    return true
  }
  for (const id of extra) take(id, 'feedback')

  const docOf = (id: number) => graph.chunks.get(id)?.documentId ?? -1
  switch (strategy) {
    case 'mentions':
      for (const id of roundRobinByDocument(mentionChunks, docOf)) take(id, 'mention')
      break
    case 'semantic':
      for (const id of semanticChunks) take(id, 'semantic')
      break
    case 'kg-1hop':
    case 'kg-2hop': {
      const factBudget = strategy === 'kg-2hop' ? budget * 0.7 : budget
      for (const id of evidenceOrder(oneHop)) {
        if (used >= factBudget) break
        take(id, 'fact')
      }
      for (const id of evidenceOrder(twoHop)) take(id, 'fact')
      for (const id of roundRobinByDocument(mentionChunks, docOf)) take(id, 'mention')
      break
    }
    case 'kg-cover':
    case 'agentic': // the agentic writer starts from a kg-cover context (research.ts adds to it)
      for (const id of greedyCover(subject.mentions, oneHop, texts, docOf, budget - used)) take(id, 'cover')
      break
    case 'kg-crawl': {
      // First appearance and one mention per document, then evidence by crawl score per character.
      if (subject.mentions[0]) take(subject.mentions[0].chunkId, 'mention')
      const seenDocs = new Set<number>()
      for (const m of subject.mentions) if (!seenDocs.has(m.documentId) && seenDocs.add(m.documentId)) take(m.chunkId, 'mention')
      const score = new Map<number, number>()
      for (const r of crawlRelations) {
        const chunks = unique([...r.evidence].sort((a, b) => a.chunkIds.length - b.chunkIds.length).flatMap((e) => e.chunkIds)).slice(0, 2)
        for (const c of chunks) score.set(c, (score.get(c) ?? 0) + r.score)
      }
      for (const c of mentionChunks) score.set(c, (score.get(c) ?? 0) + 0.05)
      for (const [id] of [...score].sort((a, b) => b[1] / (len(b[0]) + 80) - a[1] / (len(a[0]) + 80))) take(id, 'crawl')
      break
    }
  }

  // Entities: subject, neighbours (graph strategies), then whoever the passages mention.
  const pickedIds = new Set(picked.keys())
  const mentionedIn = new Map<number, number>()
  for (const e of graph.entities.values()) {
    const n = e.mentions.filter((m) => pickedIds.has(m.chunkId)).length
    if (n > 0) mentionedIn.set(e.id, n)
  }
  const graphStrategy = strategy.startsWith('kg-') || strategy === 'agentic'
  const tie = new Map<number, number>()
  for (const r of oneHop) {
    const other = r.from === subjectId ? r.to : r.from
    tie.set(other, (tie.get(other) ?? 0) + r.evidence.length)
  }
  const entityIds = unique([
    subjectId,
    // Neighbours by how much evidence ties them to the subject.
    ...(crawl
      ? [...crawl.nodes.values()].sort((a, b) => b.priority - a.priority).map((n) => n.id)
      : graphStrategy
        ? [...neighbours].sort((a, b) => (tie.get(b) ?? 0) - (tie.get(a) ?? 0) || a - b)
        : []),
    ...[...mentionedIn].sort((a, b) => b[1] - a[1]).map(([id]) => id),
  ]).slice(0, MAX_CONTEXT_ENTITIES)
  const inContext = new Set(entityIds)
  const entities: ContextEntity[] = entityIds.map((id) => {
    const e = graph.entities.get(id)!
    return {
      id,
      label: e.label,
      type: e.type,
      preferredTranslation: e.preferredTranslation,
      aliases: e.aliases.slice(0, 6).map((a) => a.text),
      mentions: e.mentions.length,
      ...(id !== subjectId && opts.pagedEntityIds?.has(id) ? { hasPage: true } : {}),
    }
  })

  // Passages in reading order.
  const rank = (id: number) => graph.docRank.get(docOf(id)) ?? Infinity
  const ordered = [...pickedIds].sort((a, b) => rank(a) - rank(b) || texts.get(a)!.order - texts.get(b)!.order)
  const passageIdOf = new Map(ordered.map((id, i) => [id, `E${i + 1}`]))
  const relevantRelations = graph.relations.filter((r) => inContext.has(r.from) && inContext.has(r.to))
  const passages: ContextPassage[] = ordered.map((chunkId) => {
    const t = texts.get(chunkId)!
    return {
      id: passageIdOf.get(chunkId)!,
      chunkId,
      documentId: t.documentId,
      documentTitle: graph.documents.get(t.documentId)?.title ?? `Document ${t.documentId}`,
      chunkOrder: t.order,
      text: t.content,
      highlights: highlightsIn(graph, entityIds, chunkId, t.content),
      quotes: quotesIn(relevantRelations, chunkId, t.content),
      factKeys: relevantRelations.filter((r) => r.evidence.some((e) => e.chunkIds.includes(chunkId))).map((r) => r.key),
      reason: picked.get(chunkId)!,
    }
  })

  const toFact = (r: WikiRelation, hop: 1 | 2): ContextFact => ({
    key: r.key,
    from: r.from,
    to: r.to,
    edgeType: r.edgeType,
    explanations: unique(r.evidence.map((e) => e.explanation?.trim()).filter((x): x is string => !!x)).slice(0, 3),
    evidenceCount: r.evidence.length,
    passageIds: unique(r.evidence.flatMap((e) => e.chunkIds).map((id) => passageIdOf.get(id)).filter((x): x is string => !!x)),
    hop,
  })
  const shownRelations: Array<[WikiRelation, 1 | 2]> = crawl
    ? crawlRelations.map((r) => [r, r.from === subjectId || r.to === subjectId ? 1 : 2])
    : [...oneHop.map((r): [WikiRelation, 1 | 2] => [r, 1]), ...twoHop.map((r): [WikiRelation, 1 | 2] => [r, 2])]
  const facts = graphStrategy ? shownRelations.map(([r, hop]) => toFact(r, hop)).filter((f) => inContext.has(f.from) && inContext.has(f.to)) : []

  const coveredDocs = new Set(subject.mentions.filter((m) => pickedIds.has(m.chunkId)).map((m) => m.documentId))
  const coveredFacts = oneHop.filter((r) => r.evidence.some((e) => e.chunkIds.some((id) => pickedIds.has(id)))).length
  return {
    strategy,
    subjectId,
    entities,
    facts,
    passages,
    notes: opts.notes ?? [],
    subjectFactKeys: oneHop.map((r) => r.key),
    ...(crawl
      ? { crawl: [...crawl.nodes.values()].map((n) => ({ id: n.id, priority: +n.priority.toFixed(4), depth: n.depth, similarity: +n.similarity.toFixed(3), expanded: n.expanded })) }
      : {}),
    stats: {
      chars: used,
      budgetChars: budget,
      subjectMentions: subject.mentions.length,
      subjectDocuments: subject.documentIds.length,
      coveredDocuments: coveredDocs.size,
      oneHopFacts: oneHop.length,
      coveredOneHopFacts: coveredFacts,
    },
  }
}

export function semanticQuery(label: string, aliases: string[], type: string): string {
  return `${label}（${unique([label, ...aliases]).slice(0, 5).join('、')}）${type}`
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)]
}

/** Chunk ids interleaved across documents: first of each document, then second of each… */
export function roundRobinByDocument(chunkIds: number[], docOf: (id: number) => number): number[] {
  const byDoc = new Map<number, number[]>()
  for (const id of chunkIds) {
    const d = docOf(id)
    let l = byDoc.get(d)
    if (!l) byDoc.set(d, (l = []))
    l.push(id)
  }
  const lists = [...byDoc.values()]
  const out: number[] = []
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i])
  return out
}

/**
 * Evidence chunks of relations, most-evidenced relation first: one chunk per
 * relation in a first pass (preferring a chunk where both mentions co-occur),
 * then second evidence chunks, and so on.
 */
export function evidenceOrder(relations: WikiRelation[]): number[] {
  const perRelation = relations.map((r) =>
    unique(
      [...r.evidence].sort((a, b) => a.chunkIds.length - b.chunkIds.length).flatMap((e) => e.chunkIds),
    ),
  )
  const out: number[] = []
  for (let i = 0; perRelation.some((l) => i < l.length); i++) for (const l of perRelation) if (i < l.length) out.push(l[i])
  return unique(out)
}

/**
 * Greedy weighted set cover. Units: each document the subject appears in (w 2),
 * the subject's first appearance (w 2), each 1-hop fact (w 1 + ln evidence).
 * A unit's value halves with every chunk already covering it, so important
 * facts get a second piece of evidence before trivia gets its first. Picks the
 * chunk with the best value per character until the budget or value runs out.
 */
export function greedyCover(
  mentions: Array<{ chunkId: number; documentId: number }>,
  relations: WikiRelation[],
  texts: Map<number, ChunkText>,
  docOf: (id: number) => number,
  budget: number,
): number[] {
  const units = new Map<number, Array<{ unit: string; w: number }>>()
  const add = (chunkId: number, unit: string, w: number) => {
    if (!texts.has(chunkId)) return
    let l = units.get(chunkId)
    if (!l) units.set(chunkId, (l = []))
    if (!l.some((u) => u.unit === unit)) l.push({ unit, w })
  }
  if (mentions[0]) add(mentions[0].chunkId, 'first', 2)
  for (const m of mentions) add(m.chunkId, `doc:${m.documentId}`, 2)
  for (const m of mentions) add(m.chunkId, `mention:${m.chunkId}`, 0.25)
  for (const r of relations) {
    const w = 1 + Math.log(r.evidence.length)
    for (const e of r.evidence) for (const c of e.chunkIds) add(c, `fact:${r.key}`, w)
  }
  const covered = new Map<string, number>()
  const out: number[] = []
  let used = 0
  const remaining = new Set(units.keys())
  while (remaining.size > 0) {
    let best: number | null = null
    let bestScore = 0
    for (const id of remaining) {
      const cost = (texts.get(id)?.content.length ?? 0) + 80
      if (used + cost - 80 > budget) continue
      const value = units.get(id)!.reduce((s, u) => s + u.w * 0.5 ** (covered.get(u.unit) ?? 0), 0)
      const score = value / cost
      if (score > bestScore || (score === bestScore && best !== null && docOf(id) < docOf(best))) {
        best = id
        bestScore = score
      }
    }
    if (best === null || bestScore * 300 < 0.05) break
    remaining.delete(best)
    out.push(best)
    used += texts.get(best)!.content.length
    for (const u of units.get(best)!) covered.set(u.unit, (covered.get(u.unit) ?? 0) + 1)
  }
  return out
}

function highlightsIn(graph: ScopeGraph, entityIds: number[], chunkId: number, text: string): Array<Span & { entityId: number }> {
  const out: Array<Span & { entityId: number }> = []
  for (const id of entityIds) {
    for (const m of graph.entities.get(id)!.mentions) {
      if (m.chunkId !== chunkId) continue
      let start = m.start ?? -1
      let end = m.end ?? -1
      if (start < 0 || text.slice(start, end) !== m.text) {
        start = text.indexOf(m.text)
        end = start + m.text.length
      }
      if (start >= 0) out.push({ start, end, entityId: id })
    }
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Locate a relation's evidence quotes ("a...b" pieces) in the chunk text. */
export function locateQuote(text: string, quote: string): Span[] {
  const pieces = quote
    .split(/\.{2,}|…+|⋯+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2)
  const out: Span[] = []
  for (const p of pieces) {
    const i = text.indexOf(p)
    if (i >= 0) out.push({ start: i, end: i + p.length })
  }
  return out
}

function quotesIn(relations: WikiRelation[], chunkId: number, text: string): Array<Span & { factKey: string }> {
  const out: Array<Span & { factKey: string }> = []
  for (const r of relations) {
    for (const e of r.evidence) {
      if (!e.chunkIds.includes(chunkId) || !e.explanation) continue
      for (const s of locateQuote(text, e.explanation)) {
        if (!out.some((q) => q.factKey === r.key && q.start === s.start)) out.push({ ...s, factKey: r.key })
      }
    }
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * Passages for arbitrary chunks (infobox evidence, inspector lookups outside a
 * revision's context): text with highlights for the focus entities and every
 * evidence quote of relations between them.
 */
export async function describePassages(
  db: D1Database,
  graph: ScopeGraph,
  chunkIds: number[],
  focusEntityIds: number[],
): Promise<Array<Omit<ContextPassage, 'id' | 'reason'>>> {
  const ids = chunkIds.filter((id) => graph.chunks.has(id))
  const texts = await loadChunks(db, ids)
  const focus = focusEntityIds.filter((id) => graph.entities.has(id))
  const focusSet = new Set(focus)
  const relations = graph.relations.filter((r) => focusSet.has(r.from) || focusSet.has(r.to))
  return ids
    .filter((id) => texts.has(id))
    .map((chunkId) => {
      const t = texts.get(chunkId)!
      return {
        chunkId,
        documentId: t.documentId,
        documentTitle: graph.documents.get(t.documentId)?.title ?? `Document ${t.documentId}`,
        chunkOrder: t.order,
        text: t.content,
        highlights: highlightsIn(graph, focus, chunkId, t.content),
        quotes: quotesIn(relations, chunkId, t.content),
        factKeys: relations.filter((r) => r.evidence.some((e) => e.chunkIds.includes(chunkId))).map((r) => r.key),
      }
    })
}
