/**
 * Search-by-meaning eval (issue #17; see README.md). Runs the production code
 * (server/lib/dictionary/meaning.ts, basic.ts) against the local dev database,
 * Workers AI over REST and the real DICT_VECTORS index over the Vectorize REST API.
 *
 *   npm run eval:dictionary-meaning -- backgen [--n=60] [--force]   # build gold/backgen.json from CEDICT
 *   npm run eval:dictionary-meaning -- run [--set=probe,backgen,user] [--model=@cf/…] [--fresh] [--limit=N] [--verbose]
 *
 * --model forces one model for every call (e.g. the fallback, @cf/google/gemma-4-26b-a4b-it). Runs go
 * one query at a time by default (--concurrency=N): MEANING_MODEL allows 20 requests/minute.
 *
 * Systems, per query:
 *   lexical   today's Basic English group (FTS), English queries only
 *   vectors   DICT_VECTORS neighbours alone (meaningSearch with the LLM switched off)
 *   llm       LLM proposals checked against CEDICT (meaningSearch's "ai" results)
 *   meaning   the full merged list the Meaning tab shows
 *
 * Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or the wrangler OAuth login.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mapLimit } from '../../server/lib/map-limit'
import { sqliteD1, localDevDbPath } from '../../server/lib/test/sqlite-d1'
import { basicSearch } from '../../server/lib/dictionary/basic'
import { meaningSearch, MEANING_MODEL, type MeaningResult } from '../../server/lib/dictionary/meaning'
import { embeddingSenses, entryKind } from '../../server/lib/dictionary/vectors'
import { headwordKey } from '../../server/lib/dictionary/entries'
import type { LlmClient } from '../../server/lib/extraction/llm'
import { cachedClients, cloudflareAuth } from '../common/workers-ai'

const HERE = join(process.cwd(), 'eval/dictionary-meaning')
const GOLD_DIR = join(HERE, 'gold')
const DATA_DIR = join(HERE, 'data')
const RESULTS_DIR = join(HERE, 'results')
const INDEX = 'tong-dictionary'
/** Back-generation uses a different model family from MEANING_MODEL (deepseek), so the gold set doesn't echo it. */
const BACKGEN_MODEL = '@cf/google/gemma-4-26b-a4b-it'

type QueryKind = 'word' | 'desc' | 'zh'
interface GoldQuery { q: string; kind: QueryKind; gold: string[]; meaning?: string }
interface GoldFile { description: string; queries: GoldQuery[] }

const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const has = (name: string) => args.includes(`--${name}`)

// ------------------------------------------------------------------ env

function localEnv(): { env: Env; llm: LlmClient; stats: () => string } {
  const dbPath = process.env.DICT_DB ?? localDevDbPath()
  if (!dbPath) throw new Error('No local dev database: run npm run dev once, or set DICT_DB')
  const { client, rawRun, stats } = cachedClients({ dir: join(DATA_DIR, 'cache'), fresh: has('fresh') })
  const { accountId, token } = cloudflareAuth()
  const vectorize = async (path: string, body: unknown) => {
    for (let i = 0; ; i++) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/vectorize/v2/indexes/${INDEX}/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = (await res.json()) as { success?: boolean; result?: unknown; errors?: unknown }
      if (res.ok && json.success) return json.result
      if (i >= 4) throw new Error(`Vectorize ${path}: HTTP ${res.status} ${JSON.stringify(json.errors)}`)
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i))
    }
  }
  const query = async (vector: number[], opts: { topK?: number; filter?: unknown } = {}) =>
    vectorize('query', { vector, topK: opts.topK ?? 5, filter: opts.filter, returnMetadata: 'none', returnValues: false })
  const DICT_VECTORS = {
    query,
    async queryById(id: string, opts: { topK?: number; filter?: unknown } = {}) {
      const [v] = (await vectorize('get_by_ids', { ids: [id] })) as Array<{ values: number[] }>
      return v ? query(v.values, opts) : { count: 0, matches: [] }
    },
  }
  const env = {
    DB: sqliteD1(new DatabaseSync(dbPath, { readOnly: true })),
    AI: { run: (model: string, a: Record<string, unknown>) => rawRun(model, a) },
    DICT_VECTORS,
  } as unknown as Env
  return { env, llm: client, stats: () => `${stats.hits} cached / ${stats.misses} live calls` }
}

const noLlm: LlmClient = { chat: async () => { throw new Error('LLM disabled for the vectors-only system') } }

// ------------------------------------------------------------------ backgen

/**
 * Reverse-dictionary queries written by a different model family from each sampled
 * entry's definitions, without using the definitions' own words: rewards finding
 * the dictionary's entry rather than echoing a model's favourite words.
 */
