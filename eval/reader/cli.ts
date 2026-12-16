/**
 * Reader eval: the selection popup's Define (server/lib/dictionary/define.ts) and
 * Explain (server/lib/agent/explain.ts), run as production runs them against the
 * local dev database and Workers AI over REST. See README.md.
 *
 *   npm run eval:reader -- define  [--models=@cf/a,@cf/b] [--fresh] [--verbose]
 *   npm run eval:reader -- explain [--models=…] [--judges=…] [--fresh] [--limit=N]
 *
 * define: each case's selection goes through defineTerm with every LLM call forced
 * onto one model; scored against the case's expected word / reading / sense, split
 * or gloss. explain: each case is resolved once by Define (DEFINE_MODEL), then every
 * candidate writes the explanation from the production prompt; two judges from
 * other families score it against the case's key and pitfalls.
 *
 * Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or the wrangler OAuth login.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mapLimit } from '../../server/lib/map-limit'
import { sqliteD1, localDevDbPath } from '../../server/lib/test/sqlite-d1'
import { defineTerm, DEFINE_MODEL, DEFINE_FALLBACK_MODEL, CONTEXT_CHARS, type DefineResponse } from '../../server/lib/dictionary/define'
import {
  explainMessages, cleanExplanation, fetchContextWindow, EXPLAIN_MODEL, EXPLAIN_TEMPERATURE, EXPLAIN_MAX_TOKENS,
} from '../../server/lib/agent/explain'
import { explainRequest, pickedEntry } from '../../shared/dictionary/explain-request'
import type { ChatResult, LlmClient } from '../../server/lib/extraction/llm'
import { cachedClients } from '../common/workers-ai'

const HERE = join(process.cwd(), 'eval/reader')
const DATA_DIR = join(HERE, 'data')
const RESULTS_DIR = join(HERE, 'results')

interface Case {
  id: string
  term: string
  anchor: string
  text?: string
  define?: { expect: 'entry' | 'split' | 'gloss'; word?: string | string[]; pinyin?: string; sense?: string; gloss?: string }
  explain?: { key: string; pitfalls: string }
}

const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const has = (name: string) => args.includes(`--${name}`)
const list = (name: string, dflt: string[]) => flag(name)?.split(',').filter(Boolean) ?? dflt

/** USD per million tokens (input, cached input, output), from the Workers AI model catalogue 2026-12-15. */
const PRICES: Record<string, [number, number, number]> = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': [0.293, 0.293, 2.253],
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': [0.3, 0.006, 1.2],
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': [0.3, 0.006, 1.2],
  '@cf/google/gemma-4-26b-a4b-it': [0.1, 0.05, 0.3],
  '@cf/qwen/qwen3.8-27b': [0.45, 0.05, 3.2],
  '@cf/openai/gpt-oss-120b': [0.35, 0.35, 0.75],
  '@cf/openai/gpt-oss-20b': [0.2, 0.2, 0.3],
  '@cf/zai-org/glm-5.3': [1.4, 0.26, 4.4],
  '@cf/zai-org/glm-4.7-flash': [0.0605, 0.0605, 0.4],
  '@cf/thinkingmachines/inkling-2-small': [0.3, 0.1, 1],
  '@cf/mistralai/mistral-small-3.1-24b-instruct': [0.351, 0.351, 0.555],
  '@cf/meta/llama-4-scout-17b-16e-instruct': [0.27, 0.27, 0.85],
  '@cf/aisingapore/gemma-sea-lion-v4-27b-it': [0.351, 0.351, 0.555],
}
const EXPLAIN_CANDIDATES = Object.keys(PRICES).filter((m) => !m.endsWith('-1017'))
const JUDGES = ['@cf/zai-org/glm-5.3', '@cf/openai/gpt-oss-120b']

function cost(r: ChatResult): number {
  const p = PRICES[r.model]
  if (!p) return NaN
  const fresh = r.usage.promptTokens - r.usage.cachedPromptTokens
  return (fresh * p[0] + r.usage.cachedPromptTokens * p[1] + r.usage.completionTokens * p[2]) / 1e6
}

// ------------------------------------------------------------------ env and cases

