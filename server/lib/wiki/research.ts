/**
 * Agentic research (spec §6.5): before writing, the writer reviews a small
 * starting context and asks for more, up to MAX_ROUNDS rounds of ≤ 4 requests:
 *
 *   search_text {term}            substring search over the scope's chunks (subject co-mentions first)
 *   search_semantic {query}       embedding search (needs a retriever)
 *   crawl {entity, edge?}         an entity's relations and their evidence passages
 *   entity {label}                names, mention count and documents (a note, no passages)
 *
 * A JSON action protocol rather than native tool calling, so any Workers AI
 * chat model can drive it. Every answer appends passages under new E-ids; the
 * whole trail is kept in the context (`research`) and shown on the page.
 */
import { extractJsonObject } from '../llm-utils'
import { addUsage, EMPTY_USAGE, type ChatUsage, type LlmClient } from '../extraction/llm'
import { describePassages, type ContextEntity, type ContextFact, type WikiContext } from './context'
import { relationsOf, type ScopeGraph } from './graph'
import { WIKI_MODEL } from './generate'

export const MAX_ROUNDS = 3
export const MAX_REQUESTS = 4
export const RESEARCH_MAX_CHARS = 14000
const PER_REQUEST = 4

export const RESEARCH_TOOLS = ['search_text', 'search_semantic', 'crawl', 'entity'] as const
export type ResearchTool = (typeof RESEARCH_TOOLS)[number]
type Tool = ResearchTool
interface Request {
  tool: Tool
  args: Record<string, string>
  reason?: string
}

const TOOL_LINES: Record<Tool, string> = {
  search_text: '- {"tool":"search_text","args":{"term":"<Chinese word or name>"}}: passages containing the exact text',
  search_semantic: '- {"tool":"search_semantic","args":{"query":"<description>"}}: passages about a topic',
  crawl: '- {"tool":"crawl","args":{"entity":"<label>","edge":"<EDGE_TYPE, optional>"}}: an entity\'s relations with evidence passages',
  entity: '- {"tool":"entity","args":{"label":"<label>"}}: an entity\'s names, mentions and documents',
}

/** The research system prompt, listing only the tools on offer (ablations). */
export function researchSystemPrompt(tools: readonly Tool[] = RESEARCH_TOOLS): string {
  return `You are researching a wiki article about one subject in a collection of Chinese texts, before writing it. You see the passages gathered so far (shortened) and the knowledge-graph facts about the subject. Ask for what is missing: periods of the subject's story with no passage, important relations without evidence, names you cannot place.

Tools:
${RESEARCH_TOOLS.filter((t) => tools.includes(t)).map((t) => TOOL_LINES[t]).join('\n')}

Answer with JSON only: {"requests":[{"tool":"…","args":{…},"reason":"why"}],"done":false}. At most ${MAX_REQUESTS} requests. When the passages cover the subject well, answer {"requests":[],"done":true}.`
}

export interface ResearchResult {
  context: WikiContext
  usage: ChatUsage
}

export function parseRequests(content: string | null, allowed: readonly Tool[] = RESEARCH_TOOLS): { requests: Request[]; done: boolean } {
  if (!content) return { requests: [], done: true }
  try {
    const raw = JSON.parse(extractJsonObject(content)) as { requests?: unknown; done?: unknown }
    const tools = new Set<Tool>(allowed)
    const requests = (Array.isArray(raw.requests) ? raw.requests : [])
      .map((r) => r as { tool?: unknown; args?: unknown; reason?: unknown })
      .filter((r) => tools.has(r.tool as Tool) && r.args && typeof r.args === 'object')
      .slice(0, MAX_REQUESTS)
      .map((r) => ({
        tool: r.tool as Tool,
        args: Object.fromEntries(Object.entries(r.args as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '').slice(0, 80)])),
        reason: r.reason ? String(r.reason).slice(0, 200) : undefined,
      }))
    return { requests, done: raw.done === true || requests.length === 0 }
  } catch {
    return { requests: [], done: true }
  }
}

