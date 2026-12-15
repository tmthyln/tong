/**
 * The talk page's agents (spec §7.2) and proposal incorporation (§7.3).
 *
 *   critic   reads a revision against its passages and graph facts → critique threads
 *   editor   answers a thread: stance + reply, and a section proposal when a change is warranted
 *   splice   accepted proposals replace their sections verbatim (no generation call)
 *
 * The pure halves (`critiquePage`, `editThread`, `buildProposal`, `spliceProposals`)
 * take a context and sections, so eval/wiki runs them without a page in D1.
 */
import { extractJsonObject } from '../llm-utils'
import { addUsage, EMPTY_USAGE, type ChatMessage, type ChatUsage, type LlmClient } from '../extraction/llm'
import { describePassages, type ContextPassage, type WikiContext } from './context'
import { fnv1a, indexGraph } from './facts'
import { loadScopeGraph, relationsOf, resolvePageEntity, type ScopeGraph, type WikiEntity } from './graph'
import { sourceBlocks, WIKI_MODEL } from './generate'
import { buildInfobox } from './infobox'
import { parseArticle, plainText, type ParsedSection } from './parse'
import { chunksForFeedback, joinSections, linkResolver, loadEdgeTypes, sectionFacts, type PageDraft } from './pipeline'
import { getConfig, getPage, getRevision, type StoredSection, type WikiRevision } from './store'
import { addPost, createThread, getPost, getThread, listThreads, setThreadStatus, type TalkPost, type TalkProposal, type TalkStance, type TalkThread } from './talk'
import { citationMetrics, verifyArticle, VERIFY_MODEL } from './verify'
import type { TalkProposalSection } from '../../../shared/wiki/types'

export const CRITIC = 'agent:critic'
export const EDITOR = 'agent:editor'
/** Critic and editor model: the wiki's generator (deepseek), unless the wiki config names another. */
export const TALK_MODEL = WIKI_MODEL
export const MAX_CRITIQUES = 6

export const sectionFp = (md: string) => fnv1a(md.trim())
const LEAD = '(lead)'
const sectionLabel = (s: { heading: string | null }) => s.heading ?? LEAD

function articleBlock(sections: Array<{ heading: string | null; md: string }>): string {
  return `ARTICLE (sections: ${sections.map((s) => `"${sectionLabel(s)}"`).join(', ')}):\n${joinSections(sections)}`
}

