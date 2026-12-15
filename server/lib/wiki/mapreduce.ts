/**
 * Map-reduce context (benchmarked in eval/wiki; not yet a product strategy):
 * for each document the subject appears in, one call turns that document's
 * subject passages (mention chunks + 1-hop fact evidence, up to a per-document
 * budget) into cited research notes; the article is then written from the notes
 * alone. Citations in the notes point at globally numbered passages, so the
 * article's citations stay verifiable against source text.
 *
 * Trades one extra call per document for seeing far more of the text than a
 * single 9k-character context: the way to scale to subjects with thousands of
 * mentions, and the natural unit for incremental updates (re-note only
 * documents that changed).
 */
import { addUsage, EMPTY_USAGE, type ChatUsage, type LlmClient } from '../extraction/llm'
import { assembleContext, type WikiContext } from './context'
import { relationsOf, type ScopeGraph } from './graph'
import { WIKI_MODEL } from './generate'

export const MAP_DOC_BUDGET = 6000

export interface MapReduceContext {
  context: WikiContext
  /** Notes per document, with [E#] citations into context.passages. */
  digest: string
  usage: ChatUsage
}

const MAP_SYSTEM = `You take research notes for an encyclopedic article. From the numbered source passages of ONE document, write concise bullet-point notes about the subject only: who/what it is, what it does, relationships, places, events, abilities, in the document's order.
Every bullet ends with the passage ids that support it, e.g. "- Joined the sect as an outer disciple [E3][E5]". No outside knowledge; skip passages that say nothing about the subject. English notes; keep Chinese names in Chinese.`

export async function assembleMapReduce(
  db: D1Database,
  graph: ScopeGraph,
  subjectId: number,
  client: LlmClient,
  opts: { model?: string; perDocBudget?: number } = {},
): Promise<MapReduceContext> {
  const subject = graph.entities.get(subjectId)
  if (!subject) throw new Error(`entity ${subjectId} is not in scope ${graph.scopeId}`)
  // One context over everything relevant (mentions + fact evidence), numbered once.
  const factChunks = relationsOf(graph, subjectId).flatMap((r) => r.evidence.flatMap((e) => e.chunkIds))
  const all = await assembleContext(db, graph, subjectId, {
    strategy: 'kg-1hop',
    budgetChars: (opts.perDocBudget ?? MAP_DOC_BUDGET) * Math.max(1, subject.documentIds.length),
    extraChunkIds: [...new Set([...subject.mentions.map((m) => m.chunkId), ...factChunks])],
  })
  let usage = EMPTY_USAGE
  const parts: string[] = []
  for (const docId of subject.documentIds) {
    let used = 0
    const passages = all.passages.filter((p) => p.documentId === docId && (used += p.text.length) <= (opts.perDocBudget ?? MAP_DOC_BUDGET))
    if (passages.length === 0) continue
    const title = passages[0].documentTitle
    const res = await client.chat({
      model: opts.model ?? WIKI_MODEL,
      json: false,
      temperature: 0.2,
      maxCompletionTokens: 900,
      messages: [
        { role: 'system', content: MAP_SYSTEM },
        {
          role: 'user',
          content: `SUBJECT: ${subject.label} (${subject.type}); also called ${subject.aliases.slice(0, 5).map((a) => a.text).join(', ')}\nDOCUMENT: 《${title}》\n\nPASSAGES:\n${passages.map((p) => `[${p.id}] ${p.text.trim()}`).join('\n\n')}`,
        },
      ],
    })
    usage = addUsage(usage, res.usage)
    if (res.content?.trim()) parts.push(`### 《${title}》\n${res.content.trim()}`)
  }
  return { context: all, digest: parts.join('\n\n'), usage }
}