function researchPrompt(context: WikiContext, graph: ScopeGraph): string {
  const subject = context.entities.find((e) => e.id === context.subjectId)!
  const label = (id: number) => graph.entities.get(id)?.label ?? String(id)
  const covered = new Set(context.passages.flatMap((p) => p.factKeys))
  const facts = relationsOf(graph, context.subjectId)
    .slice(0, 40)
    .map((r) => `- ${label(r.from)} —${r.edgeType}→ ${label(r.to)} (${r.evidence.length} evidence)${covered.has(r.key) ? '' : ' [no passage yet]'}`)
  const docs = [...new Set(context.passages.map((p) => p.documentTitle))]
  const trail = (context.research ?? []).map((r) => `- ${r.tool} ${JSON.stringify(r.args)} → ${r.passageIds.length ? r.passageIds.join(',') : r.note ?? 'nothing new'}`)
  return [
    `SUBJECT: ${subject.label} (${subject.type}); also called ${subject.aliases.filter((a) => a !== subject.label).join(', ') || '—'}; ${subject.mentions} mentions in ${graph.entities.get(context.subjectId)?.documentIds.length ?? '?'} documents`,
    `FACTS:\n${facts.join('\n') || '(none)'}`,
    `PASSAGES SO FAR (${context.passages.length}, from ${docs.length} documents):\n${context.passages.map((p) => `[${p.id}] 《${p.documentTitle}》 ${p.text.replace(/\s+/g, '').slice(0, 120)}…`).join('\n')}`,
    trail.length ? `REQUESTS ALREADY MADE:\n${trail.join('\n')}` : '',
    'What do you need next?',
  ]
    .filter(Boolean)
    .join('\n\n')
}

export async function researchContext(
  db: D1Database,
  graph: ScopeGraph,
  start: WikiContext,
  client: LlmClient,
  opts: {
    model?: string
    retrieve?: (q: string, k: number) => Promise<number[]>
    maxRounds?: number
    maxChars?: number
    /** Tools on offer (default all); requests for any other are dropped. */
    tools?: readonly ResearchTool[]
  } = {},
): Promise<ResearchResult> {
  const ctx: WikiContext = structuredClone(start)
  ctx.research = []
  let usage = EMPTY_USAGE
  const subject = graph.entities.get(ctx.subjectId)!
  const subjectChunks = new Set(subject.mentions.map((m) => m.chunkId))
  let chars = ctx.passages.reduce((n, p) => n + p.text.length, 0)
  const maxChars = opts.maxChars ?? RESEARCH_MAX_CHARS
  const have = () => new Set(ctx.passages.map((p) => p.chunkId))
  const byLabel = (label: string) =>
    [...graph.entities.values()].filter((e) => e.label === label || e.aliases.some((a) => a.text === label)).sort((a, b) => b.mentions.length - a.mentions.length)[0]

  const tools = opts.tools ?? RESEARCH_TOOLS
  const system = researchSystemPrompt(tools)
  for (let round = 1; round <= (opts.maxRounds ?? MAX_ROUNDS) && chars < maxChars && tools.length > 0; round++) {
    const res = await client.chat({
      model: opts.model ?? WIKI_MODEL,
      json: true,
      maxCompletionTokens: 500,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: researchPrompt(ctx, graph) },
      ],
    })
    usage = addUsage(usage, res.usage)
    const { requests, done } = parseRequests(res.content, tools)
    if (done) break

    for (const req of requests) {
      if (chars >= maxChars) break
      let candidates: number[] = []
      let note: string | undefined
      const focus = [ctx.subjectId]
      if (req.tool === 'search_text' && req.args.term) {
        const rows = await db
          .prepare(`SELECT id FROM text_chunk WHERE source_document_id IN (SELECT id FROM document WHERE knowledge_scope_id = ?) AND instr(content, ?) > 0 ORDER BY id LIMIT 40`)
          .bind(graph.scopeId, req.args.term)
          .all<{ id: number }>()
        candidates = rows.results.map((r) => r.id).sort((a, b) => Number(subjectChunks.has(b)) - Number(subjectChunks.has(a)))
        if (!candidates.length) note = 'no passage contains it'
      } else if (req.tool === 'search_semantic' && req.args.query) {
        candidates = opts.retrieve ? (await opts.retrieve(req.args.query, 30)).filter((id) => graph.chunks.has(id)) : []
        if (!opts.retrieve) note = 'semantic search unavailable'
      } else if (req.tool === 'crawl' && req.args.entity) {
        const e = byLabel(req.args.entity)
        if (!e) note = 'unknown entity'
        else {
          focus.push(e.id)
          const rels = relationsOf(graph, e.id).filter((r) => !req.args.edge || r.edgeType === req.args.edge.toUpperCase())
          candidates = [...new Set(rels.flatMap((r) => r.evidence.flatMap((x) => x.chunkIds)))].sort((a, b) => Number(subjectChunks.has(b)) - Number(subjectChunks.has(a)))
          addFacts(ctx, rels.slice(0, 12))
          addEntities(ctx, graph, [e.id, ...rels.slice(0, 12).flatMap((r) => [r.from, r.to])])
          if (!rels.length) note = 'no relations'
        }
      } else if (req.tool === 'entity' && req.args.label) {
        const e = byLabel(req.args.label)
        note = e
          ? `${e.label} (${e.type}): also ${e.aliases.slice(0, 5).map((a) => a.text).join(', ')}; ${e.mentions.length} mentions in ${e.documentIds.map((d) => `《${graph.documents.get(d)?.title ?? d}》`).join('')}`
          : 'unknown entity'
        if (e) addEntities(ctx, graph, [e.id])
      }
      const fresh = candidates.filter((id) => !have().has(id)).slice(0, PER_REQUEST)
      const described = await describePassages(db, graph, fresh, [...ctx.entities.map((e) => e.id), ...focus])
      const ids: string[] = []
      let n = Math.max(0, ...ctx.passages.map((p) => Number(p.id.slice(1)) || 0))
      for (const p of described) {
        if (chars + p.text.length > maxChars) break
        const id = `E${++n}`
        ctx.passages.push({ ...p, id, reason: `research:${req.tool}` })
        ids.push(id)
        chars += p.text.length
      }
      addEntities(ctx, graph, mentionedIn(graph, fresh))
      ctx.research.push({ round, tool: req.tool, args: req.args, reason: req.reason, passageIds: ids, ...(note ? { note } : ids.length ? {} : { note: 'nothing new' }) })
    }
  }
  // Facts now evidenced by research passages point at them.
  for (const f of ctx.facts) {
    const r = graph.relations.find((x) => x.key === f.key)
    if (!r) continue
    const chunks = new Set(r.evidence.flatMap((e) => e.chunkIds))
    f.passageIds = ctx.passages.filter((p) => chunks.has(p.chunkId)).map((p) => p.id)
  }
  ctx.stats.chars = chars
  return { context: ctx, usage }
}