function localEnv(): { env: Env; db: DatabaseSync; llm: LlmClient; stats: () => string } {
  const dbPath = process.env.DICT_DB ?? localDevDbPath()
  if (!dbPath) throw new Error('No local dev database: run npm run dev once, or set DICT_DB')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const { client, stats } = cachedClients({ dir: join(DATA_DIR, 'cache'), fresh: has('fresh') })
  return { env: { DB: sqliteD1(db) } as unknown as Env, db, llm: client, stats: () => `cache ${stats.hits} hits / ${stats.misses} calls` }
}

function forced(llm: LlmClient, model: string): LlmClient {
  return { chat: (req) => llm.chat({ ...req, model }) }
}

interface Located {
  c: Case
  before: string
  after: string
  /** Text the Explain prompt sees: the chunk ±2 (DB) or the case's own text. */
  context: () => Promise<string>
}

function locate(env: Env, db: DatabaseSync, c: Case): Located {
  let text = c.text
  let chunk: { id: number; source_document_id: number } | undefined
  if (!text) {
    const row = db.prepare('SELECT id, source_document_id, content FROM text_chunk WHERE instr(content, ?) > 0 LIMIT 1').get(c.anchor) as
      { id: number; source_document_id: number; content: string } | undefined
    if (!row) throw new Error(`${c.id}: anchor ${c.anchor} not found in the local chunks`)
    text = row.content
    chunk = row
  }
  const a = text.indexOf(c.anchor)
  if (a < 0) throw new Error(`${c.id}: anchor not in text`)
  const at = a + c.anchor.indexOf(c.term)
  return {
    c,
    before: text.slice(Math.max(0, at - CONTEXT_CHARS), at),
    after: text.slice(at + c.term.length, at + c.term.length + CONTEXT_CHARS),
    context: async () => (chunk ? (await fetchContextWindow(env, chunk.source_document_id, chunk.id)) ?? text! : text!),
  }
}

function loadCases(): Case[] {
  const all = (JSON.parse(readFileSync(join(HERE, 'gold/cases.json'), 'utf8')) as { cases: Case[] }).cases
  const n = Number(flag('limit'))
  return n > 0 ? all.slice(0, n) : all
}

