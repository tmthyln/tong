/**
 * Wiki page generation benchmark: context strategies × generator models over
 * the most salient entities of a knowledge scope, scored by an LLM judge for
 * citation support (ALCE-style), plus uncited rate, citation precision, graph
 * fact coverage, length and cost. See eval/wiki/README.md.
 *
 *   npm run eval:wiki -- snapshot                 copy the local D1 into eval/wiki/data
 *   npm run eval:wiki -- run [options]            generate + judge, write results/<name>.json
 *   npm run eval:wiki -- table <results.json>     summary table
 *   npm run eval:wiki -- talk [--subjects=10]     talk-page experiment (talk.ts)
 *
 * Options: --scope=7 --subjects=10 --strategies=a,b --models=m1,m2 --judge=m
 *          --budget=9000 --reps=1 --concurrency=3 --name=<run name> --fresh
 *
 * Agentic tool ablation: `agentic/<groups>` offers the researcher only the
 * named tool groups (text = search_text, semantic = search_semantic,
 * graph = crawl + entity), joined with `+`, or `agentic/none` (no research:
 * the starting context alone). `--strategies=agentic-ablation` runs all,
 * none, each group alone and each group left out.
 *
 * App code runs unmodified (graph, context, prompt, parser, verifier) against a
 * read-only copy of the local D1. Calls go through the shared response cache.
 */
import { DatabaseSync } from 'node:sqlite'
import { fileD1 } from './d1'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import { cachedClients, slug } from '../common/workers-ai'
import { mapLimit } from '../../server/lib/map-limit'
import { loadScopeGraph, relationsOf, type ScopeGraph } from '../../server/lib/wiki/graph'
import { selectPages } from '../../server/lib/wiki/selection'
import { assembleContext, STRATEGIES, type ContextStrategy, type WikiContext } from '../../server/lib/wiki/context'
import { generateArticle } from '../../server/lib/wiki/generate'
import { parseArticle, plainText, type ParsedSection } from '../../server/lib/wiki/parse'
import { linkResolver } from '../../server/lib/wiki/pipeline'
import { citationMetrics, verifyArticle } from '../../server/lib/wiki/verify'
import { embedTexts } from '../../server/lib/embedding'
import { addUsage, neuronsToUsd, type LlmClient } from '../../server/lib/extraction/llm'
import { assembleMapReduce } from '../../server/lib/wiki/mapreduce'
import { researchContext, RESEARCH_TOOLS, type ResearchTool } from '../../server/lib/wiki/research'
import { AGENTIC_START_CHARS } from '../../server/lib/wiki/pipeline'
import type { ChunkVectors } from '../../server/lib/wiki/crawl'

const ROOT = 'eval/wiki'
const EXCLUDED = ['STATE', 'TIME.ABSOLUTE', 'TIME.INTERVAL']
const DATA = join(ROOT, 'data')
const RESULTS = join(ROOT, 'results')
const DB_PATH = join(DATA, 'd1.sqlite')
const LOCAL_D1 = '.wrangler/state/v3/d1/miniflare-D1DatabaseObject'

export const DEFAULT_MODELS = ['@cf/google/gemma-4-26b-a4b-it']
/** Judge from a family none of the default generators belong to. */
export const DEFAULT_JUDGE = '@cf/zai-org/glm-5.3'

/** Product strategies plus map-reduce (benchmark-only: needs LLM calls during context assembly). */
type EvalStrategy = ContextStrategy | 'map-reduce' | `agentic/${string}`
const ALL_STRATEGIES: EvalStrategy[] = [...STRATEGIES, 'map-reduce']

const TOOL_GROUPS: Record<string, ResearchTool[]> = { text: ['search_text'], semantic: ['search_semantic'], graph: ['crawl', 'entity'] }
const ABLATION: EvalStrategy[] = [
  'agentic',
  'agentic/none',
  'agentic/text',
  'agentic/semantic',
  'agentic/graph',
  'agentic/semantic+graph',
  'agentic/text+graph',
  'agentic/text+semantic',
]

/** The research tools an agentic variant offers; null for a non-agentic strategy. */
export function agenticTools(strategy: string): ResearchTool[] | null {
  if (strategy === 'agentic') return [...RESEARCH_TOOLS]
  if (!strategy.startsWith('agentic/')) return null
  const spec = strategy.slice('agentic/'.length)
  if (spec === 'none') return []
  return spec.split('+').flatMap((g) => {
    const tools = TOOL_GROUPS[g]
    if (!tools) throw new Error(`unknown tool group "${g}" in ${strategy} (use ${Object.keys(TOOL_GROUPS).join(', ')} or none)`)
    return tools
  })
}

