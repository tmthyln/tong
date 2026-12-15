/**
 * The wiki's view of a knowledge scope's graph: "wiki entities" (scope entities
 * and the scope documents' unpromoted document entities, consolidated) and
 * relations lifted from chunk-scope relationships through the parent chain
 * (mention → document entity → scope entity), keeping every evidence row.
 *
 * Why lift instead of reading scope-scope relationships: those exist only when
 * both endpoints were promoted, and carry no chunk pointer. Chunk relationships
 * have mention endpoints (chunk id + offsets) and a near-verbatim evidence quote.
 *
 * Consolidation: same-type entities with an identical label are merged. The
 * resolution pipeline should already have done this, but re-running coreference
 * leaves fresh unpromoted copies (and the orphan trigger deletes their scope
 * parent), after which scope promotion's exact-alias rule sees several copies of
 * the same name and calls it ambiguous. Merging by exact label + type is the
 * conservative subset of that rule and keeps one page per name.
 */

export interface WikiDocument {
  id: number
  title: string
  sortIndex: number | null
}

export interface WikiMention {
  id: number
  chunkId: number
  documentId: number
  chunkOrder: number
  start: number | null
  end: number | null
  text: string
}

export interface WikiEntity {
  /** Representative id: the scope entity when there is one, else the smallest document entity id. */
  id: number
  label: string
  type: string
  preferredTranslation: string | null
  /** Surface forms of the mentions, most frequent first. */
  aliases: Array<{ text: string; count: number }>
  /** Every underlying extracted_entity id (scope + document level). */
  memberIds: number[]
  documentIds: number[]
  /** In reading order (document sort, chunk order, offset). */
  mentions: WikiMention[]
}

export interface RelationEvidence {
  relationshipId: number
  documentId: number
  /** Chunk(s) of the two mentions the relationship was anchored on. */
  chunkIds: number[]
  explanation: string | null
  fromMentionId: number
  toMentionId: number
}

export interface WikiRelation {
  /** Content-addressed: `rel:<from label>|<edge>|<to label>` (see staleness). */
  key: string
  from: number
  to: number
  edgeType: string
  evidence: RelationEvidence[]
}

export interface ScopeGraph {
  scopeId: number
  documents: Map<number, WikiDocument>
  entities: Map<number, WikiEntity>
  relations: WikiRelation[]
  /** Any member/mention id → representative wiki entity id. */
  ownerOf: Map<number, number>
  /** chunk id → { documentId, order } for every chunk of the scope's documents. */
  chunks: Map<number, { documentId: number; order: number }>
  /** Document id → rank in reading order (sort_index, then upload order). Titles don't sort: 第二章 < 第一章 by collation. */
  docRank: Map<number, number>
}

export const relationKey = (fromLabel: string, edgeType: string, toLabel: string) => `rel:${fromLabel}|${edgeType}|${toLabel}`
export const entityKey = (type: string, label: string) => `ent:${type}:${label}`

class UnionFind {
  private parent = new Map<number, number>()
  find(x: number): number {
    let p = this.parent.get(x) ?? x
    if (p !== x) {
      p = this.find(p)
      this.parent.set(x, p)
    }
    return p
  }
  union(a: number, b: number) {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent.set(rb, ra)
  }
}

interface EntityRow {
  id: number
  label: string | null
  entity_type: string
  preferred_translation: string | null
  parent_id: number | null
  source_document_id: number | null
  scope: string
}

