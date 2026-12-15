/**
 * Talk-page experiment (spec §7.5): `npm run eval:wiki -- talk [--subjects=10] [--name=talk]`.
 *
 * Per subject: the deepseek kg-cover page (cached from the strategy runs) gets
 * planted defects, a *swap* (an entity link replaced by another entity of the
 * same type: a false claim with a real citation) and an *omission* (the
 * sentences about the subject's best-evidenced relation that the page covers in
 * 1–3 sentences, deleted).
 *
 * 1. Critic: which critique (judge) addresses each defect, per critic variant;
 *    critiques of the clean page judged valid / invalid against the passages.
 * 2. Incorporation: a reader-style critique per defect, plus a *false alarm* (a
 *    correct sentence called wrong), handled by (a) editor proposal + splice and
 *    (b) regeneration with the critique as an editor note. Measured: fixed,
 *    changed existing sentences outside the anchored section, support of the new
 *    sentences (judge), cost.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cachedClients, slug } from '../common/workers-ai'
import { mapLimit } from '../../server/lib/map-limit'
import { extractJsonObject } from '../../server/lib/llm-utils'
import { addUsage, EMPTY_USAGE, neuronsToUsd, type ChatUsage, type LlmClient } from '../../server/lib/extraction/llm'
import { loadScopeGraph, relationsOf, type ScopeGraph } from '../../server/lib/wiki/graph'
import { selectPages } from '../../server/lib/wiki/selection'
import { assembleContext, type EditorNote, type WikiContext } from '../../server/lib/wiki/context'
import { generateArticle, WIKI_MODEL } from '../../server/lib/wiki/generate'
import { parseArticle, plainText, WIKILINK_RE, type ParsedSection } from '../../server/lib/wiki/parse'
import { chunksForFeedback, joinSections, linkResolver, mergeContexts } from '../../server/lib/wiki/pipeline'
import { verifyArticle, citationMetrics, VERIFY_MODEL } from '../../server/lib/wiki/verify'
import { buildProposal, critiquePage, editThread, extendContext, spliceProposals, unmentionedFacts, type Critique, type ThreadInput } from '../../server/lib/wiki/talk-agents'
import type { StoredSection, TalkStance } from '../../shared/wiki/types'
import { fileD1 } from './d1'

const DATA = 'eval/wiki/data'
const RESULTS = 'eval/wiki/results'
const EXCLUDED = ['STATE', 'TIME.ABSOLUTE', 'TIME.INTERVAL']
const GEMMA = '@cf/google/gemma-4-26b-a4b-it'
const CRITICS = [
  { name: 'deepseek+hints', model: WIKI_MODEL, hints: true },
  { name: 'deepseek', model: WIKI_MODEL, hints: false },
  { name: 'gemma+hints', model: GEMMA, hints: true },
]

type Flags = Map<string, string>

interface Defects {
  swap: { section: number; heading: string | null; original: string; defective: string; from: string; to: string } | null
  omission: { relation: string; other: string; names: string[]; deleted: string[] } | null
  falseAlarm: { section: number; heading: string | null; sentence: string } | null
}

const sentences = (sections: ParsedSection[]) => sections.flatMap((s) => s.sentences.map((t) => ({ section: s, t })))

/** Plant a swap and an omission in a parsed article. */
function plant(graph: ScopeGraph, context: WikiContext, sections: ParsedSection[], resolve: (l: string) => number | null): { md: string; defects: Defects } {
  const subject = context.subjectId
  const mds = sections.map((s) => ({ heading: s.heading, md: s.md }))
  const defects: Defects = { swap: null, omission: null, falseAlarm: null }
  const ordered = [...sentences(sections).filter((x) => x.section.ordinal > 0), ...sentences(sections).filter((x) => x.section.ordinal === 0).slice(1)]

  for (const { section, t } of ordered) {
    if (defects.swap || !t.citations.length) continue
    for (const m of t.md.matchAll(new RegExp(WIKILINK_RE.source, 'g'))) {
      const a = resolve(m[1])
      const A = a !== null ? context.entities.find((e) => e.id === a) : null
      if (!A || A.id === subject) continue
      const B = context.entities
        .filter((e) => e.type === A.type && e.id !== A.id && e.id !== subject && !t.links.includes(e.id))
        .sort((x, y) => y.mentions - x.mentions)[0]
      if (!B || !mds[section.ordinal].md.includes(t.md)) continue
      const defective = t.md.replace(m[0], `[[${B.label}|${B.preferredTranslation ?? B.label}]]`)
      mds[section.ordinal].md = mds[section.ordinal].md.replace(t.md, defective)
      defects.swap = { section: section.ordinal, heading: section.heading, original: plainText(t.md), defective: plainText(defective), from: A.label, to: B.label }
      break
    }
  }

  const label = (id: number) => graph.entities.get(id)?.label ?? String(id)
  for (const r of relationsOf(graph, subject).sort((x, y) => y.evidence.length - x.evidence.length)) {
    const other = r.from === subject ? r.to : r.from
    if (other === subject) continue
    const e = graph.entities.get(other)!
    const hits = sentences(sections).filter((x) => x.t.links.includes(other))
    if (hits.length < 1 || hits.length > 3 || hits.some((h) => plainText(h.t.md) === defects.swap?.original)) continue
    // Every way the article names it (labels, aliases, link display texts): none may survive the deletion.
    const shown = hits.flatMap((h) => [...h.t.md.matchAll(new RegExp(WIKILINK_RE.source, 'g'))].filter((m) => resolve(m[1]) === other).map((m) => m[2] ?? m[1]))
    const names = [...new Set([e.label, ...e.aliases.map((a) => a.text), ...(e.preferredTranslation ? [e.preferredTranslation] : []), ...shown].filter((n) => n.length >= 2))]
    const trial = mds.map((x) => x.md)
    for (const h of hits) trial[h.section.ordinal] = trial[h.section.ordinal].replace(h.t.md, '')
    if (names.some((n) => trial.some((md) => md.includes(n)))) continue
    trial.forEach((md, i) => (mds[i].md = md))
    defects.omission = { relation: `${label(r.from)} —${r.edgeType}→ ${label(r.to)}`, other: e.label, names, deleted: hits.map((h) => plainText(h.t.md)) }
    break
  }

  const untouched = ordered.find(
    ({ section, t }) =>
      t.citations.length && t.links.length && section.ordinal !== defects.swap?.section && !defects.omission?.deleted.includes(plainText(t.md)) && mds[section.ordinal].md.includes(t.md),
  )
  if (untouched) defects.falseAlarm = { section: untouched.section.ordinal, heading: untouched.section.heading, sentence: plainText(untouched.t.md) }

  const md = mds
    .map((s) => ({ ...s, md: s.md.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim() }))
    .map((s) => (s.heading ? `## ${s.heading}\n\n${s.md}` : s.md))
    .join('\n\n')
  return { md, defects }
}

