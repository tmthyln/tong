import { Hono } from 'hono'
import { structureSearch, charDetail, radicalGlosses } from '../lib/dictionary/structure'

const charIdsRoutes = new Hono<{ Bindings: Env }>()

// POST /api/dictionary/components/search
// Structural character search (logic: server/lib/dictionary/structure.ts).
// Body (all optional, ANDed; at least one constraint):
//   template    IDS template { type: 'op', operator, children } | { type: 'char', character } | null slots
//   mode        'contains' (template anywhere in the decomposition, default) | 'exact' (top-level layout)
//   components  string[] — characters that must appear anywhere
//   strokes     { min?, max? } — total stroke count
//   radicals    number[] — Kangxi radical numbers
//   variants    match positional forms of radical components (水 → 氵 氺), default true
//   dictionaryOnly  only characters with a dictionary entry, default true
//   limit       default 300, max 1000
// Returns { chars: [{ character, codepoint, strokes, radical, freq, pinyin[], gloss, variant }], total, expanded, notes }.
charIdsRoutes.post('/search', async (c) => {
  const body = await c.req.json().catch(() => null)
  if (!body || typeof body !== 'object') return c.json({ error: 'Invalid request body' }, 400)
  const b = body as Record<string, unknown>
  if (b.mode !== undefined && b.mode !== 'exact' && b.mode !== 'contains') return c.json({ error: 'mode must be exact or contains' }, 400)
  const result = await structureSearch(c.env, {
    template: b.template ?? null,
    mode: b.mode as 'exact' | 'contains' | undefined,
    components: Array.isArray(b.components) ? b.components.filter((x): x is string => typeof x === 'string') : [],
    strokes: typeof b.strokes === 'object' && b.strokes ? b.strokes as { min?: number; max?: number } : undefined,
    radicals: Array.isArray(b.radicals) ? b.radicals.map(Number) : [],
    variants: typeof b.variants === 'boolean' ? b.variants : undefined,
    dictionaryOnly: typeof b.dictionaryOnly === 'boolean' ? b.dictionaryOnly : undefined,
    limit: typeof b.limit === 'number' ? b.limit : undefined,
  })
  if (result.error) return c.json({ error: result.error }, 400)
  return c.json(result)
})

// GET /api/dictionary/components/radicals — English gloss per Kangxi radical number (for the picker).
charIdsRoutes.get('/radicals', async (c) => c.json(await radicalGlosses(c.env)))

// POST /api/dictionary/components/refresh
// Starts a char IDS refresh workflow. Returns immediately with the job ID.
charIdsRoutes.post('/refresh', async (c) => {
  const jobId = `char-ids-refresh-${Date.now()}`

  await c.env.DB.prepare(
    `INSERT INTO char_ids_refresh_job (id) VALUES (?)`
  )
    .bind(jobId)
    .run()

  await c.env.REFRESH_CHAR_IDS_WORKFLOW.create({ id: jobId, params: { jobId } })

  return c.json({ jobId })
})

// GET /api/dictionary/components/refresh/:jobId
// Returns the current status of a char IDS refresh job.
charIdsRoutes.get('/refresh/:jobId', async (c) => {
  const { jobId } = c.req.param()

  const job = await c.env.DB.prepare(
    `SELECT id, status, total_chars, processed_chars, started_at, completed_at, error
     FROM char_ids_refresh_job WHERE id = ?`
  )
    .bind(jobId)
    .first<{
      id: string
      status: string
      total_chars: number | null
      processed_chars: number
      started_at: string
      completed_at: string | null
      error: string | null
    }>()

  if (!job) return c.json({ error: 'Job not found' }, 404)

  const percent =
    job.total_chars && job.total_chars > 0
      ? Math.round((job.processed_chars / job.total_chars) * 100)
      : null

  return c.json({
    jobId: job.id,
    status: job.status,
    totalChars: job.total_chars,
    processedChars: job.processed_chars,
    percent,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    error: job.error,
  })
})

// GET /api/dictionary/components/:char
// IDS decompositions of a character, plus its strokes, radical, frequency and direct components.
charIdsRoutes.get('/:char', async (c) => {
  const char = c.req.param('char')
  const rows = await c.env.DB.prepare(
    `SELECT id, codepoint, ids_string, tags, root_node_id
     FROM char_ids
     WHERE character = ? AND obsolete = 0
     ORDER BY id`
  )
    .bind(char)
    .all<{
      id: number
      codepoint: string
      ids_string: string | null
      tags: string | null
      root_node_id: number | null
    }>()
  const detail = await charDetail(c.env, char)
  if (rows.results.length === 0 && !detail) return c.json({ error: 'Character not found' }, 404)

  return c.json({
    codepoint: detail?.codepoint ?? rows.results[0]?.codepoint,
    character: char,
    strokes: detail?.strokes ?? null,
    radical: detail?.radical ?? null,
    radicalStrokes: detail?.radicalStrokes ?? null,
    freq: detail?.freq ?? 0,
    components: detail?.components ?? [],
    entries: rows.results.map((r) => ({
      id: r.id,
      idsString: r.ids_string,
      tags: r.tags,
      rootNodeId: r.root_node_id,
    })),
  })
})

// GET /api/dictionary/components/by-component/:char
// Returns characters that contain the given character as a component.
// ?indirect=true for transitive (recursive) containment.
charIdsRoutes.get('/by-component/:char', async (c) => {
  const char = c.req.param('char')
  const indirect = c.req.query('indirect') === 'true'

  // Resolve representative node IDs for the component character
  const repRows = await c.env.DB.prepare(
    `SELECT root_node_id FROM char_ids WHERE character = ? AND obsolete = 0 AND root_node_id IS NOT NULL`
  )
    .bind(char)
    .all<{ root_node_id: number }>()

  if (repRows.results.length === 0) {
    return c.json({ chars: [] })
  }

  const repNodeIds = repRows.results.map((r) => r.root_node_id)
  const ph = repNodeIds.map(() => '?').join(', ')

  let chars: Array<{ codepoint: string; character: string }>

  if (!indirect) {
    // Direct containment: characters whose root_node has an edge to one of our rep nodes
    const { results } = await c.env.DB.prepare(
      `SELECT DISTINCT c2.codepoint, c2.character
       FROM char_ids_node_link l
       JOIN char_ids c2 ON c2.root_node_id = l.parent_id AND c2.obsolete = 0
       WHERE l.child_id IN (${ph})
       ORDER BY c2.character`
    )
      .bind(...repNodeIds)
      .all<{ codepoint: string; character: string }>()
    chars = results
  } else {
    // Transitive containment: recursive backwards CTE following parent links
    const { results } = await c.env.DB.prepare(
      `WITH RECURSIVE ancestors(node_id) AS (
         SELECT root_node_id FROM char_ids WHERE character = ? AND obsolete = 0 AND root_node_id IS NOT NULL
         UNION ALL
         SELECT l.parent_id FROM char_ids_node_link l JOIN ancestors a ON l.child_id = a.node_id
       )
       SELECT DISTINCT c.codepoint, c.character
       FROM ancestors a
       JOIN char_ids c ON c.root_node_id = a.node_id AND c.obsolete = 0
       ORDER BY c.character`
    )
      .bind(char)
      .all<{ codepoint: string; character: string }>()
    chars = results
  }

  return c.json({ chars })
})

export default charIdsRoutes