function mentionedIn(graph: ScopeGraph, chunkIds: number[]): number[] {
  const set = new Set(chunkIds)
  return [...graph.entities.values()].filter((e) => e.mentions.some((m) => set.has(m.chunkId))).map((e) => e.id)
}

function addEntities(ctx: WikiContext, graph: ScopeGraph, ids: number[]) {
  const have = new Set(ctx.entities.map((e) => e.id))
  for (const id of ids) {
    if (have.has(id) || ctx.entities.length >= 100) continue
    const e = graph.entities.get(id)
    if (!e) continue
    const ce: ContextEntity = { id, label: e.label, type: e.type, preferredTranslation: e.preferredTranslation, aliases: e.aliases.slice(0, 6).map((a) => a.text), mentions: e.mentions.length }
    ctx.entities.push(ce)
    have.add(id)
  }
}

function addFacts(ctx: WikiContext, rels: ReturnType<typeof relationsOf>) {
  const have = new Set(ctx.facts.map((f) => f.key))
  for (const r of rels) {
    if (have.has(r.key)) continue
    const fact: ContextFact = {
      key: r.key,
      from: r.from,
      to: r.to,
      edgeType: r.edgeType,
      explanations: [...new Set(r.evidence.map((e) => e.explanation?.trim()).filter((x): x is string => !!x))].slice(0, 3),
      evidenceCount: r.evidence.length,
      passageIds: [],
      hop: r.from === ctx.subjectId || r.to === ctx.subjectId ? 1 : 2,
    }
    ctx.facts.push(fact)
    have.add(r.key)
  }
}
