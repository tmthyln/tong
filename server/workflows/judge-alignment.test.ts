/**
 * The loop from a stored alignment to the translation agent, on the real schema with the judge and the agent faked:
 * judge every pending claim, store verdicts over the alignment they were made of, hand confirmed issues over once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { insertDocument, migratedDb, sqliteD1 } from '../lib/test/sqlite-d1'
import { classifyAlignment } from '../../shared/alignment/classify'
import { validatedIssues } from '../../shared/alignment/judgement'
import type { AlignmentClassification } from '../../shared/alignment/types'

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}))
const agent = vi.hoisted(() => ({ followUpAlignmentIssues: vi.fn() }))
vi.mock('agents', () => ({ getAgentByName: async () => agent }))
/** The judge: “三 -> two” is a mistranslation of a right pair, unless `verdict` says otherwise; everything else is fine. */
const verdict = vi.hoisted(() => ({ mispaired: 0.01, onAsk: null as null | (() => void) }))
vi.mock('../lib/alignment-judge', async (orig) => ({
  ...(await orig<object>()),
  askJudge: async (_env: unknown, _judge: string, state: string, questions: Record<string, unknown>) => {
    verdict.onAsk?.()
    const bad = state.includes('[[三]]')
    const q = Object.keys(questions)[0]
    const answers = q === 'rel' ? { rel: { equivalent: bad ? 0.005 : 0.99, partial: 0.001, paraphrase: 0.001, mistranslated: bad ? 0.99 : 0.001, function: 0.001 }, back: bad ? 0.02 : 0.98 }
      : q === 'pair' ? { pair: { mispaired: verdict.mispaired, error: 1 - verdict.mispaired, fine: 0 } }
        : q === 'which' ? { which: { none: 1 } } : { info: 0.05 }
    return { answers, tokens: 500 }
  },
}))

const { JudgeAlignmentWorkflow } = await import('./judge-alignment')

// 三 ("three") rendered as "two": the number check flags it.
const src = '我有三本书', tgt = 'I have two books'
const words = { srcWords: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]] as Array<[number, number]>, tgtWords: [[0, 1], [2, 6], [7, 10], [11, 16]] as Array<[number, number]>,
  links: [[0, 0, 0.99], [1, 1, 0.98], [2, 2, 0.97], [4, 3, 0.96]] as Array<[number, number, number]> }