async function backgen() {
  const out = join(GOLD_DIR, 'backgen.json')
  if (existsSync(out) && !has('force')) throw new Error(`${out} exists (--force to rebuild)`)
  const n = Number(flag('n') ?? 60)
  const { env, llm } = localEnv()
  const pick = async (where: string, count: number) => (await env.DB.prepare(`
      SELECT e.id, e.simplified, e.pinyin, coalesce(f.freq, 0) AS freq,
             (SELECT group_concat(definition, ' / ') FROM dictionary_definition WHERE entry_id = e.id) AS defs
      FROM dictionary_entry e JOIN dictionary_word_freq f ON f.word = e.simplified
      WHERE ${where}
      ORDER BY (e.id * 2654435761) % 1000003 LIMIT ?`).bind(count * 3).all<{ id: number; simplified: string; pinyin: string; freq: number; defs: string }>()).results
  const strata = [
    { label: 'word', where: `length(e.simplified) BETWEEN 2 AND 3 AND f.freq >= 50`, count: Math.round(n * 0.55) },
    { label: 'idiom', where: `length(e.simplified) = 4 AND f.freq >= 3`, count: Math.round(n * 0.25) },
    { label: 'char', where: `length(e.simplified) = 1 AND f.freq >= 200`, count: n - Math.round(n * 0.55) - Math.round(n * 0.25) },
  ]
  const queries: GoldQuery[] = []
  for (const s of strata) {
    const rows = (await pick(s.where, s.count)).filter((r) => {
      const defs = r.defs.split(' / ')
      const kind = entryKind({ simplified: r.simplified, pinyin: r.pinyin, definitions: defs })
      return kind === s.label && embeddingSenses(defs).length > 0
    })
    const made = await mapLimit(rows, 6, async (r) => {
      const senses = embeddingSenses(r.defs.split(' / ')).slice(0, 4)
      const meaning = senses.join('; ')
      const banned = [...new Set((meaning.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !['idiom', 'fig.', 'that', 'with', 'something', 'someone'].includes(w)))]
      const res = await llm.chat({
        model: BACKGEN_MODEL, temperature: 0, maxCompletionTokens: 200,
        messages: [
          { role: 'system', content: 'You write test queries for a reverse dictionary. Reply with JSON {"query": "..."} only.' },
          { role: 'user', content: `A learner wants a Chinese word but doesn't know it. Write what they might type to describe its meaning: one short, natural English phrase (3–10 words), specific enough to point to this meaning.\nDo not use any of these words: ${banned.join(', ') || '(none)'}.\nDo not mention Chinese, characters or pinyin.\n\nMeaning: ${meaning}` },
        ],
      })
      let q = ''
      try { q = String((JSON.parse(res.content!.slice(res.content!.indexOf('{'), res.content!.lastIndexOf('}') + 1)) as { query?: string }).query ?? '') } catch { /* skip */ }
      q = q.trim()
      const leaked = banned.some((w) => new RegExp(`\\b${w.slice(0, Math.max(4, w.length - 2))}`, 'i').test(q))
      return q && !leaked && !/\p{Script=Han}/u.test(q) ? { q, kind: 'desc' as const, gold: [headwordKey(r.simplified)], meaning: `${s.label}: ${meaning}` } : null
    })
    queries.push(...made.filter((x): x is NonNullable<typeof x> => !!x).slice(0, s.count))
  }
  mkdirSync(GOLD_DIR, { recursive: true })
  const file: GoldFile = {
    description: `Back-generated by ${BACKGEN_MODEL} (${new Date().toISOString().slice(0, 10)}): sampled CEDICT entries (words freq ≥ 50, idioms ≥ 3, characters ≥ 200), each described without the words of its own definition. Gold = the sampled entry only (strict: synonyms count as misses).`,
    queries,
  }
  writeFileSync(out, `{\n  "description": ${JSON.stringify(file.description)},\n  "queries": [\n${queries.map((q) => `    ${JSON.stringify(q)}`).join(',\n')}\n  ]\n}\n`)
  console.log(`wrote ${queries.length} queries to ${out}`)
}

// ------------------------------------------------------------------ run

interface Score { hit: number; rr: number; n: number }
const SYSTEMS = ['lexical', 'vectors', 'llm', 'meaning'] as const
type System = (typeof SYSTEMS)[number]

function score(list: string[], gold: string[]): { hit: boolean; rr: number; rank: number } {
  const top = [...new Set(list)].slice(0, 10)
  const rank = top.findIndex((w) => gold.includes(w))
  return { hit: rank >= 0, rr: rank >= 0 ? 1 / (rank + 1) : 0, rank }
}