// ── args ────────────────────────────────────────────────────────────────────

const [cmd, ...rest] = process.argv.slice(2)
const flags = new Map<string, string>()
const positional: string[] = []
for (const a of rest) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
  if (m) flags.set(m[1], m[2] ?? 'true')
  else positional.push(a)
}
const flag = (k: string, d: string) => flags.get(k) ?? d
const list = (k: string, d: string[]) => (flags.has(k) ? flags.get(k)!.split(',').map((s) => s.trim()).filter(Boolean) : d)

// ── semantic retriever: in-memory cosine over embeddinggemma vectors (cached) ─

async function embeddingTools(db: D1Database, graph: ScopeGraph, rawRun: (m: string, a: Record<string, unknown>) => Promise<unknown>) {
  const env = { AI: { run: rawRun } } as unknown as Env
  const ids = [...graph.chunks.keys()].sort((a, b) => a - b)
  const texts = new Map<number, string>()
  for (let i = 0; i < ids.length; i += 90) {
    const batch = ids.slice(i, i + 90)
    const rows = await db
      .prepare(`SELECT id, content FROM text_chunk WHERE id IN (${batch.map(() => '?').join(', ')})`)
      .bind(...batch)
      .all<{ id: number; content: string }>()
    for (const r of rows.results) texts.set(r.id, r.content)
  }
  const vectors = new Map<number, number[]>()
  for (let i = 0; i < ids.length; i += 32) {
    const batch = ids.slice(i, i + 32).filter((id) => texts.has(id))
    const vs = await embedTexts(env, batch.map((id) => texts.get(id)!), 'document')
    batch.forEach((id, j) => vs[j] && vectors.set(id, vs[j]))
  }
  const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  const chunkVectors = async (ids: number[]) => new Map(ids.filter((id) => vectors.has(id)).map((id) => [id, vectors.get(id)!]))
  const retrieve = async (query: string, topK: number) => {
    const [q] = await embedTexts(env, [query], 'query')
    if (!q) return []
    const qn = norm(q)
    return [...vectors]
      .map(([id, v]) => [id, v.reduce((s, x, i) => s + x * q[i], 0) / (norm(v) * qn)] as const)
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK)
      .map(([id]) => id)
  }
  return { retrieve, chunkVectors }
}

// ── metrics ─────────────────────────────────────────────────────────────────

/**
 * Share of the subject's well-evidenced facts (≥ 2 evidence rows) whose other endpoint the page links or names.
 * `excluded`: ignore facts whose other endpoint has one of these types (states, times: extraction noise the
 * page-worthy context leaves out, so counting them rewards contexts that keep them).
 */
export function factCoverage(graph: ScopeGraph, subjectId: number, sections: ParsedSection[], excluded: string[] = []): { covered: number; total: number } {
  const skip = new Set(excluded)
  const facts = relationsOf(graph, subjectId).filter((r) => r.evidence.length >= 2 && !skip.has(graph.entities.get(r.from === subjectId ? r.to : r.from)?.type ?? ''))
  const links = new Set(sections.flatMap((s) => s.sentences.flatMap((t) => t.links)))
  const text = sections.map((s) => s.md).join('\n')
  let covered = 0
  for (const r of facts) {
    const other = graph.entities.get(r.from === subjectId ? r.to : r.from)
    if (!other) continue
    if (links.has(other.id) || text.includes(other.label) || other.aliases.some((a) => a.text.length >= 2 && text.includes(a.text))) covered++
  }
  return { covered, total: facts.length }
}

interface Row {
  subject: string
  subjectId: number
  strategy: EvalStrategy
  model: string
  rep: number
  error?: string
  passages?: number
  contextChars?: number
  promptTokens?: number
  completionTokens?: number
  usd?: number
  latencyMs?: number
  /** agentic: research requests made. */
  research?: number
  /** agentic: per tool, requests made, passages returned, and of those, passages cited. */
  tools?: Record<string, { requests: number; passages: number; cited: number }>
  words?: number
  sections?: number
  links?: number
  invalidCitations?: number
  /** Distinct passages cited ÷ passages provided. */
  utilization?: number
  metrics?: ReturnType<typeof citationMetrics>
  coverage?: { covered: number; total: number }
  /** Fact coverage without state/time facts. */
  coreCoverage?: { covered: number; total: number }
  judgeErrors?: string[]
  unsupported?: string[]
}

