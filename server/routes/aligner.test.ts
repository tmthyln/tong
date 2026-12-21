import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import alignerRoutes, { parseAlignment } from './aligner'
import { insertDocument, migratedDb, sqliteD1 } from '../lib/test/sqlite-d1'
import { sha256Hex } from '../lib/alignment-store'
import { validatedIssues } from '../../shared/alignment/judgement'
import type { AlignmentClassification } from '../../shared/alignment/types'

const H = 'a'.repeat(64)
const ok = { model: 'e52b-q4e', sourceHash: H, targetHash: H, alignment: { srcWords: [[0, 2], [2, 3]], tgtWords: [[0, 5]], links: [[0, 0, 0.98], [1, 0, 0.5]] } }

describe('parseAlignment', () => {
  it('accepts a well-formed alignment', () => {
    expect(parseAlignment(ok)).toEqual(ok)
  })

  it('rejects bad hashes, models and spans', () => {
    expect(parseAlignment({ ...ok, sourceHash: 'xyz' })).toBeNull()
    expect(parseAlignment({ ...ok, model: 'a b' })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, srcWords: [[2, 2]] } })).toBeNull()
    expect(parseAlignment(null)).toBeNull()
  })

  it('rejects links outside the word lists or with bad confidences', () => {
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[2, 0, 0.9]] } })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[0, 1, 0.9]] } })).toBeNull()
    expect(parseAlignment({ ...ok, alignment: { ...ok.alignment, links: [[0, 0, 1.5]] } })).toBeNull()
  })
})

describe('PUT /chunk/:chunkId', () => {
  // 三 ("three") rendered as "two": the number check flags it.
  const src = '我有三本书', tgt = 'I have two books'
  const alignment = { srcWords: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]], tgtWords: [[0, 1], [2, 6], [7, 10], [11, 16]],
    links: [[0, 0, 0.99], [1, 1, 0.98], [2, 2, 0.97], [4, 3, 0.96]] }

  async function put(chunkId: number, env: Record<string, unknown>, ctx: { waitUntil: (p: Promise<unknown>) => void }) {
    const body = { model: 'e52b-q4e', sourceHash: await sha256Hex(src), targetHash: await sha256Hex(tgt), sourceText: src, targetText: tgt, alignment }
    const app = new Hono<{ Bindings: Env }>().route('/api/aligner', alignerRoutes)
    return app.request(`/api/aligner/chunk/${chunkId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: 'session=user:tester' }, body: JSON.stringify(body),
    }, env, { ...ctx, passThroughOnException() {}, props: {} } as unknown as ExecutionContext)
  }

  /** The workflow binding: like the real one, refuses an instance id it has seen. */
  function workflow() {
    const created: Array<{ id: string; params: Record<string, unknown> }> = []
    return { created, create: async (o: { id: string; params: Record<string, unknown> }) => {
      if (created.some((x) => x.id === o.id)) throw new Error('(instance.already_exists) Instance already exists')
      created.push(o)
    } }
  }
  const noCtx = { waitUntil: () => {} }

  it('stores and classifies the alignment, and starts judging it', async () => {
    const db = migratedDb()
    const { documentId, chunkIds: [chunkId] } = insertDocument(db, [src])
    const wf = workflow()

    const res = await put(chunkId!, { DB: sqliteD1(db), JUDGE_ALIGNMENT_WORKFLOW: wf }, noCtx)
    expect(res.status).toBe(200)
    const { classification, judging } = (await res.json()) as { classification: AlignmentClassification; judging: boolean }
    expect(classification.issues.map((i) => i.kind)).toContain('number')
    expect(validatedIssues(classification)).toEqual([]) // a claim until the judge confirms it
    expect(judging).toBe(true)
    expect(wf.created.map((x) => x.params)).toEqual([{ documentId, userId: 'user:tester', chunkIds: [chunkId], runId: null, capUsd: 1, judge: 'clef' }])

    const row = db.prepare('SELECT target_text, classification, followed_up FROM chunk_alignment WHERE text_chunk_id = ?').get(chunkId!) as
      { target_text: string; classification: string; followed_up: string | null }
    expect(row.target_text).toBe(tgt)
    expect(JSON.parse(row.classification)).toEqual(classification)
    expect(row.followed_up).toBeNull()
  })

  it('starts one run when two tabs store the same alignment', async () => {
    const db = migratedDb()
    const { chunkIds: [chunkId] } = insertDocument(db, [src])
    const env = { DB: sqliteD1(db), JUDGE_ALIGNMENT_WORKFLOW: workflow() }
    for (let i = 0; i < 2; i++) expect(((await (await put(chunkId!, env, noCtx)).json()) as { judging: boolean }).judging).toBe(true)
    expect(env.JUDGE_ALIGNMENT_WORKFLOW.created).toHaveLength(1)
  })

  it('starts nothing once everything is judged, or the document reached its daily limit', async () => {
    const db = migratedDb()
    const { chunkIds: [chunkId] } = insertDocument(db, [src])
    const env = { DB: sqliteD1(db), JUDGE_ALIGNMENT_WORKFLOW: workflow() }
    const { classification: c } = (await (await put(chunkId!, env, noCtx)).json()) as { classification: AlignmentClassification }
    const day = new Date().toISOString().slice(0, 10)
    const save = (x: AlignmentClassification) => db.prepare('UPDATE chunk_alignment SET classification = ?').run(JSON.stringify(x))

    save({ ...c, judged: { model: 'm', at: 'now', groups: 0, spent: { day, usd: 1.2 } } })
    expect(((await (await put(chunkId!, env, noCtx)).json()) as { judging: boolean }).judging).toBe(false)

    save({ ...c, groups: c.groups.map((g) => ({ ...g, by: 'glide' })), issues: c.issues.map((i) => ({ ...i, verdict: { real: false, p: 0.01, by: 'glide' } })),
      judged: { model: 'm', at: 'now', groups: c.groups.length, spent: { day, usd: 0.01 } } })
    const again = (await (await put(chunkId!, env, noCtx)).json()) as { judging: boolean; classification: AlignmentClassification }
    expect(again.judging).toBe(false)
    expect(again.classification.issues[0]!.verdict!.real).toBe(false) // the verdict survives storing the alignment again
    expect(env.JUDGE_ALIGNMENT_WORKFLOW.created).toHaveLength(1)
  })

  it('rejects the public user', async () => {
    const db = migratedDb()
    const { chunkIds: [chunkId] } = insertDocument(db, [src])
    const app = new Hono<{ Bindings: Env }>().route('/api/aligner', alignerRoutes)
    const res = await app.request(`/api/aligner/chunk/${chunkId}`, { method: 'PUT', body: '{}' }, { DB: sqliteD1(db) })
    expect(res.status).toBe(401)
  })
})
