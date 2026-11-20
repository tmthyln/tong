/**
 * Local zh→en translation eval against Workers AI models (see README.md).
 *
 *   npm run eval:translation -- build [dataset...]                 # materialise datasets under data/
 *   npm run eval:translation -- run <dataset> <strategy> <model> [--reps=N] [--force] [--fresh] [--limit=N]
 *   npm run eval:translation -- sweep [dataset...] [--model=substr] [--reps=N] [--slow]
 *   npm run eval:translation -- score [--force]                    # COMET-22 + sacrebleu, via Python
 *   npm run eval:translation -- compare <dataset> <strategy@model> <strategy@model>
 *   npm run eval:translation -- summary | table
 *
 * Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or the wrangler OAuth login.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { neuronsToUsd } from '../../server/lib/extraction/llm'
import { mapLimit } from '../../server/lib/map-limit'
import { cachedClients, slug } from '../common/workers-ai'
import { buildDataset, DATA_DIR, DATASETS, evalPython, loadDataset, type Dataset, type DatasetName } from './datasets'
import { getStrategy, MT_MODEL, STRATEGIES, type Hypothesis } from './strategies'
import { addStats, bootstrap, chrfScore, chrfStats, EMPTY_STATS, meanSd, pairedBootstrap, pooledChrf, pooledMean, type ChrfStats, type Interval } from './metrics'

const HERE = join(process.cwd(), 'eval/translation')
const RESULTS_DIR = join(HERE, 'results')
const CACHE_DIR = join(DATA_DIR, 'cache')

export interface RunFile {
  dataset: string
  strategy: string
  model: string
  examples: Array<{ id: string; chars: number; hyp: Hypothesis }>
  cacheHits?: number
  rep?: number
}

/** Python-side scores for a run (score.py): per-example COMET-22 and sacrebleu corpus numbers. */
interface ScoresFile {
  comet: Record<string, number>
  cometModel: string
  bleu: number
  chrfpp: number
}

interface RunOpts {
  rep?: number
  force?: boolean
  fresh?: boolean
  /** Smoke test: only the first N examples; the run file is not written. */
  limit?: number
}

// ------------------------------------------------------------------ run

const runPath = (dataset: string, strategy: string, model: string, rep = 0) => join(RESULTS_DIR, dataset, `${strategy}__${slug(model)}${rep ? `__r${rep}` : ''}.json`)
const scoresPath = (p: string) => p.replace(/\.json$/, '.scores.json')

/** Paid-tier models allow 20 requests/min per account; keep them to a trickle. */
const MODEL_CONCURRENCY: Record<string, number> = {
  '@cf/moonshotai/kimi-k2.6': 2,
  '@cf/zai-org/glm-5.3-flash': 3,
  '@cf/zai-org/glm-5.3': 2,
  '@cf/deepseek-ai/deepseek-v4-pro-0813': 2,
}

async function runOne(dataset: string, strategyName: string, modelArg: string, opts: RunOpts = {}): Promise<RunFile> {
  const strategy = getStrategy(strategyName)
  const model = strategy.fixedModel ?? modelArg
  const out = runPath(dataset, strategy.name, model, opts.rep)
  if (!opts.limit && !opts.force && !opts.fresh && existsSync(out)) return JSON.parse(readFileSync(out, 'utf8')) as RunFile
  const ds = loadDataset(dataset)
  const examples0 = opts.limit ? ds.examples.slice(0, opts.limit) : ds.examples
  const { client, rawRun, stats } = cachedClients({ dir: CACHE_DIR, fresh: opts.fresh, rep: opts.rep })
  const concurrency = Number(process.env.EVAL_EXAMPLE_CONCURRENCY ?? MODEL_CONCURRENCY[model] ?? 6)
  const t0 = Date.now()
  const examples = await mapLimit(examples0, concurrency, async (ex) => ({ id: ex.id, chars: ex.src.length, hyp: await strategy.run(ex, { client, rawRun, model }) }))
  const file: RunFile = { dataset, strategy: strategy.name, model, examples, cacheHits: stats.hits, rep: opts.rep ?? 0 }
  if (!opts.limit) {
    mkdirSync(join(RESULTS_DIR, dataset), { recursive: true })
    writeFileSync(out, JSON.stringify(file, null, 1))
  }
  const s = summarize(file, ds)
  console.log(
    `${dataset.padEnd(8)} ${strategy.name.padEnd(12)} ${model.padEnd(44)}${opts.rep ? ` r${opts.rep}` : ''}  ` +
      `chrF++ ${s.chrfpp.toFixed(2)}${ci(s.ci.chrfpp)}${s.comet !== undefined ? `  COMET ${s.comet.toFixed(4)}` : ''}  $/1Mchar ${s.usdPerMChar.toFixed(2).padStart(6)}  err ${s.errors}  trunc ${s.truncated}  ${((Date.now() - t0) / 1000).toFixed(0)}s${stats.hits ? `  (cached ${stats.hits}/${stats.hits + stats.misses})` : ''}`,
  )
  if (opts.limit) for (const e of examples.slice(0, 3)) console.log(`  ${e.id}: ${e.hyp.text.slice(0, 160)}${e.hyp.error ? `  [${e.hyp.error}]` : ''}`)
  return file
}

