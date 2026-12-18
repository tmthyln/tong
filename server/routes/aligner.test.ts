import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import alignerRoutes, { parseAlignment } from './aligner'
import { insertDocument, migratedDb, sqliteD1 } from '../lib/test/sqlite-d1'
import { sha256Hex } from '../lib/alignment-store'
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

  it('stores and classifies the alignment without handing its issues to the agent', async () => {
    const db = migratedDb()
    const { chunkIds: [chunkId] } = insertDocument(db, [src])
    const waitUntil = vi.fn()
    const agent = vi.fn(() => { throw new Error('the PUT must not reach the translation agent') })
    const env = { DB: sqliteD1(db), get TRANSLATION_AGENT() { return agent() } }

    const res = await put(chunkId!, env, { waitUntil })
    expect(res.status).toBe(200)
    const { classification } = (await res.json()) as { classification: AlignmentClassification }
    expect(classification.issues.map((i) => i.kind)).toContain('number')

    const row = db.prepare('SELECT target_text, classification, followed_up FROM chunk_alignment WHERE text_chunk_id = ?').get(chunkId!) as
      { target_text: string; classification: string; followed_up: string | null }
    expect(row.target_text).toBe(tgt)
    expect(JSON.parse(row.classification)).toEqual(classification)
    expect(row.followed_up).toBeNull()
    expect(waitUntil).not.toHaveBeenCalled()
    expect(agent).not.toHaveBeenCalled()
  })

  it('rejects the public user', async () => {
    const db = migratedDb()
    const { chunkIds: [chunkId] } = insertDocument(db, [src])
    const app = new Hono<{ Bindings: Env }>().route('/api/aligner', alignerRoutes)
    const res = await app.request(`/api/aligner/chunk/${chunkId}`, { method: 'PUT', body: '{}' }, { DB: sqliteD1(db) })
    expect(res.status).toBe(401)
  })
})