async function runOne(
  db: D1Database,
  graph: ScopeGraph,
  subjectId: number,
  strategy: EvalStrategy,
  model: string,
  judge: string,
  budget: number,
  gen: LlmClient,
  judgeClient: LlmClient,
  retrieve: (q: string, k: number) => Promise<number[]>,
  vectors: ChunkVectors | undefined,
  paged: Set<number> | undefined,
): Promise<Omit<Row, 'subject' | 'subjectId' | 'strategy' | 'model' | 'rep'>> {
  let context: WikiContext
  let digest: string | undefined
  let mapUsage = undefined as ReturnType<typeof addUsage> | undefined
  if (strategy === 'map-reduce') {
    const mr = await assembleMapReduce(db, graph, subjectId, gen, { model })
    ;({ context, digest } = mr)
    mapUsage = mr.usage
  } else if (agenticTools(strategy)) {
    const start = await assembleContext(db, graph, subjectId, { strategy: 'agentic', budgetChars: AGENTIC_START_CHARS, retrieve, pagedEntityIds: paged })
    const r = await researchContext(db, graph, start, gen, { model, retrieve, maxChars: budget + AGENTIC_START_CHARS, tools: agenticTools(strategy)! })
    context = r.context
    mapUsage = r.usage
  } else {
    context = await assembleContext(db, graph, subjectId, { strategy: strategy as ContextStrategy, budgetChars: budget, retrieve, vectors, pagedEntityIds: paged, excludedTypes: EXCLUDED })
  }
  const gres = await generateArticle(gen, { context, language: 'en', digest }, { model })
  const res = mapUsage ? { ...gres, usage: addUsage(gres.usage, mapUsage) } : gres
  const parsed = parseArticle(res.content!, {
    validCitations: new Set(context.passages.map((p) => p.id)),
    resolveLink: linkResolver(graph, context, EXCLUDED),
  })
  const v = await verifyArticle(judgeClient, parsed.sections, context.passages, [], { model: judge })
  const metrics = citationMetrics(parsed.sections, v.verdicts)
  const words = parsed.sections.reduce((n, s) => n + s.sentences.reduce((m, t) => m + plainText(t.md).split(/\s+/).filter(Boolean).length, 0), 0)
  const cited = new Set(parsed.sections.flatMap((s) => s.sentences.flatMap((t) => t.citations)))
  const tools: NonNullable<Row['tools']> = {}
  for (const r of context.research ?? []) {
    const t = (tools[r.tool] ??= { requests: 0, passages: 0, cited: 0 })
    t.requests++
    t.passages += r.passageIds.length
    t.cited += r.passageIds.filter((id) => cited.has(id)).length
  }
  const unsupported = v.verdicts
    .filter((x) => x.verdict === 'unsupported')
    .map((x) => plainText(parsed.sections[x.section].sentences[x.sentence].md))
    .slice(0, 5)
  return {
    passages: context.passages.length,
    contextChars: context.passages.reduce((n, p) => n + p.text.length, 0),
    promptTokens: res.usage.promptTokens,
    completionTokens: res.usage.completionTokens,
    usd: neuronsToUsd(res.usage.neurons),
    latencyMs: res.latencyMs,
    words,
    sections: parsed.sections.filter((s) => s.heading).length,
    links: new Set(parsed.sections.flatMap((s) => s.sentences.flatMap((t) => t.links))).size,
    invalidCitations: parsed.invalidCitations.length,
    utilization: context.passages.length ? new Set(parsed.sections.flatMap((s) => s.sentences.flatMap((t) => t.citations))).size / context.passages.length : 0,
    metrics,
    coverage: factCoverage(graph, subjectId, parsed.sections),
    coreCoverage: factCoverage(graph, subjectId, parsed.sections, EXCLUDED),
    judgeErrors: v.errors.length ? v.errors : undefined,
    unsupported,
    research: context.research?.length,
    tools: context.research ? tools : undefined,
  }
}

// ── summary ─────────────────────────────────────────────────────────────────

const mean = (xs: number[]) => {
  const ok = xs.filter(Number.isFinite)
  return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : NaN
}
const sd = (xs: number[]) => {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1))
}
/** 95% bootstrap CI of the mean (1,000 resamples, fixed seed). */
function bootstrapCi(xs: number[]): [number, number] {
  if (xs.length < 2) return [NaN, NaN]
  let seed = 7
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const means: number[] = []
  for (let b = 0; b < 1000; b++) {
    let s = 0
    for (let i = 0; i < xs.length; i++) s += xs[Math.floor(rand() * xs.length)]
    means.push(s / xs.length)
  }
  means.sort((a, b) => a - b)
  return [means[25], means[974]]
}