const ci = (i: Interval | undefined) => (i ? ` [${i.lo.toFixed(1)}–${i.hi.toFixed(1)}]` : '')

// ------------------------------------------------------------------ summary

export interface Summary {
  dataset: string
  strategy: string
  model: string
  n: number
  chrfpp: number
  comet?: number
  /** sacrebleu corpus numbers from score.py (cross-check / BLEU). */
  bleu?: number
  chrfppSacrebleu?: number
  usd: number
  usdPerMChar: number
  neurons: number
  promptTokens: number
  completionTokens: number
  calls: number
  errors: number
  truncated: number
  meanWallMs: number
  p95WallMs: number
  rep: number
  ci: { chrfpp: Interval; comet?: Interval }
  genres: Record<string, { n: number; chrfpp: number; comet?: number }>
  replicates?: { n: number; chrfpp: { mean: number; sd: number }; comet?: { mean: number; sd: number } }
}

function loadScores(f: RunFile): ScoresFile | null {
  const p = scoresPath(runPath(f.dataset, f.strategy, f.model, f.rep))
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as ScoresFile) : null
}

/** Per-example chrF++ statistics and COMET (when scored), in dataset order. */
export function perExample(f: RunFile, ds: Dataset): { ids: string[]; chrf: ChrfStats[]; comet: number[] | null; genres: string[] } {
  const byId = new Map(f.examples.map((e) => [e.id, e]))
  const scores = loadScores(f)
  const out = { ids: [] as string[], chrf: [] as ChrfStats[], comet: scores ? ([] as number[]) : null, genres: [] as string[] }
  for (const g of ds.examples) {
    const ex = byId.get(g.id)
    if (!ex) continue
    if (out.comet && scores?.comet[g.id] === undefined) continue
    out.ids.push(g.id)
    out.chrf.push(chrfStats(ex.hyp.text, g.ref))
    if (out.comet) out.comet.push(scores!.comet[g.id])
    out.genres.push(g.genre ?? 'all')
  }
  return out
}