/** Section by the label a model gave: "(lead)", a heading (case/space-insensitive), or "## Heading". */
export function findSection<T extends { ordinal: number; heading: string | null }>(sections: T[], label: string | null | undefined): T | null {
  if (!label) return null
  const norm = (x: string) => x.replace(/^#+\s*/, '').replace(/[“”"「」]/g, '').trim().toLowerCase()
  const want = norm(label)
  if (want === 'lead' || want === '(lead)' || want === 'introduction') return sections.find((s) => s.ordinal === 0 && !s.heading) ?? null
  return sections.find((s) => s.heading && norm(s.heading) === want) ?? null
}

/**
 * Subject relations whose other entity the article never names or links: the
 * critic's hint list for omissions (automatic extraction, may be noise).
 */
export function unmentionedFacts(graph: ScopeGraph, subjectId: number, sections: Array<{ md: string; sentences: Array<{ links: number[] }> }>, limit = 15): string[] {
  const text = sections.map((s) => plainText(s.md)).join('\n') + sections.map((s) => s.md).join('\n')
  const linked = new Set(sections.flatMap((s) => s.sentences.flatMap((t) => t.links)))
  const label = (id: number) => graph.entities.get(id)?.label ?? String(id)
  return relationsOf(graph, subjectId)
    .filter((r) => {
      const other = graph.entities.get(r.from === subjectId ? r.to : r.from)
      if (!other || linked.has(other.id)) return false
      return ![other.label, ...other.aliases.map((a) => a.text)].some((n) => n.length >= 2 && text.includes(n))
    })
    .sort((a, b) => b.evidence.length - a.evidence.length)
    .slice(0, limit)
    .map((r) => `- ${label(r.from)} —${r.edgeType}→ ${label(r.to)} (${r.evidence.length} evidence)`)
}

// ── critic ──────────────────────────────────────────────────────────────────

export type CritiqueKind = 'missing' | 'unsupported' | 'contradiction' | 'overreach' | 'unclear' | 'structure'
const CRITIQUE_KINDS: CritiqueKind[] = ['missing', 'unsupported', 'contradiction', 'overreach', 'unclear', 'structure']

export interface Critique {
  kind: CritiqueKind
  section: string | null
  quote: string | null
  problem: string
  evidence: string[]
  severity: 'high' | 'medium' | 'low'
}

const CRITIC_SYSTEM = `You review a generated wiki article about one subject of a collection of Chinese texts, checking it against its numbered source passages [E#] and knowledge-graph facts, like a careful wiki editor on the article's talk page.

Report only real problems a reader would care about:
- missing: an important fact about the subject that the passages support but the article leaves out
- unsupported: a claim its cited passages do not support
- contradiction: a claim the passages contradict (wrong person, place, relation, order of events)
- overreach: retelling an entity marked OWN PAGE beyond a sentence or two
- unclear: wording that misleads, a mistranslated or inconsistent name
- structure: misplaced or duplicated material

Do not nitpick style, do not ask for outside knowledge, and do not repeat an OPEN TOPIC. Answer with JSON only:
{"critiques":[{"kind":"missing|unsupported|contradiction|overreach|unclear|structure","section":"<section heading, or (lead)>","quote":"<exact words from the article, or empty for missing>","problem":"<one or two sentences>","evidence":["E3"],"severity":"high|medium|low"}]}
At most ${MAX_CRITIQUES}, most important first; {"critiques":[]} if the article is sound.`

export function criticMessages(context: WikiContext, sections: Array<{ heading: string | null; md: string }>, opts: { openTopics?: string[]; hints?: string[] } = {}): ChatMessage[] {
  const parts = [...sourceBlocks(context), articleBlock(sections)]
  if (opts.hints?.length) parts.push(`GRAPH FACTS ABOUT THE SUBJECT THE ARTICLE NEVER MENTIONS (automatic extraction: check the passages before calling one missing):\n${opts.hints.join('\n')}`)
  if (opts.openTopics?.length) parts.push(`OPEN TOPICS (already raised, do not repeat):\n${opts.openTopics.map((t) => `- ${t}`).join('\n')}`)
  parts.push('Review the article.')
  return [
    { role: 'system', content: CRITIC_SYSTEM },
    { role: 'user', content: parts.join('\n\n') },
  ]
}

export function parseCritiques(content: string | null): Critique[] {
  if (!content) return []
  try {
    const raw = JSON.parse(extractJsonObject(content)) as { critiques?: unknown }
    return (Array.isArray(raw.critiques) ? raw.critiques : [])
      .map((c) => c as Record<string, unknown>)
      .filter((c) => typeof c.problem === 'string' && c.problem.trim())
      .slice(0, MAX_CRITIQUES)
      .map((c) => ({
        kind: CRITIQUE_KINDS.includes(c.kind as CritiqueKind) ? (c.kind as CritiqueKind) : 'unclear',
        section: typeof c.section === 'string' && c.section.trim() ? c.section.trim() : null,
        quote: typeof c.quote === 'string' && c.quote.trim() ? c.quote.trim().slice(0, 400) : null,
        problem: String(c.problem).trim().slice(0, 800),
        evidence: (Array.isArray(c.evidence) ? c.evidence : []).map(String).filter((x) => /^E\d+$/.test(x)).slice(0, 6),
        severity: c.severity === 'high' || c.severity === 'low' ? c.severity : 'medium',
      }))
  } catch {
    return []
  }
}

export async function critiquePage(
  client: LlmClient,
  input: { context: WikiContext; sections: Array<{ heading: string | null; md: string }>; openTopics?: string[]; hints?: string[] },
  opts: { model?: string } = {},
): Promise<{ critiques: Critique[]; usage: ChatUsage }> {
  const res = await client.chat({ model: opts.model ?? TALK_MODEL, json: true, maxCompletionTokens: 1500, messages: criticMessages(input.context, input.sections, input) })
  return { critiques: parseCritiques(res.content), usage: res.usage }
}

/** Ask the critic about a page's current revision; its critiques become threads (deduplicated by fingerprint). */
export async function runCritic(db: D1Database, client: LlmClient, opts: { pageId: number; model?: string; graph?: ScopeGraph }): Promise<TalkThread[]> {
  const { revision, graph, entity } = await loadCurrent(db, opts.pageId, opts.graph)
  const open = await listThreads(db, opts.pageId, { status: ['open', 'accepted'] })
  const { critiques, usage } = await critiquePage(
    client,
    { context: revision.context, sections: revision.sections, openTopics: open.map((t) => t.topic), hints: unmentionedFacts(graph, entity.id, revision.sections) },
    { model: opts.model },
  )
  const known = new Set((await listThreads(db, opts.pageId)).map((t) => t.fingerprint).filter(Boolean))
  const out: TalkThread[] = []
  for (const c of critiques) {
    const fingerprint = `critic:${fnv1a(`${c.kind}|${c.section ?? ''}|${c.quote ?? c.problem}`)}`
    if (known.has(fingerprint)) continue
    known.add(fingerprint)
    const section = findSection(revision.sections, c.section)
    out.push(
      await createThread(db, {
        pageId: opts.pageId,
        revisionId: revision.id,
        sectionOrdinal: section?.ordinal ?? null,
        sectionHeading: section ? section.heading : c.section,
        quote: c.quote,
        kind: 'critique',
        topic: `${c.kind}: ${c.problem.slice(0, 90)}${c.problem.length > 90 ? '…' : ''}`,
        author: CRITIC,
        fingerprint,
        body: `${c.problem}${c.evidence.length ? ` (see ${c.evidence.map((e) => `[${e}]`).join('')})` : ''}\n\nSeverity: ${c.severity}.`,
      }),
    )
  }
  if (out[0]) await db.prepare('UPDATE wiki_talk_post SET usage_json = ? WHERE thread_id = ?').bind(JSON.stringify(usage), out[0].id).run()
  return out
}

// ── editor ──────────────────────────────────────────────────────────────────

/** What the editor needs of a thread (eval builds these without D1). */
export interface ThreadInput {
  kind: TalkThread['kind']
  topic: string
  quote: string | null
  sectionHeading: string | null
  posts: Array<{ author: string | null; body: string; stance?: TalkStance | null }>
}

export interface EditorReply {
  stance: TalkStance
  reply: string
  proposal: Array<{ section: string; markdown: string }>
}

const EDITOR_SYSTEM = `You are the editor of a generated wiki article about one subject of a collection of Chinese texts. On the article's talk page a thread raises an issue. Check it against the numbered source passages [E#].

Reply briefly, citing passages as [E#], with your stance: "agree" (the issue is real), "disagree" (the article is right: show the evidence), or "unsure" (the passages do not settle it).
If the article should change, propose the change: for each section to change, its complete new text (without the "## " heading line), in the article's own format:
- every sentence that states a fact ends with citations to the passages that support it, e.g. "… joined the sect.[E3][E7]"; use only the passages, never outside knowledge;
- link entities as [[label]] or [[label|display text]] with labels from ENTITIES;
- copy everything in the section that is correct and unaffected word for word, citations included; change only what the issue needs;
- to add a new section, give a new heading.
Answer with JSON only: {"stance":"agree|disagree|unsure","reply":"…","proposal":[{"section":"<existing heading, (lead), or a new heading>","markdown":"<full new section text>"}]}. "proposal" is [] when nothing should change.`

export function editorMessages(context: WikiContext, sections: Array<{ heading: string | null; md: string }>, thread: ThreadInput): ChatMessage[] {
  const who = (a: string | null) => (a?.startsWith('agent:') ? a.slice(6) : 'reader')
  const t = [
    `THREAD (${thread.kind}): ${thread.topic}`,
    thread.sectionHeading !== null || thread.quote ? `About${thread.sectionHeading !== null ? ` section "${thread.sectionHeading ?? LEAD}"` : ''}${thread.quote ? `, the words "${thread.quote}"` : ''}.` : null,
    ...thread.posts.map((p) => `[${who(p.author)}${p.stance ? `, ${p.stance}s` : ''}] ${p.body}`),
  ]
    .filter(Boolean)
    .join('\n')
  return [
    { role: 'system', content: EDITOR_SYSTEM },
    { role: 'user', content: [...sourceBlocks(context), articleBlock(sections), t, 'Answer the thread.'].join('\n\n') },
  ]
}

export function parseEditorReply(content: string | null): EditorReply | null {
  if (!content) return null
  try {
    const raw = JSON.parse(extractJsonObject(content)) as Record<string, unknown>
    const stance: TalkStance = raw.stance === 'agree' || raw.stance === 'disagree' ? raw.stance : 'unsure'
    const reply = typeof raw.reply === 'string' ? raw.reply.trim() : ''
    const proposal = (Array.isArray(raw.proposal) ? raw.proposal : [])
      .map((p) => p as Record<string, unknown>)
      .filter((p) => typeof p.section === 'string' && typeof p.markdown === 'string' && p.markdown.trim())
      .map((p) => ({ section: String(p.section).trim(), markdown: String(p.markdown).trim() }))
      .slice(0, 4)
    if (!reply && !proposal.length) return null
    return { stance, reply: reply.slice(0, 3000), proposal }
  } catch {
    return null
  }
}

export async function editThread(
  client: LlmClient,
  input: { context: WikiContext; sections: Array<{ heading: string | null; md: string }>; thread: ThreadInput },
  opts: { model?: string } = {},
): Promise<{ reply: EditorReply | null; usage: ChatUsage }> {
  const res = await client.chat({ model: opts.model ?? TALK_MODEL, json: true, maxCompletionTokens: 3000, messages: editorMessages(input.context, input.sections, input.thread) })
  return { reply: parseEditorReply(res.content), usage: res.usage }
}

/** Append passages for chunks the context lacks, under new E-ids (reason 'talk'). */
export async function extendContext(db: D1Database, graph: ScopeGraph, context: WikiContext, chunkIds: number[]): Promise<WikiContext> {
  const have = new Set(context.passages.map((p) => p.chunkId))
  const fresh = chunkIds.filter((id) => !have.has(id))
  if (!fresh.length) return context
  const described = await describePassages(db, graph, fresh, [context.subjectId, ...context.entities.map((e) => e.id)])
  let n = Math.max(0, ...context.passages.map((p) => Number(p.id.slice(1)) || 0))
  return { ...context, passages: [...context.passages, ...described.map((p) => ({ ...p, id: `E${++n}`, reason: 'talk' }))] }
}

/**
 * Turn the editor's proposed sections into a checked proposal: parsed in the
 * article dialect (unknown citations dropped and reported), matched to the
 * sections they replace (fingerprinted, for staleness), and verified like a page.
 */
export async function buildProposal(
  client: LlmClient,
  input: { baseRevisionId: number; baseContext: WikiContext; context: WikiContext; sections: StoredSection[]; proposed: EditorReply['proposal']; graph: ScopeGraph; excludedTypes?: string[] },
  opts: { verifyModel?: string } = {},
): Promise<{ proposal: TalkProposal; usage: ChatUsage }> {
  const validCitations = new Set(input.context.passages.map((p) => p.id))
  const resolveLink = linkResolver(input.graph, input.context, input.excludedTypes)
  const invalid = new Set<string>()
  const parsed: Array<ParsedSection & { replaces: StoredSection | null }> = input.proposed.map((p, i) => {
    const target = findSection(input.sections, p.section)
    const body = p.markdown.replace(/^##\s+.*\n+/, '')
    const art = parseArticle(body, { validCitations, resolveLink })
    for (const c of art.invalidCitations) invalid.add(c)
    const sentences = art.sections.flatMap((s, si) => s.sentences.map((t) => ({ ...t, p: t.p + si * 100 })))
    const heading = target ? target.heading : p.section.replace(/^#+\s*/, '')
    return { ordinal: target?.ordinal ?? -(i + 1), heading, md: art.sections.map((s) => s.md).join('\n\n'), sentences, replaces: target }
  })
  const v = parsed.length ? await verifyArticle(client, parsed, input.context.passages, [], { model: opts.verifyModel ?? VERIFY_MODEL }) : { verdicts: [], usage: EMPTY_USAGE }
  const metrics = citationMetrics(parsed, v.verdicts)
  const cited = new Set(parsed.flatMap((s) => s.sentences.flatMap((t) => t.citations)))
  const baseIds = new Set(input.baseContext.passages.map((p) => p.id))
  const sections: TalkProposalSection[] = parsed.map((s, si) => ({
    ordinal: s.replaces?.ordinal ?? null,
    heading: s.heading,
    baseFp: s.replaces ? sectionFp(s.replaces.md) : null,
    md: s.md,
    sentences: s.sentences.map((t, ti) => {
      const verdict = v.verdicts.find((x) => x.section === si && x.sentence === ti)
      return verdict ? { ...t, verdict: verdict.verdict, relevant: verdict.relevant } : t
    }),
  }))
  return {
    proposal: {
      baseRevisionId: input.baseRevisionId,
      sections,
      passages: input.context.passages.filter((p) => !baseIds.has(p.id) && cited.has(p.id)),
      support: Number.isFinite(metrics.support) ? metrics.support : null,
      invalidCitations: [...invalid],
    },
    usage: v.usage,
  }
}

/** Ask the editor to answer a thread; posts its reply (with a proposal when it drafted one). */
export async function respondToThread(db: D1Database, client: LlmClient, opts: { threadId: number; model?: string; verifyModel?: string; graph?: ScopeGraph }): Promise<TalkPost> {
  const thread = await getThread(db, opts.threadId)
  if (!thread) throw new Error(`talk thread ${opts.threadId} not found`)
  const { revision, graph, entity, config } = await loadCurrent(db, thread.pageId, opts.graph)
  const text = [thread.topic, thread.quote ?? '', ...thread.posts.map((p) => p.body)].join('\n')
  const context = await extendContext(db, graph, revision.context, await chunksForFeedback(db, graph, entity, [text]))
  const { reply, usage } = await editThread(client, { context, sections: revision.sections, thread }, { model: opts.model ?? config.model ?? undefined })
  if (!reply) return addPost(db, { threadId: thread.id, author: EDITOR, body: 'The editor could not produce an answer this time.', stance: 'unsure', usage: { ...usage } })
  let proposal: TalkProposal | null = null
  let total = usage
  if (reply.proposal.length) {
    const built = await buildProposal(client, { baseRevisionId: revision.id, baseContext: revision.context, context, sections: revision.sections, proposed: reply.proposal, graph, excludedTypes: config.excludedTypes }, opts)
    proposal = built.proposal
    total = addUsage(total, built.usage)
  }
  const post = await addPost(db, { threadId: thread.id, author: EDITOR, body: reply.reply || 'Proposed change below.', stance: reply.stance, proposal, usage: { ...total } })
  // A fresh draft against the current revision brings an outdated thread back.
  if (proposal && thread.status === 'outdated') await setThreadStatus(db, thread.id, 'open', { acceptedPostId: null })
  return post
}

// ── incorporation ───────────────────────────────────────────────────────────

export interface SpliceResult {
  sections: StoredSection[]
  context: WikiContext
  applied: number[]
  /** Threads whose proposal no longer fits: the section changed since it was drafted, or another proposal took it. */
  outdated: number[]
}

/**
 * Splice proposals into a revision: each proposed section replaces the section
 * it was drafted against (if that section is unchanged) or is appended; new
 * passages join the context under free ids (citations rewritten to match).
 * Section facts are left to the caller (they need the graph).
 */
export function spliceProposals(revision: Pick<WikiRevision, 'sections' | 'context'>, proposals: Array<{ threadId: number; proposal: TalkProposal }>): SpliceResult {
  const sections: StoredSection[] = revision.sections.map((s) => structuredClone(s))
  const passages = [...revision.context.passages]
  const taken = new Set<number>()
  const applied: number[] = []
  const outdated: number[] = []
  for (const { threadId, proposal } of proposals) {
    const fits = proposal.sections.every((ps) => {
      if (ps.ordinal === null) return true
      const cur = revision.sections.find((s) => s.ordinal === ps.ordinal)
      return cur && !taken.has(ps.ordinal) && sectionFp(cur.md) === ps.baseFp
    })
    if (!fits) {
      outdated.push(threadId)
      continue
    }
    // New passages: reuse the id of a passage already on the same chunk, else a free id.
    const remap = new Map<string, string>()
    for (const p of proposal.passages) {
      const same = passages.find((x) => x.chunkId === p.chunkId)
      if (same) remap.set(p.id, same.id)
      else {
        const id = passages.some((x) => x.id === p.id) ? `E${Math.max(0, ...passages.map((x) => Number(x.id.slice(1)) || 0)) + 1}` : p.id
        passages.push({ ...p, id })
        remap.set(p.id, id)
      }
    }
    const fix = (md: string) => md.replace(/\[(E\d+)\]/g, (m, id: string) => `[${remap.get(id) ?? id}]`)
    for (const ps of proposal.sections) {
      const next: StoredSection = {
        ordinal: ps.ordinal ?? Math.max(-1, ...sections.map((s) => s.ordinal)) + 1,
        heading: ps.heading,
        md: fix(ps.md),
        sentences: ps.sentences.map((t) => ({ ...t, md: fix(t.md), citations: t.citations.map((c) => remap.get(c) ?? c) })),
        facts: [],
      }
      const i = sections.findIndex((s) => s.ordinal === ps.ordinal)
      if (ps.ordinal !== null && i >= 0) {
        sections[i] = next
        taken.add(ps.ordinal)
      } else sections.push(next)
    }
    applied.push(threadId)
  }
  return { sections, context: { ...revision.context, passages }, applied, outdated }
}

/**
 * Draft a `talk` revision from accepted proposals (all accepted threads, or the
 * given ones). Outdated proposals are marked so and skipped. Null when nothing
 * applies. Save with saveDraft (no verification needed: the proposals were verified).
 */
export async function incorporateProposals(db: D1Database, opts: { pageId: number; threadIds?: number[]; graph?: ScopeGraph; author?: string | null }): Promise<PageDraft | null> {
  const { page, revision, graph, entity, config } = await loadCurrent(db, opts.pageId, opts.graph)
  const accepted = (await listThreads(db, opts.pageId, { status: ['accepted'] })).filter((t) => t.acceptedPostId && (!opts.threadIds || opts.threadIds.includes(t.id)))
  const proposals: Array<{ threadId: number; proposal: TalkProposal }> = []
  for (const t of accepted.sort((a, b) => a.id - b.id)) {
    const post = t.posts.find((p) => p.id === t.acceptedPostId) ?? (await getPost(db, t.acceptedPostId!))
    if (post?.proposal) proposals.push({ threadId: t.id, proposal: post.proposal })
  }
  const spliced = spliceProposals(revision, proposals)
  for (const id of spliced.outdated) {
    await setThreadStatus(db, id, 'outdated', { author: opts.author ?? null, note: 'The section changed since this proposal was drafted (or another proposal replaced it): ask the editor for a new draft.' })
  }
  if (!spliced.applied.length) return null
  const index = indexGraph(graph)
  const sections = spliced.sections
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((s, i) => ({ ...s, ordinal: i, facts: sectionFacts({ ...s, ordinal: i }, spliced.context, graph, index, entity) }))
  return {
    pageId: page.id,
    entityId: entity.id,
    mode: 'talk',
    contentMd: joinSections(sections),
    notes: null,
    sections,
    context: spliced.context,
    infobox: buildInfobox(graph, entity.id, await loadEdgeTypes(db), config.excludedTypes),
    strategy: revision.strategy as PageDraft['strategy'],
    model: revision.model,
    steering: revision.steering,
    threadIds: spliced.applied,
    reviewId: null,
    usage: { ...EMPTY_USAGE, latencyMs: 0, invalidCitations: [], unresolvedLinks: [] },
  }
}

async function loadCurrent(db: D1Database, pageId: number, g?: ScopeGraph) {
  const page = await getPage(db, pageId)
  if (!page) throw new Error(`wiki page ${pageId} not found`)
  if (!page.currentRevisionId) throw new Error(`wiki page ${pageId} has no revision yet`)
  const revision = (await getRevision(db, page.currentRevisionId))!
  const graph = g ?? (await loadScopeGraph(db, page.knowledgeScopeId))
  const entity: WikiEntity | null = resolvePageEntity(graph, { entityId: page.entityId, label: page.entityLabel, type: page.entityType, aliases: page.entityAliases })
  if (!entity) throw new Error(`entity "${page.entityLabel}" is no longer in the knowledge graph`)
  const config = await getConfig(db, page.knowledgeScopeId)
  return { page, revision, graph, entity, config }
}

export type { ContextPassage }