function summarize(rows: Row[]) {
  const groups = new Map<string, Row[]>()
  for (const r of rows) {
    const k = `${r.strategy}\t${r.model}`
    groups.set(k, [...(groups.get(k) ?? []), r])
  }
  const out = []
  for (const [k, rs] of groups) {
    const ok = rs.filter((r) => r.metrics)
    const [strategy, model] = k.split('\t')
    const support = ok.map((r) => r.metrics!.support).filter(Number.isFinite)
    out.push({
      strategy,
      model: slug(model),
      pages: ok.length,
      unjudged: ok.filter((r) => !Number.isFinite(r.metrics!.support)).length,
      errors: rs.length - ok.length,
      support: mean(support),
      supportSd: sd(support),
      supportCi: bootstrapCi(support),
      unsupported: mean(ok.map((r) => r.metrics!.unsupportedShare)),
      uncited: mean(ok.map((r) => r.metrics!.uncitedRate)),
      precision: mean(ok.map((r) => r.metrics!.citationPrecision)),
      coverage: mean(ok.filter((r) => r.coverage!.total > 0).map((r) => r.coverage!.covered / r.coverage!.total)),
      coreCoverage: mean(ok.filter((r) => (r.coreCoverage?.total ?? 0) > 0).map((r) => r.coreCoverage!.covered / r.coreCoverage!.total)),
      utilization: mean(ok.map((r) => r.utilization ?? NaN)),
      passages: mean(ok.map((r) => r.passages!)),
      contextChars: mean(ok.map((r) => r.contextChars!)),
      research: mean(ok.map((r) => r.research ?? NaN)),
      words: mean(ok.map((r) => r.words!)),
      sentences: mean(ok.map((r) => r.metrics!.sentences)),
      links: mean(ok.map((r) => r.links!)),
      promptTokens: mean(ok.map((r) => r.promptTokens!)),
      usdPer100: mean(ok.map((r) => r.usd!)) * 100,
      latencyS: mean(ok.map((r) => r.latencyMs!)) / 1000,
    })
  }
  return out.sort((a, b) => b.support - a.support)
}

function printTable(summary: ReturnType<typeof summarize>) {
  const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—')
  console.log(
    ['strategy', 'model', 'n', 'support (95% CI)', 'unsup', 'uncited', 'cite-prec', 'fact-cov', 'core-cov', 'used', 'words', 'links', 'prompt-tok', '$/100 pages', 's/page'].join(' | '),
  )
  for (const s of summary) {
    console.log(
      [
        s.strategy,
        s.model,
        `${s.pages}${s.errors ? ` (+${s.errors} err)` : ''}${s.unjudged ? ` (${s.unjudged} unjudged)` : ''}`,
        `${f(s.support)} (${f(s.supportCi[0])}–${f(s.supportCi[1])})`,
        f(s.unsupported),
        f(s.uncited),
        f(s.precision),
        f(s.coverage),
        f(s.coreCoverage),
        f(s.utilization),
        f(s.words, 0),
        f(s.links, 0),
        f(s.promptTokens, 0),
        f(s.usdPer100),
        f(s.latencyS, 1),
      ].join(' | '),
    )
  }
}

/** Agentic rows: per strategy, research requests per page and, per tool, how much it returned and how much of that the article cited. */
function printTools(rows: Row[]) {
  const groups = new Map<string, Row[]>()
  for (const r of rows) if (r.tools && r.metrics) groups.set(`${r.strategy}\t${r.model}`, [...(groups.get(`${r.strategy}\t${r.model}`) ?? []), r])
  if (!groups.size) return
  console.log(`\nstrategy | model | passages | chars | requests/page | ${RESEARCH_TOOLS.map((t) => `${t} req · psg · cited`).join(' | ')}`)
  for (const [k, rs] of groups) {
    const [strategy, model] = k.split('\t')
    const cell = (t: string) => {
      const req = rs.reduce((n, r) => n + (r.tools![t]?.requests ?? 0), 0)
      const psg = rs.reduce((n, r) => n + (r.tools![t]?.passages ?? 0), 0)
      const cit = rs.reduce((n, r) => n + (r.tools![t]?.cited ?? 0), 0)
      return req ? `${(req / rs.length).toFixed(1)} · ${(psg / rs.length).toFixed(1)} · ${psg ? Math.round((100 * cit) / psg) : 0}%` : '—'
    }
    console.log(
      [strategy, slug(model), mean(rs.map((r) => r.passages!)).toFixed(0), mean(rs.map((r) => r.contextChars!)).toFixed(0), mean(rs.map((r) => r.research ?? 0)).toFixed(1), ...RESEARCH_TOOLS.map(cell)].join(' | '),
    )
  }
}

// ── commands ────────────────────────────────────────────────────────────────