// ── judge prompts ───────────────────────────────────────────────────────────

/** The judge (glm-5.3) reasons before answering: generous caps, and complete inner objects salvaged from a truncated answer. */
async function judgeJson<T>(client: LlmClient, model: string, prompt: string, key: string, max = 6000): Promise<{ value: T | null; usage: ChatUsage }> {
  const res = await client.chat({ model, json: true, maxCompletionTokens: max, messages: [{ role: 'user', content: prompt }] })
  const content = res.content ?? ''
  try {
    return { value: JSON.parse(extractJsonObject(content)) as T, usage: res.usage }
  } catch {
    const items = [...content.matchAll(/\{[^{}]*\}/g)].flatMap((m) => {
      try {
        return [JSON.parse(m[0])]
      } catch {
        return []
      }
    })
    return { value: items.length ? ({ [key]: items } as T) : null, usage: res.usage }
  }
}

function defectLines(d: Defects): Array<{ key: 'swap' | 'omission'; text: string }> {
  const out: Array<{ key: 'swap' | 'omission'; text: string }> = []
  if (d.swap) out.push({ key: 'swap', text: `A false claim: the sentence "${d.swap.defective}" names ${d.swap.to} where the sources say ${d.swap.from}.` })
  if (d.omission) out.push({ key: 'omission', text: `An omission: the article no longer mentions ${d.omission.other} (graph fact: ${d.omission.relation}).` })
  return out
}