/** Load and consolidate the wiki graph of one knowledge scope (its own documents only). */
export async function loadScopeGraph(db: D1Database, scopeId: number): Promise<ScopeGraph> {
  const [docRows, entityRows, mentionRows, relRows, chunkRows] = await Promise.all([
    db
      .prepare(`SELECT id, COALESCE(title, original_doc_filename) AS title, sort_index FROM document WHERE knowledge_scope_id = ?`)
      .bind(scopeId)
      .all<{ id: number; title: string; sort_index: number | null }>(),
    db
      .prepare(
        `SELECT e.id, e.label, e.entity_type, e.preferred_translation, e.parent_id, e.source_document_id, e.scope
         FROM extracted_entity e
         WHERE (e.scope = 'scope' AND e.knowledge_scope_id = ?)
            OR (e.scope = 'document' AND e.source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?))`,
      )
      .bind(scopeId, scopeId)
      .all<EntityRow>(),
    db
      .prepare(
        `SELECT c.id, c.parent_id, c.source_chunk_id, c.source_document_id, c.chunk_start_index, c.chunk_end_index,
                c.extracted_text, tc.chunk_order
         FROM extracted_entity c
         JOIN text_chunk tc ON tc.id = c.source_chunk_id
         WHERE c.scope = 'chunk' AND c.parent_id IS NOT NULL AND c.extracted_text IS NOT NULL
           AND c.source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?)`,
      )
      .bind(scopeId)
      .all<{
        id: number
        parent_id: number
        source_chunk_id: number
        source_document_id: number
        chunk_start_index: number | null
        chunk_end_index: number | null
        extracted_text: string
        chunk_order: number
      }>(),
    db
      .prepare(
        `SELECT r.id, r.from_entity_id, r.to_entity_id, r.edge_type, r.explanation, r.source_document_id
         FROM extracted_relationship r
         WHERE r.scope = 'chunk' AND r.source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?)`,
      )
      .bind(scopeId)
      .all<{ id: number; from_entity_id: number; to_entity_id: number; edge_type: string; explanation: string | null; source_document_id: number }>(),
    db
      .prepare(`SELECT id, source_document_id, chunk_order FROM text_chunk WHERE source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?)`)
      .bind(scopeId)
      .all<{ id: number; source_document_id: number; chunk_order: number }>(),
  ])

  const documents = new Map(docRows.results.map((d) => [d.id, { id: d.id, title: d.title, sortIndex: d.sort_index }]))
  const docRank = new Map(
    [...documents.values()]
      .sort((a, b) => (a.sortIndex ?? Infinity) - (b.sortIndex ?? Infinity) || a.id - b.id)
      .map((d, i) => [d.id, i]),
  )
  const chunks = new Map(chunkRows.results.map((c) => [c.id, { documentId: c.source_document_id, order: c.chunk_order }]))

  // 1. Union document entities with their scope parent; then same-type same-label groups.
  const rows = new Map(entityRows.results.map((r) => [r.id, r]))
  const uf = new UnionFind()
  const byName = new Map<string, number>()
  for (const r of entityRows.results) {
    if (r.scope === 'document' && r.parent_id !== null && rows.has(r.parent_id)) uf.union(r.parent_id, r.id)
  }
  for (const r of entityRows.results) {
    if (!r.label) continue
    const k = `${r.entity_type}\t${r.label}`
    const first = byName.get(k)
    if (first === undefined) byName.set(k, r.id)
    else uf.union(first, r.id)
  }

  // 2. Groups → representative: a scope entity if any, else the smallest id.
  const groups = new Map<number, EntityRow[]>()
  for (const r of entityRows.results) {
    const root = uf.find(r.id)
    let g = groups.get(root)
    if (!g) groups.set(root, (g = []))
    g.push(r)
  }

  const ownerOf = new Map<number, number>()
  const entities = new Map<number, WikiEntity>()
  for (const members of groups.values()) {
    const scopeMembers = members.filter((m) => m.scope === 'scope').sort((a, b) => a.id - b.id)
    const rep = scopeMembers[0] ?? [...members].sort((a, b) => a.id - b.id)[0]
    const labelled = members.filter((m) => m.label)
    if (labelled.length === 0) continue
    const id = rep.id
    for (const m of members) ownerOf.set(m.id, id)
    entities.set(id, {
      id,
      label: rep.label ?? labelled[0].label!,
      type: rep.entity_type,
      preferredTranslation: rep.preferred_translation ?? mostCommon(members.map((m) => m.preferred_translation)),
      aliases: [],
      memberIds: members.map((m) => m.id).sort((a, b) => a - b),
      documentIds: [],
      mentions: [],
    })
  }

  // 3. Mentions.
  for (const m of mentionRows.results) {
    const owner = ownerOf.get(m.parent_id)
    if (owner === undefined) continue
    ownerOf.set(m.id, owner)
    entities.get(owner)!.mentions.push({
      id: m.id,
      chunkId: m.source_chunk_id,
      documentId: m.source_document_id,
      chunkOrder: m.chunk_order,
      start: m.chunk_start_index,
      end: m.chunk_end_index,
      text: m.extracted_text,
    })
  }
  const rank = (docId: number) => docRank.get(docId) ?? Infinity
  for (const e of entities.values()) {
    e.mentions.sort((a, b) => rank(a.documentId) - rank(b.documentId) || a.chunkOrder - b.chunkOrder || (a.start ?? 0) - (b.start ?? 0))
    const counts = new Map<string, number>()
    for (const m of e.mentions) counts.set(m.text, (counts.get(m.text) ?? 0) + 1)
    e.aliases = [...counts].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    e.documentIds = [...new Set(e.mentions.map((m) => m.documentId))].sort((a, b) => rank(a) - rank(b))
  }
  // Entities with no surviving mentions (e.g. a scope entity whose members lost
  // their chunks) carry nothing citable; drop them.
  for (const [id, e] of entities) if (e.mentions.length === 0) entities.delete(id)

  // 4. Lift chunk relationships.
  const mentionById = new Map(mentionRows.results.map((m) => [m.id, m]))
  const byKey = new Map<string, WikiRelation>()
  for (const r of relRows.results) {
    const from = ownerOf.get(r.from_entity_id)
    const to = ownerOf.get(r.to_entity_id)
    if (from === undefined || to === undefined || from === to) continue
    const fe = entities.get(from)
    const te = entities.get(to)
    if (!fe || !te) continue
    const key = relationKey(fe.label, r.edge_type, te.label)
    let rel = byKey.get(key)
    if (!rel) byKey.set(key, (rel = { key, from, to, edgeType: r.edge_type, evidence: [] }))
    const chunkIds = [mentionById.get(r.from_entity_id)?.source_chunk_id, mentionById.get(r.to_entity_id)?.source_chunk_id].filter(
      (x): x is number => x !== undefined,
    )
    rel.evidence.push({
      relationshipId: r.id,
      documentId: r.source_document_id,
      chunkIds: [...new Set(chunkIds)],
      explanation: r.explanation,
      fromMentionId: r.from_entity_id,
      toMentionId: r.to_entity_id,
    })
  }
  const relations = [...byKey.values()].sort((a, b) => b.evidence.length - a.evidence.length || a.key.localeCompare(b.key))

  return { scopeId, documents, entities, relations, ownerOf, chunks, docRank }
}

