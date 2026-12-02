import { Hono } from 'hono'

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

export default alignerRoutes