export function summarize(f: RunFile, ds: Dataset): Summary {
  const pe = perExample(f, ds)
  const all = pe.ids.map((_, i) => i)
  let neurons = 0, pt = 0, ct = 0, calls = 0, chars = 0, errors = 0, truncated = 0
  const walls: number[] = []
  for (const ex of f.examples) {
    neurons += ex.hyp.usage.neurons
    pt += ex.hyp.usage.promptTokens
    ct += ex.hyp.usage.completionTokens
    calls += ex.hyp.calls
    chars += ex.chars
    errors += ex.hyp.errors
    truncated += ex.hyp.truncated
    walls.push(ex.hyp.wallMs)
  }
  walls.sort((a, b) => a - b)
  const usd = neuronsToUsd(neurons)
  const scores = loadScores(f)
  const genres: Summary['genres'] = {}
  for (const g of new Set(pe.genres)) {
    const idx = all.filter((i) => pe.genres[i] === g)
    genres[g] = { n: idx.length, chrfpp: pooledChrf(pe.chrf, idx), comet: pe.comet ? pooledMean(pe.comet, idx) : undefined }
  }
  return {
    dataset: f.dataset,
    strategy: f.strategy,
    model: f.model,
    n: f.examples.length,
    chrfpp: pooledChrf(pe.chrf, all),
    comet: pe.comet ? pooledMean(pe.comet, all) : undefined,
    bleu: scores?.bleu,
    chrfppSacrebleu: scores?.chrfpp,
    usd,
    usdPerMChar: chars ? (usd / chars) * 1e6 : 0,
    neurons,
    promptTokens: pt,
    completionTokens: ct,
    calls,
    errors,
    truncated,
    meanWallMs: walls.reduce((a, b) => a + b, 0) / Math.max(1, walls.length),
    p95WallMs: walls[Math.floor(walls.length * 0.95)] ?? 0,
    rep: f.rep ?? 0,
    ci: { chrfpp: bootstrap(pe.chrf.length, (idx) => pooledChrf(pe.chrf, idx)), comet: pe.comet ? bootstrap(pe.comet.length, (idx) => pooledMean(pe.comet!, idx)) : undefined },
    genres,
  }
}

const cellKey = (r: { dataset: string; strategy: string; model: string }) => `${r.dataset}|${r.strategy}|${r.model}`

function allRunFiles(): Array<{ file: RunFile; ds: Dataset }> {
  const out: Array<{ file: RunFile; ds: Dataset }> = []
  for (const dataset of DATASETS) {
    const dir = join(RESULTS_DIR, dataset)
    if (!existsSync(dir)) continue
    const ds = loadDataset(dataset)
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.scores.json'))) out.push({ file: JSON.parse(readFileSync(join(dir, f), 'utf8')) as RunFile, ds })
  }
  return out
}

function writeSummary(): Summary[] {
  const all = allRunFiles().map(({ file, ds }) => summarize(file, ds))
  const byCell = new Map<string, Summary[]>()
  for (const r of all) byCell.set(cellKey(r), [...(byCell.get(cellKey(r)) ?? []), r])
  const rows: Summary[] = []
  for (const reps of byCell.values()) {
    const base = reps.find((r) => r.rep === 0)
    if (!base) continue
    if (reps.length > 1) {
      const comets = reps.map((r) => r.comet)
      base.replicates = { n: reps.length, chrfpp: meanSd(reps.map((r) => r.chrfpp)), comet: comets.every((c) => c !== undefined) ? meanSd(comets as number[]) : undefined }
    }
    rows.push(base)
  }
  rows.sort((a, b) => a.dataset.localeCompare(b.dataset) || a.strategy.localeCompare(b.strategy) || b.chrfpp - a.chrfpp)
  mkdirSync(RESULTS_DIR, { recursive: true })
  writeFileSync(join(RESULTS_DIR, 'summary.json'), JSON.stringify(rows, null, 1))
  return rows
}

function printGenres(rows: Summary[]) {
  for (const r of rows) {
    const g = Object.entries(r.genres).filter(([k]) => k !== 'all')
    if (g.length < 2) continue
    console.log(`${r.dataset} / ${r.strategy} / ${r.model}: ` + g.map(([k, v]) => `${k} chrF++ ${v.chrfpp.toFixed(1)}${v.comet !== undefined ? ` COMET ${v.comet.toFixed(3)}` : ''} (n=${v.n})`).join('  '))
  }
}

function printTable(rows: Summary[]) {
  const f = (x: number | undefined, d: number, w: number) => (x === undefined ? '-'.padStart(w) : x.toFixed(d).padStart(w))
  let last = ''
  for (const r of rows) {
    const head = `${r.dataset} / ${r.strategy}`
    if (head !== last) {
      console.log(`\n${head}  (n=${r.n})`)
      console.log(`  ${'model'.padEnd(44)} ${'chrF++'.padStart(7)} ${'COMET'.padStart(7)} ${'BLEU'.padStart(6)} ${'$/1Mch'.padStart(7)} ${'ms'.padStart(6)} err trunc`)
      last = head
    }
    const rep = r.replicates ? ` ±${r.replicates.chrfpp.sd.toFixed(1)} (${r.replicates.n} reps)` : ''
    console.log(`  ${r.model.padEnd(44)} ${f(r.chrfpp, 2, 7)} ${f(r.comet, 4, 7)} ${f(r.bleu, 1, 6)} ${f(r.usdPerMChar, 2, 7)} ${f(r.meanWallMs, 0, 6)} ${String(r.errors).padStart(3)} ${String(r.truncated).padStart(5)}${rep}`)
  }
}