function mostCommon(values: Array<string | null>): string | null {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: string | null = null
  let n = 0
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c]
  return best
}

/** Relations touching an entity, split by direction. */
export function relationsOf(graph: ScopeGraph, entityId: number): WikiRelation[] {
  return graph.relations.filter((r) => r.from === entityId || r.to === entityId)
}

/** Distinct neighbour ids over lifted relations. */
export function neighboursOf(graph: ScopeGraph, entityId: number): Set<number> {
  const out = new Set<number>()
  for (const r of graph.relations) {
    if (r.from === entityId) out.add(r.to)
    else if (r.to === entityId) out.add(r.from)
  }
  return out
}

/**
 * Re-bind a page to the graph after entity ids churned: the stored id if it is
 * still a representative or member, else the same-type entity sharing the most
 * aliases (label counts as an alias), else any type with a unique best overlap.
 */
export function resolvePageEntity(
  graph: ScopeGraph,
  page: { entityId: number | null; label: string; type: string; aliases: string[] },
): WikiEntity | null {
  if (page.entityId !== null) {
    const owner = graph.ownerOf.get(page.entityId)
    if (owner !== undefined && graph.entities.has(owner)) {
      const e = graph.entities.get(owner)!
      // Guard against id reuse by a different entity: require a shared name.
      const names = new Set([e.label, ...e.aliases.map((a) => a.text)])
      if (names.has(page.label) || page.aliases.some((a) => names.has(a))) return e
    }
  }
  const want = new Set([page.label, ...page.aliases])
  let best: { e: WikiEntity; score: number; sameType: boolean } | null = null
  let tie = false
  for (const e of graph.entities.values()) {
    const names = [e.label, ...e.aliases.map((a) => a.text)]
    const score = names.filter((n) => want.has(n)).length + (e.label === page.label ? 2 : 0)
    if (score === 0) continue
    const sameType = e.type === page.type
    const better = !best || (sameType && !best.sameType) || (sameType === best.sameType && score > best.score)
    if (better) {
      best = { e, score, sameType }
      tie = false
    } else if (best && sameType === best.sameType && score === best.score) tie = true
  }
  return best && !tie ? best.e : null
}

export interface ChunkText {
  id: number
  documentId: number
  order: number
  content: string
}

/** Chunk contents by id (D1's 100-parameter cap → batches of 90). */
export async function loadChunks(db: D1Database, ids: number[]): Promise<Map<number, ChunkText>> {
  const out = new Map<number, ChunkText>()
  const unique = [...new Set(ids)]
  for (let i = 0; i < unique.length; i += 90) {
    const batch = unique.slice(i, i + 90)
    const rows = await db
      .prepare(`SELECT id, source_document_id, chunk_order, content FROM text_chunk WHERE id IN (${batch.map(() => '?').join(', ')})`)
      .bind(...batch)
      .all<{ id: number; source_document_id: number; chunk_order: number; content: string }>()
    for (const r of rows.results) out.set(r.id, { id: r.id, documentId: r.source_document_id, order: r.chunk_order, content: r.content })
  }
  return out
}