async function snapshot() {
  mkdirSync(DATA, { recursive: true })
  const file = execSync(`ls ${LOCAL_D1}/*.sqlite | grep -v metadata`, { encoding: 'utf8' }).trim().split('\n')[0]
  copyFileSync(file, DB_PATH)
  for (const ext of ['-wal', '-shm']) if (existsSync(file + ext)) copyFileSync(file + ext, DB_PATH + ext)
  // Fold the WAL into the copy so the snapshot is one self-contained file.
  new DatabaseSync(DB_PATH).exec('PRAGMA wal_checkpoint(TRUNCATE)')
  console.log(`snapshot → ${DB_PATH}`)
}

async function run() {
  if (!existsSync(DB_PATH)) throw new Error(`no snapshot at ${DB_PATH}: run \`npm run eval:wiki -- snapshot\` first`)
  const scopeId = Number(flag('scope', '7'))
  const strategies = list('strategies', ALL_STRATEGIES).flatMap((x) => (x === 'agentic-ablation' ? ABLATION : [x])) as EvalStrategy[]
  for (const x of strategies) agenticTools(x) // fail fast on a bad variant
  const models = list('models', DEFAULT_MODELS)
  const judge = flag('judge', DEFAULT_JUDGE)
  const subjectsN = Number(flag('subjects', '10'))
  const reps = Number(flag('reps', '1'))
  const budget = Number(flag('budget', '9000'))
  const concurrency = Number(flag('concurrency', '3'))
  const name = flag('name', `run-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const fresh = flags.has('fresh')

  const db = fileD1(DB_PATH)
  const graph = await loadScopeGraph(db, scopeId)
  const subjects = selectPages(graph, { limit: subjectsN })
  console.log(`scope ${scopeId}: ${graph.entities.size} entities, ${graph.relations.length} relations; subjects: ${subjects.map((s) => s.label).join(' ')}`)

  const cacheDir = join(DATA, 'cache')
  const base = cachedClients({ dir: cacheDir, fresh })
  const needsEmbeddings = strategies.some((x) => x === 'semantic' || x === 'kg-crawl' || agenticTools(x))
  const tools = needsEmbeddings ? await embeddingTools(db, graph, base.rawRun) : null
  const retrieve = tools?.retrieve ?? (async () => [])
  // --boundaries: pretend every subject already has a page (tests the page-boundary rule).
  const paged = flags.has('boundaries') ? new Set(subjects.map((s) => s.entityId)) : undefined

  const jobs = []
  for (let rep = 0; rep < reps; rep++) for (const model of models) for (const strategy of strategies) for (const s of subjects) jobs.push({ rep, model, strategy, s })
  const rows: Row[] = []
  let done = 0
  await mapLimit(jobs, concurrency, async ({ rep, model, strategy, s }) => {
    const c = cachedClients({ dir: cacheDir, fresh, rep })
    const judgeClient = cachedClients({ dir: cacheDir, fresh }).client // judge verdicts are not replicated
    const row: Row = { subject: s.label, subjectId: s.entityId, strategy, model, rep }
    try {
      Object.assign(row, await runOne(db, graph, s.entityId, strategy, model, judge, budget, c.client, judgeClient, retrieve, tools?.chunkVectors, paged))
    } catch (err) {
      row.error = err instanceof Error ? err.message : String(err)
    }
    rows.push(row)
    done++
    process.stdout.write(`\r${done}/${jobs.length} ${row.error ? `✗ ${s.label} ${strategy}: ${row.error.slice(0, 80)}` : ''}${row.error ? '\n' : ''}`)
  })
  process.stdout.write('\n')
  mkdirSync(RESULTS, { recursive: true })
  const out = { name, scopeId, judge, budget, reps, subjects: subjects.map((s) => s.label), date: new Date().toISOString(), rows, summary: summarize(rows) }
  const path = join(RESULTS, `${name}.json`)
  writeFileSync(path, JSON.stringify(out, null, 2))
  printTable(out.summary)
  printTools(rows)
  console.log(`\n→ ${path}`)
}

function table() {
  const file = positional[0]
  if (!file) throw new Error('usage: table <results.json>')
  const r = JSON.parse(readFileSync(file, 'utf8')) as { rows: Row[] }
  printTable(summarize(r.rows))
  printTools(r.rows)
}

const commands: Record<string, () => unknown> = { snapshot, run, table, talk: () => import('./talk').then((m) => m.talk(flags)) }
const fn = commands[cmd ?? '']
if (!fn) {
  console.error('usage: npm run eval:wiki -- snapshot | run [--strategies=…] [--models=…] [--subjects=10] | table <results.json>')
  process.exit(1)
}
await fn()