function save(name: string, data: unknown): string {
  mkdirSync(RESULTS_DIR, { recursive: true })
  const path = join(RESULTS_DIR, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeFileSync(path, JSON.stringify(data, null, 2))
  return path
}

const short = (m: string) => m.replace(/^@cf\/[^/]+\//, '')
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN }

// ------------------------------------------------------------------ define

function defineVerdict(c: Case, res: DefineResponse): { ok: boolean; got: string } {
  const exp = c.define!
  const ai = res.ai
  const pick = pickedEntry(res) ?? (ai ? null : res.entries[0] ?? null)
  const got = ai?.split ? `split ${ai.word}` : pick
    ? `${pick.simplified} ${pick.pinyin}${ai?.senses.length ? ` [${ai.senses.map((i) => pick.definitions[i]).join('; ')}]` : ''}`
    : ai?.gloss ? `gloss: ${ai.gloss}` : res.aiError ? `error: ${res.aiError}` : '(nothing)'
  if (exp.expect === 'split') return { ok: !!ai?.split, got }
  if (exp.expect === 'gloss') return { ok: !!ai && !ai.split && ai.entryId == null && new RegExp(exp.gloss ?? '.', 'i').test(ai.gloss ?? ''), got }
  if (!pick || ai?.split) return { ok: false, got }
  const words = [exp.word ?? c.term].flat()
  const senses = ai?.senses.length ? ai.senses.map((i) => pick.definitions[i] ?? '') : pick.definitions
  const ok = words.includes(pick.simplified) &&
    (!exp.pinyin || pick.pinyin === exp.pinyin) &&
    (!exp.sense || senses.some((s) => new RegExp(exp.sense!, 'i').test(s)))
  return { ok, got }
}

async function runDefine() {
  const { env, db, llm, stats } = localEnv()
  const cases = loadCases().filter((c) => c.define)
  const models = list('models', [DEFINE_MODEL, DEFINE_FALLBACK_MODEL])
  const located = cases.map((c) => locate(env, db, c))
  const out: Record<string, Array<{ id: string; ok: boolean; got: string; ms: number }>> = {}
  for (const model of models) {
    // Two at a time: deepseek allows 20 requests a minute.
    out[model] = await mapLimit(located, 2, async (l) => {
      const t = Date.now()
      const res = await defineTerm(env, { term: l.c.term, before: l.before, after: l.after, ai: true }, { llm: forced(llm, model), timeoutMs: Infinity })
      return { id: l.c.id, ...defineVerdict(l.c, res), ms: Date.now() - t }
    })
  }
  console.log(`\nDefine: ${cases.length} cases (${stats()})\n`)
  console.log(`| case | ${models.map(short).join(' | ')} |`)
  console.log(`|---|${models.map(() => '---').join('|')}|`)
  for (const [i, c] of cases.entries()) {
    console.log(`| ${c.id} | ${models.map((m) => `${out[m]![i]!.ok ? '✓' : '✗'} ${out[m]![i]!.got.slice(0, 40)}`).join(' | ')} |`)
  }
  console.log(`| **correct** | ${models.map((m) => `**${out[m]!.filter((r) => r.ok).length}/${cases.length}**`).join(' | ')} |`)
  console.log(`\nresults: ${save('define', out)}`)
}

// ------------------------------------------------------------------ explain

interface Judgement { accuracy: number; insight: number; clarity: number; errors: string[] }

function judgeMessages(l: Located, definition: string, explanation: string) {
  const c = l.c
  return [
    { role: 'system' as const, content: 'You grade explanations written for a learner of Chinese reading a text. Be strict and specific. Reply with JSON only.' },
    {
      role: 'user' as const,
      content: `The learner selected "${c.term}" in: …${l.before}【${c.term}】${l.after}…

The dictionary definition they were shown:
${definition}

Reference notes (what a correct explanation conveys): ${c.explain!.key}
Known pitfalls: ${c.explain!.pitfalls}

Explanation to grade:
"""${explanation}"""

Score 1–5 each:
- accuracy: every claim about meaning, grammar and the text is correct (any wrong claim about the meaning: at most 2; a minor inaccuracy: at most 4).
- insight: explains how the word works in this sentence beyond the dictionary gloss (the sense that applies and why, structure, nuance).
- clarity: direct, compact (2–3 sentences), no filler, right for a learner.
Reply with JSON: {"accuracy": n, "insight": n, "clarity": n, "errors": ["<each wrong or misleading claim>"]}`,
    },
  ]
}

function parseJudgement(content: string | null): Judgement | null {
  try {
    const s = cleanExplanation(content)
    const j = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)) as Partial<Judgement>
    const n = (v: unknown) => (typeof v === 'number' && v >= 1 && v <= 5 ? v : NaN)
    const r = { accuracy: n(j.accuracy), insight: n(j.insight), clarity: n(j.clarity), errors: Array.isArray(j.errors) ? j.errors.map(String) : [] }
    return Number.isNaN(r.accuracy + r.insight + r.clarity) ? null : r
  } catch {
    return null
  }
}