// ------------------------------------------------------------------ compare

function replicateFiles(dataset: string, strategy: string, model: string): RunFile[] {
  const out: RunFile[] = []
  for (let rep = 0; existsSync(runPath(dataset, strategy, model, rep)); rep++) out.push(JSON.parse(readFileSync(runPath(dataset, strategy, model, rep), 'utf8')) as RunFile)
  return out
}

/** Paired comparison of two cells on the same examples (replicates pooled as extra pairs). */
function compare(dataset: string, a: string, b: string) {
  const ds = loadDataset(dataset)
  const parse = (cell: string) => {
    const at = cell.indexOf('@')
    if (at < 0) throw new Error(`expected strategy@model, got ${cell}`)
    const strategy = getStrategy(cell.slice(0, at))
    return { strategy: strategy.name, model: strategy.fixedModel ?? cell.slice(at + 1) }
  }
  const [ca, cb] = [parse(a), parse(b)]
  const fa = replicateFiles(dataset, ca.strategy, ca.model)
  const fb = replicateFiles(dataset, cb.strategy, cb.model)
  const reps = Math.min(fa.length, fb.length)
  if (!reps) throw new Error('both cells need a run file (run them first)')
  const xa: ChrfStats[] = [], xb: ChrfStats[] = [], ca_: number[] = [], cb_: number[] = []
  let cometPairs = true
  for (let r = 0; r < reps; r++) {
    const [pa, pb] = [perExample(fa[r], ds), perExample(fb[r], ds)]
    const ib = new Map(pb.ids.map((id, i) => [id, i]))
    pa.ids.forEach((id, i) => {
      const j = ib.get(id)
      if (j === undefined) return
      xa.push(pa.chrf[i])
      xb.push(pb.chrf[j])
      if (pa.comet && pb.comet) (ca_.push(pa.comet[i]), cb_.push(pb.comet[j]))
      else cometPairs = false
    })
  }
  const line = (name: string, d: ReturnType<typeof pairedBootstrap>, digits: number) =>
    console.log(`${name.padEnd(7)} Δ ${d.delta >= 0 ? '+' : ''}${d.delta.toFixed(digits)}  95% [${d.lo.toFixed(digits)}, ${d.hi.toFixed(digits)}]  P(a > b) ${d.pBetter.toFixed(2)}  (${xa.length} pairs, ${reps} rep${reps > 1 ? 's' : ''})`)
  line('chrF++', pairedBootstrap(xa.length, (idx) => pooledChrf(xa, idx), (idx) => pooledChrf(xb, idx)), 2)
  if (cometPairs && ca_.length) line('COMET', pairedBootstrap(ca_.length, (idx) => pooledMean(ca_, idx), (idx) => pooledMean(cb_, idx)), 4)
}

// ------------------------------------------------------------------ score (python)

function score(force: boolean) {
  const jobs: Array<{ run: string; dataset: string; out: string }> = []
  for (const { file } of allRunFiles()) {
    const p = runPath(file.dataset, file.strategy, file.model, file.rep)
    if (!force && existsSync(scoresPath(p))) continue
    jobs.push({ run: p, dataset: join(DATA_DIR, `${file.dataset}.json`), out: scoresPath(p) })
  }
  if (!jobs.length) return console.log('nothing to score')
  const manifest = join(RESULTS_DIR, '.score-manifest.json')
  writeFileSync(manifest, JSON.stringify(jobs))
  console.log(`scoring ${jobs.length} run(s) with ${evalPython()}`)
  execFileSync(evalPython(), ['-I', join(HERE, 'score.py'), manifest], { stdio: 'inherit' })
}

// ------------------------------------------------------------------ sweep grid

