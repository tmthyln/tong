/**
 * Drafts aligned on the server: the workflow on the real schema with the aligner container faked, from a draft nobody has
 * open to a stored alignment that is being judged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { insertDocument, migratedDb, sqliteD1 } from '../lib/test/sqlite-d1'
import { renderedSource, startAlignment } from '../lib/server-aligner'
import { MODEL_ID } from '../../src/aligner/config'

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}))
const { AlignDocumentWorkflow } = await import('./align-document')

const draft = (db: DatabaseSync, chunkId: number, content: string, n = 1) =>
  db.prepare("INSERT INTO translation_chunk (text_chunk_id, content, translator, draft_number, date_created) VALUES (?, ?, 'ai:gemma4', ?, '2026-01-01')").run(chunkId, content, n)

function setup(sources: string[]) {
  const db = migratedDb()
  const { documentId, chunkIds } = insertDocument(db, sources)
  const asked: Array<{ slot: string; src: string; tgt: string }> = []
  const judged: Array<Record<string, unknown>> = []
  const container = { model: MODEL_ID as string, fail: false, onAlign: null as null | (() => void) }
  const env = {
    DB: sqliteD1(db),
    JUDGE_ALIGNMENT_WORKFLOW: { create: async (o: { params: Record<string, unknown> }) => { judged.push(o.params) } },
    ALIGNER_CONTAINER: {
      idFromName: (n: string) => n,
      get: (slot: string) => ({ fetch: async (_url: string, init: RequestInit) => {
        const { src, tgt } = JSON.parse(init.body as string) as { src: string; tgt: string }
        asked.push({ slot, src, tgt })
        container.onAlign?.()
        if (container.fail) return new Response('no model', { status: 500 })
        return Response.json({ model: container.model, srcWords: [[0, src.length]], tgtWords: [[0, tgt.length]], links: [[0, 0, 0.9]], device: 'cpu', ms: 1 })
      } }),
    },
  } as unknown as Env
  const run = async (params: Record<string, unknown> = {}) => {
    const wf = new AlignDocumentWorkflow({} as ExecutionContext, env)
    const slept: string[] = []
    const step = {
      sleep: async (_n: string, d: string) => { slept.push(d) },
      do: async (_name: string, a: unknown, b?: unknown) => {
        const fn = (typeof a === 'function' ? a : b) as () => Promise<unknown>
        for (let i = 1; ; i++) {
          try { return await fn() } catch (e) { if (i === (typeof a === 'function' ? 1 : 4)) throw e }
        }
      },
    }
    await wf.run({ payload: { documentId, reason: 'import', ...params } } as never, step as never)
    return slept
  }
  const rows = () => db.prepare('SELECT text_chunk_id AS id, source_text AS src, target_text AS tgt FROM chunk_alignment ORDER BY 1').all() as Array<{ id: number; src: string; tgt: string }>
  const lastRun = () => db.prepare("SELECT status, error, result_summary_json AS summary FROM document_enrichment_run WHERE kind = 'alignment' ORDER BY id DESC").get() as { status: string; error: string | null; summary: string | null }
  return { db, env, documentId, chunkIds, asked, judged, container, run, rows, lastRun }
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('AlignDocumentWorkflow', () => {
  it('aligns every current draft of an imported document and has each judged, for nobody in particular', async () => {
    const t = setup(['我有书。', '你好。', '再见。'])
    draft(t.db, t.chunkIds[0]!, 'An older draft.', 1)
    draft(t.db, t.chunkIds[0]!, 'I have books.', 2)
    draft(t.db, t.chunkIds[1]!, 'Hello.')
    await t.run() // the third chunk has no draft
    expect(t.rows().map((r) => [r.src.trim(), r.tgt])).toEqual([['我有书。', 'I have books.'], ['你好。', 'Hello.']])
    expect(new Set(t.asked.map((a) => a.slot))).toEqual(new Set([`slot-${t.documentId % 4}`]))
    expect(t.judged.map((p) => [p.chunkIds, p.userId])).toEqual([[[t.chunkIds[0]], null], [[t.chunkIds[1]], null]])
    expect(t.lastRun().status).toBe('completed')
    expect(JSON.parse(t.lastRun().summary!)).toEqual({ aligned: 2, 'no-draft': 1 })

    await t.run() // nothing new: the container is not asked again
    expect(t.asked).toHaveLength(2)
  })

  it('after a retranslation, lets an open page go first, takes only those chunks, and names the user', async () => {
    const t = setup(['我有书。', '你好。'])
    for (const id of t.chunkIds) draft(t.db, id, 'Text.')
    expect(await t.run({ reason: 'retranslation', chunkIds: [t.chunkIds[1]], userId: 'user:tester' })).toEqual(['1 minute'])
    expect(t.rows().map((r) => r.id)).toEqual([t.chunkIds[1]])
    expect(t.judged.map((p) => p.userId)).toEqual(['user:tester'])
  })

  it('never stores over a draft written while it was aligning', async () => {
    const t = setup(['我有书。'])
    draft(t.db, t.chunkIds[0]!, 'I have books.', 1)
    t.container.onAlign = () => { draft(t.db, t.chunkIds[0]!, 'I own books.', 2); t.container.onAlign = null }
    await t.run()
    expect(t.rows()).toEqual([])
    expect(JSON.parse(t.lastRun().summary!)).toEqual({ superseded: 1 })
  })

  it('records failures, gives up early when the container is out, and refuses another model\'s output', async () => {
    const t = setup(['一。', '二。', '三。', '四。', '五。'])
    for (const id of t.chunkIds) draft(t.db, id, 'Text.')
    t.container.fail = true
    await t.run()
    expect(t.asked).toHaveLength(3 * 4) // three chunks with their retries, not five
    expect(t.lastRun()).toMatchObject({ status: 'failed' })
    expect(t.lastRun().error).toContain('HTTP 500')

    t.container.fail = false
    t.container.model = 'other-model'
    await t.run()
    expect(t.rows()).toEqual([])
    expect(t.lastRun().error).toContain('other-model')
  })

  it('starting it never fails the import or the retranslation', async () => {
    const env = { ALIGN_DOCUMENT_WORKFLOW: { create: async () => { throw new Error('no such binding') } } } as unknown as Env
    await expect(startAlignment(env, { documentId: 1, reason: 'import' })).resolves.toBeUndefined()
  })
})

describe('the rendered source', () => {
  it('is the page\'s text: Markdown rendered, with the entity spans that change how it reads', async () => {
    const t = setup(['# 第一章\n\n**唐三**来了。', '上: [[斗罗_6_第一集]] 下'])
    expect(await renderedSource(t.env.DB, t.chunkIds[0]!, '# 第一章\n\n**唐三**来了。')).toBe('第一章\n唐三来了。\n')
    const nav = '上: [[斗罗_6_第一集]] 下'
    expect(await renderedSource(t.env.DB, t.chunkIds[1]!, nav)).toBe(`${nav}\n`)
    t.db.prepare("INSERT INTO extracted_entity (source_document_id, source_chunk_id, entity_type, extracted_text, chunk_start_index, chunk_end_index, scope) VALUES (?, ?, 'LOCATION', '斗罗', 5, 7, 'chunk'), (?, ?, 'WORK', '第一集', 10, 13, 'chunk')")
      .run(t.documentId, t.chunkIds[1]!, t.documentId, t.chunkIds[1]!)
    const withSpan = await renderedSource(t.env.DB, t.chunkIds[1]!, nav)
    expect(withSpan).toBe('上: [[斗罗6第一集]] 下\n') // `_6_` between two spans is emphasis
  })
})