function store(db: DatabaseSync, chunkId: number, draft = tgt, followedUp: string[] | null = null) {
  const c = classifyAlignment({ srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en', ...words, entities: [] })
  db.prepare("INSERT INTO translation_chunk (text_chunk_id, content, translator, draft_number, date_created) VALUES (?, ?, 'user:tester', 1, '2026-01-01')").run(chunkId, draft)
  db.prepare(
    `INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created, source_text, target_text, classification, followed_up)
     VALUES (?, 'e52b-q4e', 's1', 't1', ?, '2026-01-01', ?, ?, ?, ?)`,
  ).run(chunkId, JSON.stringify(words), src, tgt, JSON.stringify(c), followedUp && JSON.stringify(followedUp))
}
const stored = (db: DatabaseSync) => {
  const r = db.prepare('SELECT classification, followed_up FROM chunk_alignment ORDER BY text_chunk_id LIMIT 1').get() as { classification: string; followed_up: string | null }
  return { c: JSON.parse(r.classification) as AlignmentClassification, followed: JSON.parse(r.followed_up ?? '[]') as string[] }
}

async function runJudge(db: DatabaseSync, documentId: number, chunkIds?: number[]) {
  const wf = new JudgeAlignmentWorkflow({} as ExecutionContext, { DB: sqliteD1(db), TRANSLATION_AGENT: {} } as unknown as Env)
  const steps: string[] = []
  // a step is retried like the Workflows runtime does (retries: 2), without the delays
  const step = { do: async (name: string, a: unknown, b?: unknown) => {
    steps.push(name)
    const fn = (typeof a === 'function' ? a : b) as () => Promise<unknown>
    const tries = typeof a === 'function' ? 1 : 3
    for (let i = 1; ; i++) {
      try { return await fn() } catch (e) { if (i === tries) throw e }
    }
  } }
  await wf.run({ payload: { documentId, userId: 'user:tester', chunkIds, runId: null, capUsd: 1, judge: 'glide' } } as never, step as never)
  return steps
}

describe('JudgeAlignmentWorkflow', () => {
  beforeEach(() => {
    verdict.mispaired = 0.01
    verdict.onAsk = null
    agent.followUpAlignmentIssues.mockReset().mockResolvedValue({ outcome: 'suggested', suggestionId: 's' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('confirms the issue, stores the verdict and hands it to the agent once', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    await runJudge(db, documentId, [chunkId!])

    expect(validatedIssues(stored(db).c).map((i) => i.kind)).toEqual(['number'])
    expect(agent.followUpAlignmentIssues).toHaveBeenCalledTimes(1)
    expect(agent.followUpAlignmentIssues.mock.calls[0]![0]).toMatchObject({ documentId, chunkId, sourceText: src, draft: tgt, issues: [{ kind: 'number' }] })
    expect(stored(db).followed).toHaveLength(1)

    await runJudge(db, documentId)
    expect(agent.followUpAlignmentIssues).toHaveBeenCalledTimes(1)
  })

  it('hands the issues over once when two runs overlap', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    await Promise.all([runJudge(db, documentId), runJudge(db, documentId, [chunkId!])])
    expect(agent.followUpAlignmentIssues).toHaveBeenCalledTimes(1)
    expect(stored(db).followed).toHaveLength(1)
  })

  it('hands nothing over when the pair was wrong', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    verdict.mispaired = 0.98
    await runJudge(db, documentId)
    expect(validatedIssues(stored(db).c)).toEqual([])
    expect(stored(db).c.issues[0]!.verdict).toMatchObject({ real: false, mispaired: true })
    expect(agent.followUpAlignmentIssues).not.toHaveBeenCalled()
  })

  it('tries the agent again when it gives no usable answer, and never marks unhandled issues as handled', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    agent.followUpAlignmentIssues.mockResolvedValue({ outcome: 'failed', reason: 'unparseable reply' })
    await expect(runJudge(db, documentId)).rejects.toThrow('unparseable reply')
    expect(agent.followUpAlignmentIssues).toHaveBeenCalledTimes(3)
    expect(stored(db).followed).toEqual([])
    expect(validatedIssues(stored(db).c)).toHaveLength(1) // still shown

    agent.followUpAlignmentIssues.mockResolvedValue({ outcome: 'suggested', suggestionId: 's' })
    await runJudge(db, documentId) // nothing left to judge, but still to hand over
    expect(stored(db).followed).toHaveLength(1)
  })

  it('tells the agent which confirmed issues it was given before', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    await runJudge(db, documentId)
    const [key] = stored(db).followed
    // a second confirmed issue turns up in the same draft
    const c = stored(db).c
    const groups = c.groups.map((g) => (g.src[0] === 4 ? { ...g, type: 'shifted' as const, pShift: 0.9, pMispaired: 0.1 } : g))
    db.prepare('UPDATE chunk_alignment SET classification = ?').run(JSON.stringify({ ...c, groups }))
    await runJudge(db, documentId)
    const second = agent.followUpAlignmentIssues.mock.calls[1]![0] as { issues: Array<{ kind: string }>; earlier: Array<{ kind: string }> }
    expect(second.issues.map((i) => i.kind)).toEqual(['mistranslation'])
    expect(second.earlier.map((i) => i.kind)).toEqual(['number'])
    expect(stored(db).followed).toHaveLength(2)
    expect(stored(db).followed).toContain(key)
  })

  it('forgets a followed-up issue once it is gone, so it counts as new if it comes back', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!, tgt, ['mistranslation:an issue fixed since'])
    await runJudge(db, documentId)
    expect(stored(db).followed).toHaveLength(1)
    expect(stored(db).followed[0]).toMatch(/^number:/)
  })

  it('never writes verdicts over a newer draft\'s alignment', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!)
    verdict.onAsk = () => {
      verdict.onAsk = null // the user's next draft is aligned and stored while the judge works on this one
      db.prepare("UPDATE chunk_alignment SET target_hash = 't2', classification = '{\"version\":1,\"groups\":[],\"issues\":[]}'").run()
    }
    await runJudge(db, documentId)
    expect(stored(db).c).toEqual({ version: 1, groups: [], issues: [] })
    expect(agent.followUpAlignmentIssues).not.toHaveBeenCalled()
  })

  it('skips alignments of anything but the current shared draft, and chunks it was not asked about', async () => {
    const db = migratedDb()
    const { documentId, chunkIds } = insertDocument(db, [src, src])
    store(db, chunkIds[0]!, 'I have three books') // edited since it was aligned
    store(db, chunkIds[1]!)
    const asked = vi.fn()
    verdict.onAsk = asked
    await runJudge(db, documentId, [chunkIds[0]!])
    expect(asked).not.toHaveBeenCalled()
  })
})