const words = (rs: MeaningResult[]) => rs.filter((r) => r.source !== 'query').map((r) => headwordKey(r.simplified))

async function run() {
  const sets = (flag('set') ?? 'probe,backgen,user').split(',')
  const { env, llm: baseLlm, stats } = localEnv()
  // --model forces every call (fallback included) onto one model, for a clean comparison;
  // without it, production behaviour: MEANING_MODEL, falling back on errors (its rate limit).
  const forced = flag('model')
  const model = forced ?? MEANING_MODEL
  const llm: LlmClient = forced ? { chat: (req) => baseLlm.chat({ ...req, model: forced }) } : baseLlm
  const table: Record<string, Record<System, Score>> = {}
  const rows: Array<Record<string, unknown>> = []
  let latency = 0
  let latencyN = 0
  for (const set of sets) {
    const path = join(GOLD_DIR, `${set}.json`)
    if (!existsSync(path)) { console.log(`(no ${set}.json — skipped)`); continue }
    let queries = (JSON.parse(readFileSync(path, 'utf8')) as GoldFile).queries
    if (flag('limit')) queries = queries.slice(0, Number(flag('limit')))
    const results = await mapLimit(queries, Number(flag('concurrency') ?? 1), async (gq) => {
      const t0 = Date.now()
      const full = await meaningSearch(env, { q: gq.q }, { llm, timeoutMs: Infinity })
      const ms = Date.now() - t0
      const vec = await meaningSearch(env, { q: gq.q }, { llm: noLlm, timeoutMs: Infinity })
      const lists: Partial<Record<System, string[]>> = {
        meaning: words(full.results),
        llm: words(full.results.filter((r) => r.source === 'ai')),
        vectors: words(vec.results),
      }
      if (gq.kind !== 'zh') {
        const lex = await basicSearch(env, { q: `en:${gq.q}`, limit: 10 })
        lists.lexical = (lex.groups.find((g) => g.kind === 'english')?.results ?? []).map((e) => headwordKey(e.simplified))
      }
      return { gq, lists, ms, degraded: full.degraded }
    })
    for (const r of results) {
      latency += r.ms
      latencyN++
      const row: Record<string, unknown> = { set, q: r.gq.q, kind: r.gq.kind, gold: r.gq.gold, ms: r.ms, degraded: r.degraded }
      for (const sys of SYSTEMS) {
        const list = r.lists[sys]
        if (!list) continue
        const s = score(list, r.gq.gold)
        for (const k of [`${set}/${r.gq.kind}`, `${set}/all`]) {
          const cell = ((table[k] ??= {} as Record<System, Score>)[sys] ??= { hit: 0, rr: 0, n: 0 })
          cell.n++
          cell.rr += s.rr
          if (s.hit) cell.hit++
        }
        row[sys] = { rank: s.rank, top: list.slice(0, 10) }
      }
      rows.push(row)
      if (has('verbose')) {
        console.log(`\n${r.gq.q}  →  ${r.gq.gold.join(' ')}`)
        for (const sys of SYSTEMS) if (r.lists[sys]) console.log(`  ${sys.padEnd(8)} ${(row[sys] as { rank: number }).rank >= 0 ? 'HIT ' : 'miss'} ${r.lists[sys]!.slice(0, 10).join(' ')}`)
      }
    }
  }
  const fmt = (c?: Score) => (c ? `${c.hit}/${c.n} ${(c.rr / c.n).toFixed(2)}` : '-')
  const lines = [`hit@10 / MRR@10 — ${model}; ${stats()}; mean latency ${latencyN ? Math.round(latency / latencyN) : 0} ms (cache hits make this meaningless; use --fresh)`, '']
  lines.push(['set/kind'.padEnd(16), ...SYSTEMS.map((s) => s.padEnd(13))].join(' '))
  for (const [k, cells] of Object.entries(table).sort()) lines.push([k.padEnd(16), ...SYSTEMS.map((s) => fmt(cells[s]).padEnd(13))].join(' '))
  console.log('\n' + lines.join('\n'))
  mkdirSync(RESULTS_DIR, { recursive: true })
  const out = join(RESULTS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeFileSync(out, JSON.stringify({ model, table, rows }, null, 1))
  console.log(`\n${out}`)
}

const cmd = args[0]
if (cmd === 'backgen') await backgen()
else if (cmd === 'run') await run()
else {
  console.log('usage: npm run eval:dictionary-meaning -- backgen [--n=60] [--force] | run [--set=probe,backgen,user] [--fresh] [--limit=N] [--verbose]')
  process.exit(1)
}
