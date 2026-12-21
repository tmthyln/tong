/**
 * Word-aligner files in R2 (scripts/upload-aligner.sh, under `aligner/`): the model bundle and onnxruntime-web's WASM
 * binaries. Served to the browser by /api/aligner/files/* and to the aligner container by its outbound handler.
 */
const CONTENT_TYPES: Record<string, string> = {
  json: 'application/json',
  wasm: 'application/wasm',
  mjs: 'text/javascript',
  onnx: 'application/octet-stream',
  bin: 'application/octet-stream',
}

/** `path` is below `aligner/`. Paths are versioned (`e52b/q4e/v1/…`, `ort/1.31.1/…`), so responses are immutable. */
export async function serveAlignerFile(bucket: R2Bucket, path: string, ifNoneMatch?: string): Promise<Response> {
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(path) || path.split('/').includes('..')) return Response.json({ error: 'Bad path' }, { status: 400 })
  const type = CONTENT_TYPES[path.split('.').pop() ?? '']
  if (!type) return Response.json({ error: 'Not found' }, { status: 404 })
  const obj = await bucket.get(`aligner/${path}`, ifNoneMatch ? { onlyIf: { etagDoesNotMatch: ifNoneMatch.replace(/"/g, '') } } : undefined)
  if (!obj) return Response.json({ error: 'Not found' }, { status: 404 })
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
}