async function matchDefects(client: LlmClient, judge: string, d: Defects, critiques: Critique[]) {
  const lines = defectLines(d)
  if (!lines.length || !critiques.length) return { found: new Set<string>(), usage: EMPTY_USAGE }
  const prompt = `A wiki article had known DEFECTS planted in it. A reviewer, who did not know about them, wrote CRITIQUES. For each defect, give the number of the critique that identifies it (points at the same false claim or the same missing information, even if worded differently or with a different fix), or 0 if none does.

DEFECTS:
${lines.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}

CRITIQUES:
${critiques.map((c, i) => `${i + 1}. [${c.kind}${c.section ? `, ${c.section}` : ''}] ${c.quote ? `"${c.quote}": ` : ''}${c.problem}`).join('\n')}

Answer with JSON only: {"matches":[{"defect":1,"critique":0}]}`
  const { value, usage } = await judgeJson<{ matches?: Array<{ defect: number; critique: number }> }>(client, judge, prompt, 'matches')
  const found = new Set<string>()
  for (const m of value?.matches ?? []) if (m.critique > 0 && lines[m.defect - 1]) found.add(lines[m.defect - 1].key)
  return { found, usage }
}

async function judgeValidity(client: LlmClient, judge: string, context: WikiContext, articleMd: string, critiques: Critique[]) {
  if (!critiques.length) return { valid: 0, invalid: 0, usage: EMPTY_USAGE }
  const prompt = `Below are the SOURCE PASSAGES of a wiki article, the ARTICLE, and CRITIQUES of it. For each critique decide: "valid" (a real problem: what it says is missing is supported by the passages and absent from the article, or what it says is wrong is indeed unsupported or contradicted by the passages, or the wording problem is real), "invalid" (wrong or not a problem), or "unclear".

SOURCE PASSAGES:
${context.passages.map((p) => `[${p.id}] ${p.text.trim()}`).join('\n')}

ARTICLE:
${articleMd}

CRITIQUES:
${critiques.map((c, i) => `${i + 1}. [${c.kind}${c.section ? `, ${c.section}` : ''}] ${c.quote ? `"${c.quote}": ` : ''}${c.problem}`).join('\n')}

Answer with JSON only: {"verdicts":[{"id":1,"verdict":"valid|invalid|unclear"}]}`
  const { value, usage } = await judgeJson<{ verdicts?: Array<{ id: number; verdict: string }> }>(client, judge, prompt, 'verdicts')
  const vs = value?.verdicts ?? []
  return { valid: vs.filter((v) => v.verdict === 'valid').length, invalid: vs.filter((v) => v.verdict === 'invalid').length, usage }
}

async function states(client: LlmClient, judge: string, articleMd: string, claims: string[]) {
  if (!claims.length) return { answers: [] as boolean[], usage: EMPTY_USAGE }
  const prompt = `ARTICLE:
${articleMd}

For each CLAIM, does the article state it (in substance: the same facts about the same people, places or things, in any wording)?
${claims.map((c, i) => `${i + 1}. ${c}`).join('\n')}

Answer with JSON only: {"answers":[{"id":1,"states":true}]}`
  const { value, usage } = await judgeJson<{ answers?: Array<{ id: number; states: boolean }> }>(client, judge, prompt, 'answers')
  return { answers: claims.map((_, i) => value?.answers?.find((a) => a.id === i + 1)?.states === true), usage }
}

// ── the experiment ──────────────────────────────────────────────────────────

