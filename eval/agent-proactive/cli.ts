/**
 * Proactive-turn eval for the translation agent (issue #12): replays fixture action streams through the agent's
 * proactive turn — production's prompt builder, tools, guards and tool loop (AI SDK + workers-ai-provider) — against
 * the local dev database and Workers AI over REST, and scores what each turn surfaces. See README.md.
 *
 *   npm run eval:agent-proactive -- [--models=@cf/a,@cf/b] [--prompts=baseline,context] [--reps=2]
 *                                   [--cases=id,id] [--concurrency=4] [--fresh] [--verbose]
 *
 * Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or the wrangler OAuth login.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateText, stepCountIs, type ToolSet } from 'ai'
import { createWorkersAI } from 'workers-ai-provider'
import { mapLimit } from '../../server/lib/map-limit'
import { sqliteD1, localDevDbPath } from '../../server/lib/test/sqlite-d1'
import { reduceFocusBatch, type ActionEvent } from '../../server/lib/agent/actions'
import {
  PROACTIVE_MAX_STEPS, PROACTIVE_USER_PROMPT, describePending, passagesFor, summarizeRecentActions, type PassageContext,
} from '../../server/lib/agent/proactivity'
import { createSelfTools, createUserFacingTools, createInvestigateTool } from '../../server/lib/agent/tools'
import {
  findPendingDuplicate, makeSuggestion, translationSuggestionProblem, type Suggestion, type SuggestionPayload,
} from '../../server/lib/agent/suggestions'
import { cachedClients } from '../common/workers-ai'
import { applyDraftSpec, judge, type Case, type JudgeContext, type Passage, type TurnOutcome, type Verdict } from './score'
import { gateFires, promptFor, type GateVariant, type PromptVariant } from './variants'

const HERE = join(process.cwd(), 'eval/agent-proactive')
const DATA_DIR = join(HERE, 'data')
const RESULTS_DIR = join(HERE, 'results')

const args = process.argv.slice(2)
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const has = (name: string) => args.includes(`--${name}`)
const list = (name: string, dflt: string[]) => flag(name)?.split(',').filter(Boolean) ?? dflt

/** USD per million tokens (input, cached input, output), from the Workers AI catalogue 2026-12-20. */
const PRICES: Record<string, [number, number, number]> = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': [0.293, 0.293, 2.253],
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': [0.3, 0.006, 1.2],
  '@cf/google/gemma-4-26b-a4b-it': [0.1, 0.05, 0.3],
  '@cf/qwen/qwen3.8-27b': [0.45, 0.05, 3.2],
  '@cf/openai/gpt-oss-120b': [0.35, 0.35, 0.75],
  '@cf/thinkingmachines/inkling-2-small': [0.3, 0.1, 1],
  '@cf/mistralai/mistral-small-3.1-24b-instruct': [0.351, 0.351, 0.555],
  '@cf/meta/llama-4-scout-17b-16e-instruct': [0.27, 0.27, 0.85],
  '@cf/zai-org/glm-5.3': [1.4, 0.26, 4.4],
}
const DEFAULT_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/qwen/qwen3.8-27b',
  '@cf/openai/gpt-oss-120b',
  '@cf/thinkingmachines/inkling-2-small',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
]
const GATES: GateVariant[] = ['any', 'strong']
const short = (m: string) => m.replace(/^@cf\/[^/]+\//, '')
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN }

// ------------------------------------------------------------------ fixtures on the local database