async function runExplain() {
  const { env, db, llm, stats } = localEnv()
  const cases = loadCases().filter((c) => c.explain)
  const models = list('models', EXPLAIN_CANDIDATES)
  const judges = list('judges', JUDGES)

  // Resolve every case once, as the popup would (Define with its production model).
  const prepared = await mapLimit(cases, 2, async (c) => {
    const l = locate(env, db, c)
    const res = await defineTerm(env, { term: c.term, before: l.before, after: l.after, ai: true }, { llm, timeoutMs: Infinity })
    const req = explainRequest(res)
    const params = { term: c.term, before: l.before, after: l.after, ...req }
    const messages = explainMessages(params, await l.context())
    const definition = messages[1]!.content.split('\n\nOther dictionary entries')[0]!.split('\n').slice(1).join('\n')
    return { l, messages, definition }
  })

  type Row = { id: string; model: string; explanation: string; finish: string | null; ms: number; usd: number; judgements: Array<Judgement | null> }
  const rows: Row[] = []
  await mapLimit(models, 6, async (model) => {
    const r = await mapLimit(prepared, 2, async (p) => {
      try {
        const res = await llm.chat({ model, messages: p.messages, temperature: EXPLAIN_TEMPERATURE, maxCompletionTokens: EXPLAIN_MAX_TOKENS, json: false })
        return { id: p.l.c.id, model, explanation: cleanExplanation(res.content), finish: res.finishReason, ms: res.latencyMs, usd: cost(res), judgements: [] as Array<Judgement | null> }
      } catch (err) {
        return { id: p.l.c.id, model, explanation: `ERROR ${err instanceof Error ? err.message : String(err)}`, finish: 'error', ms: NaN, usd: 0, judgements: [] as Array<Judgement | null> }
      }
    })
    rows.push(...r)
  })

  await mapLimit(rows, 8, async (row) => {
    const p = prepared.find((x) => x.l.c.id === row.id)!
    row.judgements = await Promise.all(judges.map(async (j) => {
      if (row.finish === 'error' || !row.explanation) return null
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await llm.chat({ model: j, messages: judgeMessages(p.l, p.definition, row.explanation), temperature: 0, maxCompletionTokens: 800, json: true }).catch(() => null)
        const parsed = parseJudgement(res?.content ?? null)
        if (parsed) return parsed
      }
      return null
    }))
  })

  // Report.
  const avg = (xs: number[]) => { const v = xs.filter((x) => !Number.isNaN(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN }
  const summary = models.map((model) => {
    const mine = rows.filter((r) => r.model === model)
    const per = (k: keyof Omit<Judgement, 'errors'>, j?: number) =>
      avg(mine.flatMap((r) => r.judgements.filter((_, i) => j === undefined || i === j).map((x) => x?.[k] ?? NaN)))
    const overall = avg(mine.map((r) => avg(r.judgements.map((x) => (x ? (x.accuracy + x.insight + x.clarity) / 3 : NaN)))))
    return {
      model,
      overall,
      accuracy: per('accuracy'), insight: per('insight'), clarity: per('clarity'),
      byJudge: judges.map((_, j) => avg([per('accuracy', j), per('insight', j), per('clarity', j)])),
      wrong: mine.filter((r) => r.judgements.some((x) => x && x.accuracy <= 2)).length,
      failed: mine.filter((r) => r.finish === 'error' || !r.explanation).length,
      truncated: mine.filter((r) => r.finish === 'length').length,
      words: avg(mine.map((r) => r.explanation.split(/\s+/).length)),
      medianMs: median(mine.map((r) => r.ms).filter((x) => !Number.isNaN(x))),
      usdPer1k: avg(mine.map((r) => r.usd)) * 1000,
    }
  }).sort((a, b) => b.overall - a.overall)

  console.log(`\nExplain: ${prepared.length} cases × ${models.length} models; judges ${judges.map(short).join(', ')} (${stats()})\n`)
  console.log(`| model | overall | accuracy | insight | clarity | ${judges.map((j) => short(j)).join(' | ')} | wrong (acc ≤ 2) | failed / cut | words | median s | $ / 1k |`)
  console.log(`|---|---|---|---|---|${judges.map(() => '---').join('|')}|---|---|---|---|---|`)
  const f = (x: number, d = 2) => (Number.isNaN(x) ? '–' : x.toFixed(d))
  for (const s of summary) {
    console.log(`| ${short(s.model)} | **${f(s.overall)}** | ${f(s.accuracy)} | ${f(s.insight)} | ${f(s.clarity)} | ${s.byJudge.map((x) => f(x)).join(' | ')} | ${s.wrong} | ${s.failed} / ${s.truncated} | ${f(s.words, 0)} | ${f(s.medianMs / 1000, 1)} | ${f(s.usdPer1k, 3)} |`)
  }
  const path = save('explain', { judges, cases: prepared.map((p) => ({ id: p.l.c.id, definition: p.definition })), summary, rows })
  // Every explanation side by side, for reading.
  const md = prepared.map((p) => [
    `## ${p.l.c.id}: ${p.l.c.term}\n\n…${p.l.before.slice(-30)}【${p.l.c.term}】${p.l.after.slice(0, 30)}…\n\nKey: ${p.l.c.explain!.key}\n`,
    ...summary.map((s) => {
      const r = rows.find((x) => x.id === p.l.c.id && x.model === s.model)!
      const sc = r.judgements.map((j) => (j ? `${j.accuracy}/${j.insight}/${j.clarity}` : '–')).join(' ')
      return `- **${short(s.model)}** (${sc}): ${r.explanation.replace(/\s+/g, ' ')}`
    }),
  ].join('\n')).join('\n\n')
  writeFileSync(path.replace(/\.json$/, '.md'), md)
  console.log(`\nresults: ${path} (+ .md with every explanation)`)
  console.log(`current EXPLAIN_MODEL: ${EXPLAIN_MODEL}`)
}

const cmd = args[0]
if (cmd === 'define') await runDefine()
else if (cmd === 'explain') await runExplain()
else {
  console.error('usage: eval:reader -- define | explain  (see eval/reader/cli.ts)')
  process.exit(1)
}