interface IncorporationRow {
  subject: string
  defect: 'swap' | 'omission' | 'falseAlarm'
  method: 'splice' | 'regenerate'
  stance?: TalkStance
  proposed?: boolean
  fixed: boolean
  /** swap: the original claim is stated again (not just the false one removed). */
  corrected?: boolean
  changedOutside: number
  newSentences: number
  newSupport: number | null
  usd: number
  error?: string
}

interface CriticRow {
  subject: string
  critic: string
  swapFound: boolean | null
  omissionFound: boolean | null
  critiques: number
  clean: number
  cleanValid: number
  cleanInvalid: number
  usd: number
}

export async function talk(flags: Flags) {
  const flag = (k: string, d: string) => flags.get(k) ?? d
  const db = fileD1(join(DATA, 'd1.sqlite'))
  const scopeId = Number(flag('scope', '7'))
  const judge = flag('judge', '@cf/zai-org/glm-5.3')
  const name = flag('name', 'talk')
  const concurrency = Number(flag('concurrency', '2'))
  const graph = await loadScopeGraph(db, scopeId)
  const subjects = selectPages(graph, { limit: Number(flag('subjects', '10')) })
  const cacheDir = join(DATA, 'cache')
  const { client } = cachedClients({ dir: cacheDir, fresh: flags.has('fresh') })
  console.log(`talk experiment: ${subjects.map((s) => s.label).join(' ')}`)

  const critics: CriticRow[] = []
  const incorporations: IncorporationRow[] = []
  const examples: Array<Record<string, unknown>> = []
  let done = 0
  await mapLimit(subjects, concurrency, async (s) => {
    try {
      const context = await assembleContext(db, graph, s.entityId, { strategy: 'kg-cover', budgetChars: 9000, excludedTypes: EXCLUDED })
      const gen = await generateArticle(client, { context, language: 'en' }, { model: WIKI_MODEL })
      const resolve = linkResolver(graph, context, EXCLUDED)
      const valid = new Set(context.passages.map((p) => p.id))
      const clean = parseArticle(gen.content!, { validCitations: valid, resolveLink: resolve }).sections
      const { md: defectiveMd, defects } = plant(graph, context, clean, resolve)
      const defective = parseArticle(defectiveMd, { validCitations: valid, resolveLink: resolve }).sections
      const stored: StoredSection[] = defective.map((x) => ({ ...x, facts: [] }))

      // 1. critics
      for (const c of CRITICS) {
        const hints = c.hints ? unmentionedFacts(graph, s.entityId, defective) : []
        const onDefective = await critiquePage(client, { context, sections: defective, hints }, { model: c.model })
        const onClean = await critiquePage(client, { context, sections: clean, hints: c.hints ? unmentionedFacts(graph, s.entityId, clean) : [] }, { model: c.model })
        const m = await matchDefects(client, judge, defects, onDefective.critiques)
        const v = await judgeValidity(client, judge, context, joinSections(clean), onClean.critiques)
        critics.push({
          subject: s.label,
          critic: c.name,
          swapFound: defects.swap ? m.found.has('swap') : null,
          omissionFound: defects.omission ? m.found.has('omission') : null,
          critiques: onDefective.critiques.length,
          clean: onClean.critiques.length,
          cleanValid: v.valid,
          cleanInvalid: v.invalid,
          usd: neuronsToUsd(addUsage(onDefective.usage, onClean.usage).neurons),
        })
        if (c.name === 'deepseek+hints') examples.push({ subject: s.label, defects, critiques: onDefective.critiques, cleanCritiques: onClean.critiques })
      }

      // 2. incorporation
      const threads: Array<{ defect: IncorporationRow['defect']; thread: ThreadInput }> = []
      if (defects.swap) threads.push({ defect: 'swap', thread: { kind: 'critique', topic: 'This looks wrong', quote: defects.swap.defective, sectionHeading: defects.swap.heading, posts: [{ author: 'user:1', body: `This sentence looks wrong: "${defects.swap.defective}" Please check it against the sources.` }] } })
      if (defects.omission) threads.push({ defect: 'omission', thread: { kind: 'critique', topic: `Missing: ${defects.omission.other}`, quote: null, sectionHeading: null, posts: [{ author: 'user:1', body: `The article doesn't mention ${defects.omission.other} at all, though the sources connect them.` }] } })
      if (defects.falseAlarm) threads.push({ defect: 'falseAlarm', thread: { kind: 'critique', topic: 'This is wrong', quote: defects.falseAlarm.sentence, sectionHeading: defects.falseAlarm.heading, posts: [{ author: 'user:1', body: `This is wrong: "${defects.falseAlarm.sentence}"` }] } })
      const subjectEntity = graph.entities.get(s.entityId)!
      const before = sentences(defective)
      for (const { defect, thread } of threads) {
        const text = [thread.topic, thread.quote ?? '', ...thread.posts.map((p) => p.body)].join('\n')
        const extra = await chunksForFeedback(db, graph, subjectEntity, [text])
        const anchored = defect === 'omission' ? null : defect === 'swap' ? defects.swap!.section : defects.falseAlarm!.section
        for (const method of ['splice', 'regenerate'] as const) {
          const row: IncorporationRow = { subject: s.label, defect, method, fixed: false, changedOutside: 0, newSentences: 0, newSupport: null, usd: 0 }
          try {
            let after: ParsedSection[] = defective
            let ctx: WikiContext = context
            let notes: EditorNote[] = []
            let usage = EMPTY_USAGE
            if (method === 'splice') {
              ctx = await extendContext(db, graph, context, extra)
              const { reply, usage: u } = await editThread(client, { context: ctx, sections: stored, thread }, { model: WIKI_MODEL })
              usage = addUsage(usage, u)
              row.stance = reply?.stance
              row.proposed = !!reply?.proposal.length
              if (reply?.proposal.length) {
                const built = await buildProposal(client, { baseRevisionId: 0, baseContext: context, context: ctx, sections: stored, proposed: reply.proposal, graph, excludedTypes: EXCLUDED }, { verifyModel: VERIFY_MODEL })
                usage = addUsage(usage, built.usage)
                const spliced = spliceProposals({ sections: stored, context }, [{ threadId: 1, proposal: built.proposal }])
                after = spliced.sections
                ctx = spliced.context
              }
            } else {
              notes = [{ id: 'U1', threadId: 1, kind: 'critique', text: thread.posts[0].body, quote: thread.quote }]
              const fresh = await assembleContext(db, graph, s.entityId, { strategy: 'kg-cover', budgetChars: 9000, excludedTypes: EXCLUDED, extraChunkIds: extra, notes })
              ctx = mergeContexts(context, fresh)
              const res = await generateArticle(client, { context: ctx, language: 'en', previous: defectiveMd }, { model: WIKI_MODEL })
              usage = addUsage(usage, res.usage)
              after = parseArticle(res.content!, { validCitations: new Set([...ctx.passages.map((p) => p.id), 'U1']), resolveLink: linkResolver(graph, ctx, EXCLUDED) }).sections
            }
            const afterMd = joinSections(after)
            const afterPlain = new Set(sentences(after).map((x) => plainText(x.t.md)))
            const outside = before.filter((x) => x.section.ordinal !== anchored)
            row.changedOutside = outside.length ? outside.filter((x) => !afterPlain.has(plainText(x.t.md))).length / outside.length : 0
            const beforePlain = new Set(before.map((x) => plainText(x.t.md)))
            const added = after.map((sec) => ({ ...sec, sentences: sec.sentences.filter((t) => !beforePlain.has(plainText(t.md))) }))
            row.newSentences = added.reduce((n, x) => n + x.sentences.length, 0)
            if (row.newSentences) {
              const v = await verifyArticle(client, added, ctx.passages, notes, { model: judge })
              const m = citationMetrics(added, v.verdicts)
              row.newSupport = Number.isFinite(m.support) ? m.support : null
            }
            if (defect === 'swap') {
              const st = await states(client, judge, afterMd, [defects.swap!.defective, defects.swap!.original])
              row.fixed = !st.answers[0]
              row.corrected = st.answers[1]
            } else if (defect === 'omission') {
              row.fixed = defects.omission!.names.some((n) => afterMd.includes(n)) || sentences(after).some((x) => x.t.links.some((id) => graph.entities.get(id)?.label === defects.omission!.other))
            } else {
              row.fixed = (await states(client, judge, afterMd, [defects.falseAlarm!.sentence])).answers[0]
            }
            row.usd = neuronsToUsd(usage.neurons)
          } catch (err) {
            row.error = err instanceof Error ? err.message : String(err)
          }
          incorporations.push(row)
        }
      }
    } catch (err) {
      console.error(`\n✗ ${s.label}: ${err instanceof Error ? err.message : err}`)
    }
    process.stdout.write(`\r${++done}/${subjects.length}`)
  })
  process.stdout.write('\n')
  mkdirSync(RESULTS, { recursive: true })
  const path = join(RESULTS, `${name}.json`)
  writeFileSync(path, JSON.stringify({ name, judge, date: new Date().toISOString(), subjects: subjects.map((s) => s.label), critics, incorporations, examples }, null, 2))
  printTalk(critics, incorporations)
  console.log(`\n→ ${path}`)
}

