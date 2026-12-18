import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { insertDocument, migratedDb, sqliteD1 } from '../lib/test/sqlite-d1'
import { classifyAlignment } from '../../shared/alignment/classify'
import type { AlignmentClassification } from '../../shared/alignment/types'

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}))
const followUpIssues = vi.fn(async (..._args: unknown[]) => null)
vi.mock('../lib/alignment-store', async (orig) => ({ ...(await orig<object>()), followUpIssues: (...a: unknown[]) => followUpIssues(...a) }))
const judgeGroup = vi.fn(async () => ({ type: 'equivalent' as const, p: 0.9, pShift: 0.05, tokens: 500 }))
vi.mock('../lib/alignment-judge', async (orig) => ({ ...(await orig<object>()), judgeGroup: () => judgeGroup() }))

const { JudgeAlignmentWorkflow } = await import('./judge-alignment')

// 三 ("three") rendered as "two": the number check flags it.
const src = '我有三本书', tgt = 'I have two books'
const words = { srcWords: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]] as Array<[number, number]>, tgtWords: [[0, 1], [2, 6], [7, 10], [11, 16]] as Array<[number, number]>,
  links: [[0, 0, 0.99], [1, 1, 0.98], [2, 2, 0.97], [4, 3, 0.96]] as Array<[number, number, number]> }
const classified = (): AlignmentClassification =>
  classifyAlignment({ srcText: src, tgtText: tgt, srcLang: 'zh', tgtLang: 'en', ...words, entities: [] })

function store(db: DatabaseSync, chunkId: number, c: AlignmentClassification) {
  db.prepare(
    `INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created, source_text, target_text, classification)
     VALUES (?, 'e52b-q4e', 'h', 'h', ?, '2026-01-01', ?, ?, ?)`,
  ).run(chunkId, JSON.stringify(words), src, tgt, JSON.stringify(c))
}

async function runJudge(db: DatabaseSync, documentId: number) {
  const wf = new JudgeAlignmentWorkflow({} as ExecutionContext, { DB: sqliteD1(db) } as unknown as Env)
  const step = { do: (_name: string, a: unknown, b?: unknown) => (typeof a === 'function' ? a : b as () => unknown)() }
  await wf.run({ payload: { documentId, userId: 'user:tester', runId: 1, capUsd: 1, judge: 'glide' } } as never, step as never)
}

describe('JudgeAlignmentWorkflow agent follow-up', () => {
  beforeEach(() => {
    followUpIssues.mockClear()
    judgeGroup.mockClear()
  })

  it('hands the judged classification to the agent as the meaning judge\'s', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    store(db, chunkId!, classified())

    await runJudge(db, documentId)

    expect(judgeGroup).toHaveBeenCalled()
    expect(followUpIssues).toHaveBeenCalledTimes(1)
    const [, userId, id, model, , , c, followed, source] = followUpIssues.mock.calls[0]!
    expect([userId, id, model, followed, source]).toEqual(['user:tester', chunkId, 'e52b-q4e', [], 'clef'])
    expect((c as AlignmentClassification).groups.some((g) => g.by === 'glide')).toBe(true)
    const stored = JSON.parse((db.prepare('SELECT classification FROM chunk_alignment').get() as { classification: string }).classification) as AlignmentClassification
    expect(stored).toEqual(c)
  })

  it('still hands the deterministic checks\' issues over when nothing is left to judge', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    const judged = classified()
    judged.groups = judged.groups.map((g) => ({ ...g, by: 'glide' as const }))
    expect(judged.issues.map((i) => i.kind)).toContain('number')
    store(db, chunkId!, judged)

    await runJudge(db, documentId)

    expect(judgeGroup).not.toHaveBeenCalled()
    expect(followUpIssues).toHaveBeenCalledTimes(1)
    const call = followUpIssues.mock.calls[0]!
    expect(call[6]).toEqual(judged)
    expect(call[8]).toBe('checks')
  })
})
