import { Hono } from 'hono'
import { getUserId, userType } from '../lib/auth'
import {
  classifyRow, needsJudging, parseClassification, parseKeys, sha256Hex, spentToday, startChunkJudgement, type AlignmentRow,
} from '../lib/alignment-store'
import { estimateUsd, JUDGE_CAP_USD, judgeFor } from '../lib/alignment-judge'
import { startEnrichmentRun } from '../lib/enrichment-run'
import { JUDGES, type JudgeName } from '../../shared/alignment/clef'
import { pendingCount } from '../../shared/alignment/judgement'

/**
 * Word-aligner assets for the in-browser runtime (`src/aligner/`): the ONNX model bundle and onnxruntime-web's WASM
 * binaries, which exceed the 25 MiB static-asset limit. Stored in R2 under `aligner/` (scripts/upload-aligner.sh).
 * Every path is versioned (`e52b/q4e/v1/…`, `ort/1.31.1/…`), so responses are immutable.
 */
const alignerRoutes = new Hono<{ Bindings: Env }>()

const CONTENT_TYPES: Record<string, string> = {
  json: 'application/json',
  wasm: 'application/wasm',
  mjs: 'text/javascript',
  onnx: 'application/octet-stream',
  bin: 'application/octet-stream',
}

// GET /api/aligner/files/<path>
alignerRoutes.get('/files/*', async (c) => {
  const path = c.req.path.replace(/^.*?\/files\//, '')
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(path) || path.split('/').includes('..')) return c.json({ error: 'Bad path' }, 400)
  const ext = path.split('.').pop() ?? ''
  const type = CONTENT_TYPES[ext]
  if (!type) return c.json({ error: 'Not found' }, 404)

  const etag = c.req.header('If-None-Match')
  const obj = await c.env.DOCUMENTS.get(`aligner/${path}`, etag ? { onlyIf: { etagDoesNotMatch: etag.replace(/"/g, '') } } : undefined)
  if (!obj) return c.json({ error: 'Not found' }, 404)
  const headers = new Headers({
    'Content-Type': type,
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: obj.httpEtag,
    // ORT's pthread workers are started from the .mjs glue served here; in a cross-origin-isolated page a worker script
    // needs a compatible COEP of its own or it never loads (session creation then hangs).
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  if (!('body' in obj)) return new Response(null, { status: 304, headers })
  headers.set('Content-Length', String(obj.size))
  return new Response(obj.body, { headers })
})

/** A stored alignment as the client sends it (`src/aligner/protocol.ts` TextAlignment); null when malformed. */
export interface StoredAlignment {
  model: string
  sourceHash: string
  targetHash: string
  alignment: { srcWords: Array<[number, number]>; tgtWords: Array<[number, number]>; links: Array<[number, number, number]> }
}

const MAX_WORDS = 5000

export function parseAlignment(body: unknown): StoredAlignment | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const hash = (x: unknown) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
  if (typeof b.model !== 'string' || !/^[\w.-]{1,64}$/.test(b.model) || !hash(b.sourceHash) || !hash(b.targetHash)) return null
  const a = b.alignment as Record<string, unknown> | undefined
  if (!a || typeof a !== 'object') return null
  const spans = (x: unknown): x is Array<[number, number]> =>
    Array.isArray(x) && x.length <= MAX_WORDS &&
    x.every((w) => Array.isArray(w) && w.length === 2 && Number.isInteger(w[0]) && Number.isInteger(w[1]) && 0 <= w[0] && w[0] < w[1])
  if (!spans(a.srcWords) || !spans(a.tgtWords) || !Array.isArray(a.links)) return null
  const nS = a.srcWords.length, nT = a.tgtWords.length
  const links = a.links as unknown[]
  if (links.length > nS * nT) return null
  for (const l of links) {
    if (!Array.isArray(l) || l.length !== 3) return null
    const [i, j, conf] = l as unknown[]
    if (!Number.isInteger(i) || !Number.isInteger(j) || typeof conf !== 'number') return null
    if ((i as number) < 0 || (i as number) >= nS || (j as number) < 0 || (j as number) >= nT || !(conf >= 0 && conf <= 1)) return null
  }
  return {
    model: b.model, sourceHash: b.sourceHash as string, targetHash: b.targetHash as string,
    alignment: { srcWords: a.srcWords, tgtWords: a.tgtWords, links: links as Array<[number, number, number]> },
  }
}

// GET /api/aligner/document/:id — stored alignments of the document's chunks:
// [{ chunkId, model, sourceHash, targetHash, alignment, classification }]; ?chunks=1,2 for those only (a page waiting for
// verdicts).
alignerRoutes.get('/document/:id', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const chunks = c.req.query('chunks')?.split(',').map(Number).filter(Number.isInteger)
  const { results } = await c.env.DB.prepare(
    `SELECT a.text_chunk_id, a.model, a.source_hash, a.target_hash, a.alignment, a.classification
     FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
     WHERE t.source_document_id = ?1 AND (?2 IS NULL OR t.id IN (SELECT value FROM json_each(?2)))`,
  ).bind(id, chunks ? JSON.stringify(chunks) : null).all<{ text_chunk_id: number; model: string; source_hash: string; target_hash: string; alignment: string; classification: string | null }>()
  return c.json(results.map((r) => ({
    chunkId: r.text_chunk_id, model: r.model, sourceHash: r.source_hash, targetHash: r.target_hash,
    alignment: JSON.parse(r.alignment) as StoredAlignment['alignment'],
    classification: parseClassification(r.classification),
  })))
})

const MAX_TEXT = 50_000

// PUT /api/aligner/chunk/:chunkId — store (replace) the chunk's alignment for a model, with the texts it was computed on
// ({ ...StoredAlignment, sourceText, targetText }). Classifies it (shared/alignment; the judge's verdicts on sentences that
// did not change are kept) and starts judging what is new. Returns { ok, classification, judging }.
alignerRoutes.put('/chunk/:chunkId', async (c) => {
  const userId = getUserId(c)
  if (userType(userId) === 'public') return c.json({ error: 'Unauthorized' }, 401)
  const chunkId = parseInt(c.req.param('chunkId'), 10)
  if (isNaN(chunkId)) return c.json({ error: 'Invalid chunk ID' }, 400)
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  const parsed = parseAlignment(body)
  const sourceText = body?.sourceText, targetText = body?.targetText
  if (!parsed || typeof sourceText !== 'string' || typeof targetText !== 'string' ||
      sourceText.length > MAX_TEXT || targetText.length > MAX_TEXT) return c.json({ error: 'Invalid alignment' }, 400)
  const [sh, th] = await Promise.all([sha256Hex(sourceText), sha256Hex(targetText)])
  if (sh !== parsed.sourceHash || th !== parsed.targetHash) return c.json({ error: 'Hashes do not match the texts' }, 400)

  const prev = await c.env.DB.prepare(
    'SELECT * FROM chunk_alignment WHERE text_chunk_id = ? AND model = ?',
  ).bind(chunkId, parsed.model).first<AlignmentRow>()
  const row: AlignmentRow = {
    text_chunk_id: chunkId, model: parsed.model, source_hash: sh, target_hash: th,
    alignment: JSON.stringify(parsed.alignment), source_text: sourceText, target_text: targetText,
    classification: null, followed_up: prev?.followed_up ?? null,
  }
  const classification = await classifyRow(c.env.DB, row, prev)
  const { meta } = await c.env.DB.prepare(
    `INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created, source_text, target_text, classification, followed_up)
     SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM text_chunk WHERE id = ?
     ON CONFLICT (text_chunk_id, model) DO UPDATE SET
       source_hash = excluded.source_hash, target_hash = excluded.target_hash, alignment = excluded.alignment,
       date_created = excluded.date_created, source_text = excluded.source_text, target_text = excluded.target_text,
       classification = excluded.classification`,
  ).bind(parsed.model, sh, th, row.alignment, new Date().toISOString(), sourceText, targetText,
    classification ? JSON.stringify(classification) : null, row.followed_up, chunkId).run()
  if (!meta.changes) return c.json({ error: 'Not found' }, 404)
  const judging = await startChunkJudgement(c.env, row, classification, userId)
  return c.json({ ok: true, classification, judging })
})

/** What is left to judge in a document's stored alignments: claims without a verdict, chunks holding any, and the cost. */
async function judgeEstimate(db: D1Database, documentId: number, judge: JudgeName) {
  const { results } = await db.prepare(
    `SELECT a.classification, a.followed_up FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
     WHERE t.source_document_id = ? AND a.classification IS NOT NULL AND a.source_text IS NOT NULL`,
  ).bind(documentId).all<{ classification: string; followed_up: string | null }>()
  const rows = results.map((r) => ({ c: parseClassification(r.classification)!, followed: parseKeys(r.followed_up) }))
  const claims = rows.reduce((n, r) => n + pendingCount(r.c), 0)
  return {
    chunks: rows.length, pendingChunks: rows.filter((r) => needsJudging(r.c, r.followed)).length, claims,
    usd: Math.round(estimateUsd(claims, judge) * 1e4) / 1e4,
  }
}

interface JudgeRunRow {
  id: number; status: string; started_at: string; completed_at: string | null; result_summary_json: string | null; error: string | null
}

async function latestJudgeRun(db: D1Database, documentId: number) {
  const r = await db.prepare(
    `SELECT id, status, started_at, completed_at, result_summary_json, error FROM document_enrichment_run
     WHERE document_id = ? AND kind = 'alignment_judgement' ORDER BY started_at DESC LIMIT 1`,
  ).bind(documentId).first<JudgeRunRow>()
  return r && { id: r.id, status: r.status, startedAt: r.started_at, completedAt: r.completed_at, error: r.error,
    summary: r.result_summary_json ? (JSON.parse(r.result_summary_json) as Record<string, unknown>) : null }
}

// GET /api/aligner/document/:id/judge — which judge runs, what is left to judge, today's spend, and the latest document run.
alignerRoutes.get('/document/:id/judge', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const judge = judgeFor(c.env)
  const [estimate, run, spent] = await Promise.all([judgeEstimate(c.env.DB, id, judge), latestJudgeRun(c.env.DB, id), spentToday(c.env.DB, id)])
  return c.json({ judge: { name: judge, label: JUDGES[judge].label }, estimate, spentTodayUsd: spent, capUsd: JUDGE_CAP_USD, run })
})

// POST /api/aligner/document/:id/judge — judge what the document's stored alignments have left (JudgeAlignmentWorkflow).
// New alignments are judged as they are stored; the page calls this on opening a document whose stored ones are not
// judged yet (stored before that was automatic, a failed run, the daily cap).
alignerRoutes.post('/document/:id/judge', async (c) => {
  const userId = getUserId(c)
  if (userType(userId) === 'public') return c.json({ error: 'Unauthorized' }, 401)
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const run = await latestJudgeRun(c.env.DB, id)
  if (run?.status === 'in_progress' && Date.now() - Date.parse(run.startedAt) < 60 * 60 * 1000) {
    return c.json({ error: 'A judgement of this document is already running', run }, 409)
  }
  const judge = judgeFor(c.env)
  const estimate = await judgeEstimate(c.env.DB, id, judge)
  if (!estimate.pendingChunks) return c.json({ error: 'Nothing to judge: align the document first (or it is already judged)', estimate }, 400)
  if ((await spentToday(c.env.DB, id)) >= JUDGE_CAP_USD) {
    return c.json({ error: `Daily limit of $${JUDGE_CAP_USD} for this document reached`, estimate }, 429)
  }
  const runId = await startEnrichmentRun(c.env.DB, {
    documentId: id, kind: 'alignment_judgement', model: JUDGES[judge].model,
    params: { capUsd: JUDGE_CAP_USD, estimate, userId }, ontology: [],
  })
  await c.env.JUDGE_ALIGNMENT_WORKFLOW.create({ params: { documentId: id, userId, runId, capUsd: JUDGE_CAP_USD, judge } })
  return c.json({ runId, estimate, capUsd: JUDGE_CAP_USD }, 202)
})

export default alignerRoutes
