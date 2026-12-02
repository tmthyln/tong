import { Hono } from 'hono'
import { getUserId, userType } from '../lib/auth'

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

// GET /api/aligner/document/:id — stored alignments of the document's chunks: [{ chunkId, model, sourceHash, targetHash, alignment }]
alignerRoutes.get('/document/:id', async (c) => {
  const id = parseInt(c.req.param('id'), 10)
  if (isNaN(id)) return c.json({ error: 'Invalid document ID' }, 400)
  const { results } = await c.env.DB.prepare(
    `SELECT a.text_chunk_id, a.model, a.source_hash, a.target_hash, a.alignment
     FROM chunk_alignment a JOIN text_chunk t ON t.id = a.text_chunk_id
     WHERE t.source_document_id = ?`,
  ).bind(id).all<{ text_chunk_id: number; model: string; source_hash: string; target_hash: string; alignment: string }>()
  return c.json(results.map((r) => ({
    chunkId: r.text_chunk_id, model: r.model, sourceHash: r.source_hash, targetHash: r.target_hash,
    alignment: JSON.parse(r.alignment) as StoredAlignment['alignment'],
  })))
})

// PUT /api/aligner/chunk/:chunkId — store (replace) the chunk's alignment for a model.
alignerRoutes.put('/chunk/:chunkId', async (c) => {
  if (userType(getUserId(c)) === 'public') return c.json({ error: 'Unauthorized' }, 401)
  const chunkId = parseInt(c.req.param('chunkId'), 10)
  if (isNaN(chunkId)) return c.json({ error: 'Invalid chunk ID' }, 400)
  const parsed = parseAlignment(await c.req.json().catch(() => null))
  if (!parsed) return c.json({ error: 'Invalid alignment' }, 400)
  const { meta } = await c.env.DB.prepare(
    `INSERT INTO chunk_alignment (text_chunk_id, model, source_hash, target_hash, alignment, date_created)
     SELECT id, ?, ?, ?, ?, ? FROM text_chunk WHERE id = ?
     ON CONFLICT (text_chunk_id, model) DO UPDATE SET
       source_hash = excluded.source_hash, target_hash = excluded.target_hash,
       alignment = excluded.alignment, date_created = excluded.date_created`,
  ).bind(parsed.model, parsed.sourceHash, parsed.targetHash, JSON.stringify(parsed.alignment), new Date().toISOString(), chunkId).run()
  if (!meta.changes) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

export default alignerRoutes
