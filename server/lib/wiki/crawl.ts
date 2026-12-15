/**
 * Semantic graph crawl (spec §6.5): best-first expansion from the subject over
 * lifted relations. A node's priority is
 *
 *   parent priority × edge weight × similarity(subject, node) × DECAY
 *
 * with edge weight 1 − e^(−evidence/2) and similarity the cosine of mean
 * mention-chunk embeddings (or, without vectors, chunk co-occurrence with the
 * subject). So the crawl goes deep along directions that stay on topic and
 * stops after one hop in ones that drift. Entities with their own wiki page are
 * boundaries: visited, but not expanded unless they are very similar to the
 * subject, so a page doesn't swallow its neighbours' pages.
 */
import { relationsOf, type ScopeGraph, type WikiRelation } from './graph'

export const CRAWL_DECAY = 0.85
export const CRAWL_MAX_NODES = 30
export const BOUNDARY_SIMILARITY = 0.8

export interface CrawlNode {
  id: number
  priority: number
  depth: number
  similarity: number
  /** Its relations were followed (not a boundary, not cut off by the budget). */
  expanded: boolean
  via: number | null
}

export interface CrawlResult {
  nodes: Map<number, CrawlNode>
  /** Relations between visited nodes, by score (product of endpoint priorities × edge weight). */
  relations: Array<WikiRelation & { score: number }>
}

export const edgeWeight = (evidence: number) => 1 - Math.exp(-evidence / 2)

export function cosine(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

export function meanVector(vectors: number[][]): number[] | null {
  if (vectors.length === 0) return null
  const out = new Array<number>(vectors[0].length).fill(0)
  for (const v of vectors) for (let i = 0; i < v.length; i++) out[i] += v[i] / vectors.length
  return out
}

export type ChunkVectors = (chunkIds: number[]) => Promise<Map<number, number[]>>

/**
 * Similarity of every entity in `ids` to the subject. With chunk vectors:
 * cosine of mean mention vectors (≤ 8 mention chunks each), clamped at 0.
 * Without: co-occurrence, |shared chunks| / √(|A|·|B|), floored at 0.15 so
 * related-but-never-co-mentioned entities still get explored a little.
 */
export async function similarities(graph: ScopeGraph, subjectId: number, ids: number[], vectors?: ChunkVectors): Promise<Map<number, number>> {
  const chunksOf = (id: number) => [...new Set(graph.entities.get(id)?.mentions.map((m) => m.chunkId) ?? [])]
  const out = new Map<number, number>()
  if (vectors) {
    const want = [subjectId, ...ids]
    const sample = new Map(want.map((id) => [id, chunksOf(id).slice(0, 8)]))
    const vecs = await vectors([...new Set([...sample.values()].flat())])
    const mean = (id: number) => meanVector((sample.get(id) ?? []).map((c) => vecs.get(c)).filter((v): v is number[] => !!v))
    const s = mean(subjectId)
    if (s) {
      for (const id of ids) {
        const m = mean(id)
        out.set(id, m ? Math.max(0, cosine(s, m)) : 0.15)
      }
      return out
    }
  }
  const subj = new Set(chunksOf(subjectId))
  for (const id of ids) {
    const c = chunksOf(id)
    const shared = c.filter((x) => subj.has(x)).length
    out.set(id, Math.max(0.15, c.length && subj.size ? shared / Math.sqrt(c.length * subj.size) : 0))
  }
  return out
}

export async function crawlGraph(
  graph: ScopeGraph,
  subjectId: number,
  opts: { vectors?: ChunkVectors; boundaries?: Set<number>; excludedTypes?: string[]; maxNodes?: number } = {},
): Promise<CrawlResult> {
  const excluded = new Set(opts.excludedTypes ?? [])
  const maxNodes = opts.maxNodes ?? CRAWL_MAX_NODES
  const sims = new Map<number, number>([[subjectId, 1]])
  const nodes = new Map<number, CrawlNode>()
  const frontier = new Map<number, CrawlNode>([[subjectId, { id: subjectId, priority: 1, depth: 0, similarity: 1, expanded: false, via: null }]])

  while (frontier.size > 0 && nodes.size < maxNodes) {
    // Pop the best frontier node.
    let best: CrawlNode | null = null
    for (const n of frontier.values()) if (!best || n.priority > best.priority) best = n
    frontier.delete(best!.id)
    const node = best!
    if (node.priority < 0.001) break
    const boundary = node.id !== subjectId && !!opts.boundaries?.has(node.id) && node.similarity < BOUNDARY_SIMILARITY
    node.expanded = !boundary
    nodes.set(node.id, node)
    if (boundary) continue

    const rels = relationsOf(graph, node.id)
    const neighbours = [...new Set(rels.map((r) => (r.from === node.id ? r.to : r.from)))].filter(
      (id) => !nodes.has(id) && !excluded.has(graph.entities.get(id)?.type ?? ''),
    )
    const unknown = neighbours.filter((id) => !sims.has(id))
    if (unknown.length) for (const [id, s] of await similarities(graph, subjectId, unknown, opts.vectors)) sims.set(id, s)
    for (const id of neighbours) {
      const evidence = rels.filter((r) => r.from === id || r.to === id).reduce((n, r) => n + r.evidence.length, 0)
      const similarity = sims.get(id) ?? 0
      const priority = node.priority * edgeWeight(evidence) * similarity * CRAWL_DECAY
      const cur = frontier.get(id)
      if (!cur || priority > cur.priority) frontier.set(id, { id, priority, depth: node.depth + 1, similarity, expanded: false, via: node.id })
    }
  }

  const relations = graph.relations
    .filter((r) => nodes.has(r.from) && nodes.has(r.to) && (nodes.get(r.from)!.expanded || nodes.get(r.to)!.expanded))
    .map((r) => ({ ...r, score: nodes.get(r.from)!.priority * nodes.get(r.to)!.priority * edgeWeight(r.evidence.length) }))
    .sort((a, b) => b.score - a.score)
  return { nodes, relations }
}