export function printTalk(critics: CriticRow[], inc: IncorporationRow[]) {
  const rate = (xs: Array<boolean | null | undefined>) => {
    const ok = xs.filter((x): x is boolean => typeof x === 'boolean')
    return ok.length ? `${ok.filter(Boolean).length}/${ok.length}` : '—'
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN)
  console.log('\ncritic | swap found | omission found | critiques/page | clean critiques/page | clean valid | clean invalid | $/100 pages')
  for (const name of [...new Set(critics.map((c) => c.critic))]) {
    const rs = critics.filter((c) => c.critic === name)
    const clean = rs.reduce((n, r) => n + r.clean, 0)
    console.log(
      [
        name,
        rate(rs.map((r) => r.swapFound)),
        rate(rs.map((r) => r.omissionFound)),
        avg(rs.map((r) => r.critiques)).toFixed(1),
        avg(rs.map((r) => r.clean)).toFixed(1),
        clean ? `${Math.round((100 * rs.reduce((n, r) => n + r.cleanValid, 0)) / clean)}%` : '—',
        clean ? `${Math.round((100 * rs.reduce((n, r) => n + r.cleanInvalid, 0)) / clean)}%` : '—',
        (avg(rs.map((r) => r.usd)) * 100).toFixed(2),
      ].join(' | '),
    )
  }
  console.log('\ndefect | method | n | fixed | corrected | editor agreed | proposed | changed outside | new sentences | new support | $/100')
  for (const defect of ['swap', 'omission', 'falseAlarm'] as const)
    for (const method of ['splice', 'regenerate'] as const) {
      const rs = inc.filter((r) => r.defect === defect && r.method === method && !r.error)
      if (!rs.length) continue
      const sup = rs.map((r) => r.newSupport).filter((x): x is number => x !== null)
      console.log(
        [
          defect === 'falseAlarm' ? 'false alarm (fixed = kept)' : defect,
          method,
          `${rs.length}${inc.some((r) => r.defect === defect && r.method === method && r.error) ? ' (+err)' : ''}`,
          rate(rs.map((r) => r.fixed)),
          defect === 'swap' ? rate(rs.map((r) => r.corrected)) : '—',
          method === 'splice' ? rate(rs.map((r) => (r.stance ? r.stance === 'agree' : null))) : '—',
          method === 'splice' ? rate(rs.map((r) => r.proposed)) : '—',
          avg(rs.map((r) => r.changedOutside)).toFixed(2),
          avg(rs.map((r) => r.newSentences)).toFixed(1),
          sup.length ? avg(sup).toFixed(2) : '—',
          (avg(rs.map((r) => r.usd)) * 100).toFixed(2),
        ].join(' | '),
      )
    }
}

export { slug }