function loadCases(): Case[] {
  const all = (JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')) as { cases: Case[] }).cases
  const only = list('cases', [])
  return only.length ? all.filter((c) => only.includes(c.id)) : all
}

/** The case's actions with deterministic timestamps (they are part of the prompt, hence of the cache key). */
function actionsOf(c: Case): ActionEvent[] {
  return c.actions.map((a, i) => ({ ...a, at: `2026-12-20T10:00:${String(i).padStart(2, '0')}.000Z` }) as ActionEvent)
}

/**
 * A chunk's source and its latest AI draft: the stable baseline every case edits. Not loadPassage's latest draft,
 * because other sessions' e2e tests write drafts to the shared local database.
 */
function basePassage(db: DatabaseSync, documentId: number, chunkId: number): PassageContext | null {
  const row = db.prepare(
    `SELECT c.content AS source,
       (SELECT t.content FROM translation_chunk t WHERE t.text_chunk_id = c.id AND t.stream_id IS NULL AND t.translator LIKE 'ai:%' ORDER BY t.draft_number DESC LIMIT 1) AS draft
     FROM text_chunk c WHERE c.id = ? AND c.source_document_id = ?`,
  ).get(chunkId, documentId) as { source: string; draft: string | null } | undefined
  return row ? { documentId, chunkId, source: row.source, draft: row.draft, translator: row.draft ? 'ai:gemma4' : null } : null
}

interface CaseWorld {
  passage: (documentId: number, chunkId: number) => Promise<PassageContext | null>
  pending: Suggestion[]
  judgeCtx: JudgeContext
  env: Env
}

/** The case's world: the local DB with the case's draft overrides, pending suggestions and lexicon. */
async function caseWorld(db: DatabaseSync, c: Case): Promise<CaseWorld> {
  const d1 = sqliteD1(db)
  const overridden = async (documentId: number, chunkId: number): Promise<PassageContext | null> => {
    const base = basePassage(db, documentId, chunkId)
    if (!base) return null
    const spec = c.drafts?.[String(chunkId)]
    if (spec === undefined) return base
    if (spec === null) return { ...base, draft: null, translator: null }
    if (!base.draft) throw new Error(`${c.id}: chunk ${chunkId} has no local draft to edit`)
    return { ...base, draft: applyDraftSpec(base.draft, spec, `${c.id}/${chunkId}`), translator: spec.translator }
  }
  const pending = await Promise.all((c.pending ?? []).map(async (p, i) => {
    let payload = p as unknown as SuggestionPayload
    if (p.kind === 'translation') {
      const { draft, ...rest } = p as { draft: Parameters<typeof applyDraftSpec>[1] } & Record<string, unknown>
      const base = basePassage(db, rest.documentId as number, rest.chunkId as number)
      payload = { ...rest, translation: applyDraftSpec(base?.draft ?? '', draft, `${c.id}/pending`) } as SuggestionPayload
    }
    return makeSuggestion({ id: `pending-${i}`, createdAt: '2026-12-20T09:00:00.000Z', payload })
  }))

  const [documentId] = c.focus
  const chunks = db.prepare('SELECT id, content FROM text_chunk WHERE source_document_id = ?').all(documentId) as Array<{ id: number; content: string }>
  const passages = new Map<number, Passage>()
  for (const ch of chunks) {
    const p = await overridden(documentId, ch.id)
    if (p) passages.set(ch.id, { source: p.source, draft: p.draft })
  }
  const actions = actionsOf(c)
  const known = [...chunks.map((ch) => ch.content), ...actions.flatMap((a) => ('term' in a ? [a.term] : 'question' in a ? [a.question] : []))].join('\n')

  const lexicon = (c.lexicon ?? []).map((e) => ({ ...e, id: 0 }))
  const env = {
    DB: d1,
    LEXICON: { idFromName: () => 'eval', get: () => ({ getAll: async () => lexicon }) },
  } as unknown as Env
  return { passage: overridden, pending, judgeCtx: { known, passages }, env }
}

/** Production's tools on the eval world. Semantic search has no Vectorize locally: substring search over the document instead. */
function toolsFor(world: CaseWorld, db: DatabaseSync, documentId: number, captured: TurnOutcome): ToolSet {
  const self = createSelfTools({ env: world.env, userId: 'eval', documentId })
  const semantic = self.semanticChunkSearch!
  return {
    ...self,
    semanticChunkSearch: {
      ...semantic,
      execute: async ({ query, scopeToCurrentDocument, topK }: { query: string; scopeToCurrentDocument?: boolean; topK?: number }) => {
        const rows = db.prepare(`SELECT id, source_document_id, content FROM text_chunk WHERE instr(content, ?) > 0 ${scopeToCurrentDocument ? 'AND source_document_id = ?' : ''} LIMIT ?`)
          .all(...(scopeToCurrentDocument ? [query, documentId, topK ?? 8] : [query, topK ?? 8])) as Array<{ id: number; source_document_id: number; content: string }>
        return rows.map((r) => ({ chunkId: r.id, documentId: r.source_document_id, content: r.content, score: 1 }))
      },
    } as typeof semantic,
    ...createUserFacingTools({
      addSuggestion: (payload) => {
        const all = [...world.pending, ...captured.suggestions.map((p, i) => makeSuggestion({ id: `new-${i}`, createdAt: '', payload: p }))]
        const dup = findPendingDuplicate(all, payload)
        if (dup) { captured.duplicates++; return dup.id }
        captured.suggestions.push(payload)
        return `new-${captured.suggestions.length - 1}`
      },
      checkTranslation: async (docId, chunkId, translation) => {
        const problem = translationSuggestionProblem(translation, await world.passage(docId, chunkId))
        if (problem) captured.rejected++
        return problem
      },
    }),
    ...createInvestigateTool(async (goal) => { captured.investigations.push(goal); return `branch-${captured.investigations.length}` }),
  }
}

// ------------------------------------------------------------------ one turn

interface TurnRecord {
  caseId: string
  model: string
  prompt: PromptVariant
  rep: number
  outcome: TurnOutcome
  usd: number
  steps: number
  /** Gate decisions for this case. */
  gates: Record<GateVariant, boolean>
}

type RawRun = (model: string, args: Record<string, unknown>) => Promise<unknown>

async function runTurn(db: DatabaseSync, c: Case, model: string, prompt: PromptVariant, rep: number, rawRun: RawRun): Promise<TurnRecord> {
  const world = await caseWorld(db, c)
  const actions = actionsOf(c)
  const focus = reduceFocusBatch({ documentId: c.focus[0], chunkId: c.focus[1], updatedAt: '2026-12-20T09:59:00.000Z' }, actions)
  const passages = (await Promise.all(passagesFor(actions, focus).map((p) => world.passage(p.documentId, p.chunkId))))
    .filter((p): p is PassageContext => p != null)
  const system = promptFor(prompt, focus, summarizeRecentActions(actions), world.pending.map(describePending), passages)
  const outcome: TurnOutcome = { fired: true, suggestions: [], rejected: 0, duplicates: 0, investigations: [], toolCalls: [], text: '' }
  const gates = Object.fromEntries(GATES.map((g) => [g, gateFires(g, actions)])) as Record<GateVariant, boolean>

  let usd = 0
  let steps = 0
  try {
    const workersai = createWorkersAI({ binding: { run: (m: string, inputs: Record<string, unknown>) => rawRun(m, inputs) } as unknown as Ai })
    const r = await generateText({
      model: workersai(model as Parameters<typeof workersai>[0]),
      system,
      prompt: PROACTIVE_USER_PROMPT,
      tools: toolsFor(world, db, c.focus[0], outcome),
      stopWhen: stepCountIs(PROACTIVE_MAX_STEPS),
    })
    outcome.text = r.text
    outcome.toolCalls = r.steps.flatMap((s) => s.toolCalls.map((t) => t.toolName))
    steps = r.steps.length
    const p = PRICES[model]
    const u = r.totalUsage
    if (p) usd = (((u.inputTokens ?? 0) - (u.cachedInputTokens ?? 0)) * p[0] + (u.cachedInputTokens ?? 0) * p[1] + (u.outputTokens ?? 0) * p[2]) / 1e6
  } catch (err) {
    outcome.error = err instanceof Error ? err.message : String(err)
  }
  return { caseId: c.id, model, prompt, rep, outcome, usd, steps, gates }
}

/** A tool call the model wrote as text instead of calling it (it never runs). */
const LEAKED_CALL = /"(name|function)"\s*:\s*"(suggestTranslation|askUser|suggestCreateEntity|suggestDeleteEntity|investigate|dictionarySearch)"|<tool_call>|\[TOOL_CALLS\]/

// ------------------------------------------------------------------ report

interface Row {
  model: string; prompt: PromptVariant; gate: GateVariant
  turns: number; pass: number; negPass: number; negN: number; posFixed: number; posN: number
  noise: number; meta: number; halluc: number; rejected: number; leaked: number; errors: number; fired: number
  usdPer1k: number; changed: number
}

function aggregate(records: TurnRecord[], cases: Map<string, Case>, verdicts: Map<TurnRecord, Record<GateVariant, Verdict>>): Row[] {
  const rows: Row[] = []
  const keys = [...new Set(records.map((r) => `${r.model}|${r.prompt}`))]
  for (const key of keys) {
    const [model, prompt] = key.split('|') as [string, PromptVariant]
    const rs = records.filter((r) => r.model === model && r.prompt === prompt)
    for (const gate of GATES) {
      const vs = rs.map((r) => ({ r, v: verdicts.get(r)![gate], fired: r.gates[gate] }))
      const neg = vs.filter(({ r }) => cases.get(r.caseId)!.expect === 'none')
      const pos = vs.filter(({ r }) => cases.get(r.caseId)!.expect !== 'none')
      const firedTurns = vs.filter((x) => x.fired)
      rows.push({
        model, prompt, gate, turns: vs.length,
        pass: vs.filter((x) => x.v.pass).length,
        negPass: neg.filter((x) => x.v.pass).length, negN: neg.length,
        posFixed: pos.filter((x) => x.v.pass).length, posN: pos.length,
        noise: firedTurns.reduce((n, x) => n + x.v.noise, 0),
        meta: firedTurns.reduce((n, x) => n + x.v.metaQuestions, 0),
        halluc: firedTurns.reduce((n, x) => n + x.v.hallucinated.length, 0),
        rejected: firedTurns.reduce((n, x) => n + x.r.outcome.rejected, 0),
        leaked: firedTurns.filter((x) => LEAKED_CALL.test(x.r.outcome.text)).length,
        errors: firedTurns.filter((x) => x.r.outcome.error).length,
        fired: firedTurns.length,
        usdPer1k: (firedTurns.reduce((n, x) => n + x.r.usd, 0) / vs.length) * 1000,
        changed: median(pos.flatMap((x) => (x.v.changed != null ? [x.v.changed] : []))),
      })
    }
  }
  return rows.sort((a, b) => b.pass - a.pass || a.noise - b.noise)
}

function table(rows: Row[]): string {
  const head = '| model | prompt | gate | pass | do nothing right | fixes found | noise | meta-q | halluc. | guard rejects | leaked calls | errors | $ / 1k turns | changed (median) |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
  const body = rows.map((r) => `| ${short(r.model)} | ${r.prompt} | ${r.gate} | ${(r.pass / r.turns * 100).toFixed(0)}% | ${r.negPass}/${r.negN} | ${r.posFixed}/${r.posN} | ${r.noise} | ${r.meta} | ${r.halluc} | ${r.rejected} | ${r.leaked} | ${r.errors} | ${r.usdPer1k.toFixed(2)} | ${Number.isNaN(r.changed) ? '–' : `${(r.changed * 100).toFixed(0)}%`} |`)
  return [head, ...body].join('\n')
}

// ------------------------------------------------------------------ main

async function main() {
  const dbPath = process.env.DICT_DB ?? localDevDbPath()
  if (!dbPath) throw new Error('No local dev database: run npm run dev once, or set DICT_DB')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const cases = loadCases()
  const models = list('models', DEFAULT_MODELS)
  const prompts = list('prompts', ['baseline', 'context']) as PromptVariant[]
  const reps = Number(flag('reps') ?? 2)
  const concurrency = Number(flag('concurrency') ?? 4)

  for (const c of cases) await caseWorld(db, c) // fail fast when a fixture no longer applies to the local DB

  const runs = Array.from({ length: reps }, (_, rep) => cachedClients({ dir: join(DATA_DIR, 'cache'), rep, fresh: has('fresh') }))
  // Interleave models so one model's rate limit does not stall the rest.
  const jobs = cases.flatMap((c) => prompts.flatMap((prompt) => Array.from({ length: reps }, (_, rep) => models.map((model) => ({ c, model, prompt, rep }))).flat()))
  let done = 0
  const records = await mapLimit(jobs, concurrency, async ({ c, model, prompt, rep }) => {
    const r = await runTurn(db, c, model, prompt, rep, runs[rep]!.rawRun)
    done++
    if (has('verbose') || done % 20 === 0) console.error(`${done}/${jobs.length} ${c.id} ${short(model)} ${prompt}#${rep}: ${r.outcome.error ? 'ERROR' : r.outcome.toolCalls.join(',') || '(nothing)'}`)
    return r
  })

  const byId = new Map(cases.map((c) => [c.id, c]))
  const verdicts = new Map<TurnRecord, Record<GateVariant, Verdict>>()
  for (const r of records) {
    const world = await caseWorld(db, byId.get(r.caseId)!)
    verdicts.set(r, Object.fromEntries(GATES.map((g) => {
      const outcome = r.gates[g] ? r.outcome : { ...r.outcome, fired: false, suggestions: [], investigations: [], error: undefined }
      return [g, judge(byId.get(r.caseId)!, outcome, world.judgeCtx)]
    })) as Record<GateVariant, Verdict>)
  }

  const rows = aggregate(records, byId, verdicts)
  console.log(table(rows))
  console.log(runs.map((r, i) => `rep ${i}: cache ${r.stats.hits} hits / ${r.stats.misses} calls`).join('; '))

  mkdirSync(RESULTS_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  writeFileSync(join(RESULTS_DIR, `run-${stamp}.json`), JSON.stringify({ rows, records: records.map((r) => ({ ...r, verdicts: verdicts.get(r) })) }, null, 2))
  const detail = records.map((r) => {
    const v = verdicts.get(r)!.any
    const out = r.outcome.suggestions.map((s) => `  - ${s.kind}${'chunkId' in s ? ` @${s.chunkId}` : ''}: ${s.kind === 'translation' ? s.translation.slice(0, 160).replace(/\n/g, ' ') : s.kind === 'question' ? s.question : s.kind === 'entity-create' ? `${s.entityType} ${s.text}` : s.label ?? s.entityId}`)
    return `### ${r.caseId} · ${short(r.model)} · ${r.prompt}#${r.rep} · ${v.pass ? 'PASS' : 'FAIL'}\n${v.reasons.length ? `reasons: ${v.reasons.join('; ')}\n` : ''}tools: ${r.outcome.toolCalls.join(', ') || '(none)'}\n${out.join('\n')}${r.outcome.text ? `\ntext: ${r.outcome.text.slice(0, 300).replace(/\n/g, ' ')}` : ''}`
  })
  writeFileSync(join(RESULTS_DIR, `run-${stamp}.md`), `${table(rows)}\n\n${detail.join('\n\n')}\n`)
  console.log(`results/run-${stamp}.{json,md}`)
}

main().catch((err) => { console.error(err); process.exit(1) })
