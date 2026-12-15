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

export const STRATEGIES = ['mentions', 'semantic', 'kg-1hop', 'kg-2hop', 'kg-cover'] as const
export type ContextStrategy = (typeof STRATEGIES)[number]
export const DEFAULT_STRATEGY: ContextStrategy = 'kg-cover'
export const DEFAULT_BUDGET_CHARS = 9000

export interface ContextEntity {
  id: number
  label: string
  type: string
  preferredTranslation: string | null
  aliases: string[]
  mentions: number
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
  feedbackId: number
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

export interface AssembleOptions {
  strategy?: ContextStrategy
  budgetChars?: number
  /** Ranked chunk ids for a free-text query (semantic strategy). */
  retrieve?: (query: string, topK: number) => Promise<number[]>
  /** Chunks that must be included first (e.g. found from feedback terms). */
  extraChunkIds?: number[]
  notes?: EditorNote[]
}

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

  // Candidate chunk ids, by role.
  const mentionChunks = unique(subject.mentions.map((m) => m.chunkId))
  const factChunks = unique(oneHop.flatMap((r) => r.evidence.flatMap((e) => e.chunkIds)))
  const twoHopChunks = unique(twoHop.flatMap((r) => r.evidence.flatMap((e) => e.chunkIds)))
  const semanticChunks =
    strategy === 'semantic' && opts.retrieve
      ? (await opts.retrieve(semanticQuery(subject.label, subject.aliases.map((a) => a.text), subject.type), 50)).filter((id) => graph.chunks.has(id))
      : []
  const extra = (opts.extraChunkIds ?? []).filter((id) => graph.chunks.has(id))
  const texts = await loadChunks(db, [...mentionChunks, ...factChunks, ...twoHopChunks, ...semanticChunks, ...extra])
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
      for (const id of greedyCover(subject.mentions, oneHop, texts, docOf, budget - used)) take(id, 'cover')
      break
  }

  // Entities: subject, neighbours (graph strategies), then whoever the passages mention.
  const pickedIds = new Set(picked.keys())
  const mentionedIn = new Map<number, number>()
  for (const e of graph.entities.values()) {
    const n = e.mentions.filter((m) => pickedIds.has(m.chunkId)).length
    if (n > 0) mentionedIn.set(e.id, n)
  }
  const graphStrategy = strategy.startsWith('kg-')
  const tie = new Map<number, number>()
  for (const r of oneHop) {
    const other = r.from === subjectId ? r.to : r.from
    tie.set(other, (tie.get(other) ?? 0) + r.evidence.length)
  }
  const entityIds = unique([
    subjectId,
    // Neighbours by how much evidence ties them to the subject.
    ...(graphStrategy ? [...neighbours].sort((a, b) => (tie.get(b) ?? 0) - (tie.get(a) ?? 0) || a - b) : []),
    ...[...mentionedIn].sort((a, b) => b[1] - a[1]).map(([id]) => id),
  ]).slice(0, MAX_CONTEXT_ENTITIES)
  const inContext = new Set(entityIds)
  const entities: ContextEntity[] = entityIds.map((id) => {
    const e = graph.entities.get(id)!
    return { id, label: e.label, type: e.type, preferredTranslation: e.preferredTranslation, aliases: e.aliases.slice(0, 6).map((a) => a.text), mentions: e.mentions.length }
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
  const facts = graphStrategy ? [...oneHop.map((r) => toFact(r, 1)), ...twoHop.map((r) => toFact(r, 2))].filter((f) => inContext.has(f.from) && inContext.has(f.to)) : []

  const coveredDocs = new Set(subject.mentions.filter((m) => pickedIds.has(m.chunkId)).map((m) => m.documentId))
  const coveredFacts = oneHop.filter((r) => r.evidence.some((e) => e.chunkIds.some((id) => pickedIds.has(id)))).length
  return {
    strategy,
    subjectId,
    entities,
    facts,
    passages,
    notes: opts.notes ?? [],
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