export const MODELS = [
  '@cf/moonshotai/kimi-k2.6',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  '@cf/zai-org/glm-5.3-flash',
  '@cf/zai-org/glm-4.7-flash',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/qwen/qwen3-30b-a3b-fp8',
  '@cf/qwen/qwen3.8-27b',
  '@cf/openai/gpt-oss-120b',
  '@cf/openai/gpt-oss-20b',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/nvidia/nemotron-3-120b-a12b',
]

/** Production's prompt is only compared on a few models (the question is the prompt, not the model). */
const APP_PROMPT_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-5.3-flash', '@cf/moonshotai/kimi-k2.6', '@cf/qwen/qwen3.8-27b']

function grid(dataset: DatasetName): Array<[string, string]> {
  const cells: Array<[string, string]> = [['mt', MT_MODEL]]
  for (const m of MODELS) cells.push(['basic', m])
  if (dataset !== 'flores') for (const m of MODELS) cells.push(['contextual', m])
  if (dataset === 'wmt23') for (const m of APP_PROMPT_MODELS) cells.push(['app-initial', m])
  return cells
}

// ------------------------------------------------------------------ main

async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  const flags = new Set(args.filter((a) => a.startsWith('--')))
  const pos = args.filter((a) => !a.startsWith('--'))
  const num = (name: string, dflt: number) => Number(args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt)
  const reps = num('reps', 1)
  if (cmd === 'build') {
    for (const d of pos.length ? (pos as DatasetName[]) : DATASETS) {
      const ds = buildDataset(d)
      const chars = ds.examples.reduce((n, e) => n + e.src.length, 0)
      console.log(`${d}: ${ds.examples.length} examples, ${chars} source chars, genres: ${[...new Set(ds.examples.map((e) => e.genre))].join(', ')}`)
    }
    return
  }
  if (cmd === 'run') {
    const files: RunFile[] = []
    for (let rep = 0; rep < reps; rep++) files.push(await runOne(pos[0], pos[1], pos[2], { force: flags.has('--force'), fresh: flags.has('--fresh'), rep, limit: num('limit', 0) || undefined }))
    if (reps > 1) {
      const ds = loadDataset(pos[0])
      const m = meanSd(files.map((f) => summarize(f, ds).chrfpp))
      console.log(`${reps} replicates: chrF++ ${m.mean.toFixed(2)} ± ${m.sd.toFixed(2)} (mean ± sd)`)
    }
    return
  }
  if (cmd === 'compare') return compare(pos[0], pos[1], pos[2])
  if (cmd === 'score') return score(flags.has('--force'))
  if (cmd === 'sweep') {
    const datasets = (pos.length ? pos : [...DATASETS]) as DatasetName[]
    const only = args.find((a) => a.startsWith('--model='))?.slice('--model='.length)
    const strategyOnly = args.find((a) => a.startsWith('--strategy='))?.slice('--strategy='.length)
    for (const d of datasets) {
      const cells = grid(d).filter(([s, m]) => (!only || m.includes(only)) && (!strategyOnly || s === strategyOnly))
      await mapLimit(cells, flags.has('--slow') ? 1 : 3, async ([s, m]) => {
        try {
          for (let rep = 0; rep < reps; rep++) await runOne(d, s, m, { force: flags.has('--force'), fresh: flags.has('--fresh'), rep })
        } catch (err) {
          console.error(`FAILED ${d} ${s} ${m}: ${err}`)
        }
      })
    }
    writeSummary()
    return
  }
  if (cmd === 'summary') {
    const all = writeSummary()
    console.log(`${all.length} cells summarized → ${join(RESULTS_DIR, 'summary.json')}`)
    return
  }
  if (cmd === 'table') {
    const rows = writeSummary()
    printTable(rows)
    if (flags.has('--genres')) printGenres(rows)
    return
  }
  console.log(`usage: build [datasets] | run <dataset> <strategy> <model> [--reps=N] [--force] [--fresh] [--limit=N] | sweep [datasets] [--model=s] [--strategy=s] [--reps=N] [--slow] | score [--force] | compare <dataset> <strategy@model> <strategy@model> | summary | table [--genres]\ndatasets: ${DATASETS.join(', ')}\nstrategies: ${STRATEGIES.map((s) => `${s.name} (${s.description})`).join('; ')}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
