import { Hono } from 'hono'
import charIdsRoutes from './char-ids'
import {
  explainTermInContext,
  disambiguateTerm,
  type ExplainParams,
  type DisambiguateEntry,
} from '../lib/agent/explain'
import { basicSearch, sequenceSearch } from '../lib/agent/dictionary-search'
import { similarEntries } from '../lib/dictionary/vectors'
import { meaningSearch, type MeaningKind } from '../lib/dictionary/meaning'
import { defineTerm } from '../lib/dictionary/define'

const dictionaryRoutes = new Hono<{ Bindings: Env }>()

// GET /api/dictionary/search — basic search: single entries.
//
// Query params:
//   q          – query (syntax: shared/dictionary/query.ts): Chinese, pinyin (tones as digits or
//                marks, spaces optional), English, ? / * wildcards, def:word filters, py: / en: prefixes
//   headwords  – 1: exact headword/pinyin matches only, no English (the reader's lookup popup)
//   limit      – results per group (default 50, max 200)
//   semantic   – 0: no "close in meaning" group when nothing matches an English reading
//   tone, def  – legacy filters (a syllable has this tone / definitions contain these words)
//
// Returns { results (all groups, flattened), groups: [{ kind, results, hasMore }], parts, errors }.
dictionaryRoutes.get('/search', async (c) => {
  const res = await basicSearch(c.env, {
    q: c.req.query('q'),
    tone: c.req.query('tone'),
    def: c.req.query('def'),
    headwordsOnly: c.req.query('headwords') === '1',
    limit: Number.parseInt(c.req.query('limit') ?? '', 10) || undefined,
    semantic: c.req.query('semantic') !== '0',
  })
  return c.json({ results: res.groups.flatMap((g) => g.results), ...res })
})

// GET /api/dictionary/segment — advanced search: ranked sequences of entries covering the query.
//
// Query params:
//   q      – query (same syntax; [english] / bare English words are one-word slots)
//   limit  – number of sequences (default 10, max 20)
//
// Returns { query, parts, errors, segmentations: [{ score, segments: [{ kind, text, from, to, entries }] }] }.
dictionaryRoutes.get('/segment', async (c) => {
  return c.json(await sequenceSearch(c.env, c.req.query('q') ?? '', Number.parseInt(c.req.query('limit') ?? '', 10) || 10))
})

// GET /api/dictionary/meaning — search by meaning: words for a description, or near-synonyms
// of a Chinese word (LLM proposals checked against CEDICT, then DICT_VECTORS neighbours).
//
// Query params:
//   q      – description (English or Chinese) or a headword
//   kind   – any | char | word | idiom (default any)
//   names  – 1: include proper nouns
//   limit  – default 30, max 60
//
// Returns { query, mode: describe|similar, results: [{ ...entry, source: query|ai|definition|related, score? }],
//           degraded, degradedReason?, indexed, hiddenNames?, error? }.
dictionaryRoutes.get('/meaning', async (c) => {
  return c.json(await meaningSearch(c.env, {
    q: c.req.query('q'),
    kind: c.req.query('kind') as MeaningKind | undefined,
    names: c.req.query('names') === '1',
    limit: Number.parseInt(c.req.query('limit') ?? '', 10) || undefined,
  }, { waitUntil: (p) => c.executionCtx.waitUntil(p) }))
})

// POST /api/dictionary/define — "Define" for a selection in the reader: exact headword,
// then a word-boundary check in context, then segmentation, then (with ai) an LLM that
// picks the word, entry and senses that fit the sentence. See server/lib/dictionary/define.ts.
//
// Request body: { term, before?, after? (surrounding text, up to 80 chars each), ai? }
// Returns { term, entries, parts, context, reasons, needsAi, ai?, aiEntry?, aiError?, steps, error? }.
dictionaryRoutes.post('/define', async (c) => {
  const body = await c.req.json<{ term?: unknown; before?: unknown; after?: unknown; ai?: unknown }>().catch(() => ({}) as Record<string, unknown>)
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
  const res = await defineTerm(c.env, {
    term: str(body.term),
    before: str(body.before),
    after: str(body.after),
    ai: body.ai === true,
  }, { waitUntil: (p) => c.executionCtx.waitUntil(p) })
  return c.json(res, res.error ? 400 : 200)
})

// POST /api/dictionary/explain
//
// Request body: { term, entries, documentId, chunkId, before?, after?, resolved? }
//   (before/after mark the selected occurrence; resolved = what Define settled on)
// Returns: { explanation: string }
dictionaryRoutes.post('/explain', async (c) => {
  const body = await c.req.json<ExplainParams>()

  const result = await explainTermInContext(c.env, body)
  if (!result.ok) return c.json({ error: result.error }, result.status)

  return c.json({ explanation: result.explanation })
})

// POST /api/dictionary/disambiguate
//
// Request body: { term, entries, documentId, chunkId }
// Returns: { explanation: string, entryId: number }
dictionaryRoutes.post('/disambiguate', async (c) => {
  const body = await c.req.json<{
    term: string
    entries: DisambiguateEntry[]
    documentId: number
    chunkId: number
  }>()

  const result = await disambiguateTerm(c.env, body)
  if (!result.ok) return c.json({ error: result.error }, result.status)

  return c.json({ explanation: result.explanation, entryId: result.entryId })
})

// POST /api/dictionary/refresh
// Starts a CEDICT refresh workflow. Returns immediately with the job ID.
dictionaryRoutes.post('/refresh', async (c) => {
  const jobId = `cedict-refresh-${Date.now()}`

  await c.env.DB.prepare(`INSERT INTO dictionary_refresh_job (id) VALUES (?)`).bind(jobId).run()

  await c.env.REFRESH_CEDICT_WORKFLOW.create({ id: jobId, params: { jobId } })

  return c.json({ jobId })
})

// GET /api/dictionary/refresh/:jobId
// Returns the current status and progress of a refresh job.
dictionaryRoutes.get('/refresh/:jobId', async (c) => {
  const { jobId } = c.req.param()

  const job = await c.env.DB.prepare(
    `SELECT id, status, total_entries, processed_entries, epoch, started_at, completed_at, error
     FROM dictionary_refresh_job WHERE id = ?`,
  )
    .bind(jobId)
    .first<{
      id: string
      status: string
      total_entries: number | null
      processed_entries: number
      epoch: number | null
      started_at: string
      completed_at: string | null
      error: string | null
    }>()

  if (!job) return c.json({ error: 'Job not found' }, 404)

  const percent =
    job.total_entries && job.total_entries > 0
      ? Math.round((job.processed_entries / job.total_entries) * 100)
      : null

  return c.json({
    jobId: job.id,
    status: job.status,
    totalEntries: job.total_entries,
    processedEntries: job.processed_entries,
    percent,
    epoch: job.epoch,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    error: job.error,
  })
})

// GET /api/dictionary/stats
// Row counts of the data each search mode depends on, so the UI can say what is missing.
dictionaryRoutes.get('/stats', async (c) => {
  const [entries, wordFreqs, charInfo, charIds, vectors] = await c.env.DB.batch<{ n: number; latest?: string | null }>([
    c.env.DB.prepare(`SELECT count(*) AS n FROM dictionary_entry`),
    c.env.DB.prepare(`SELECT count(*) AS n FROM dictionary_word_freq`),
    c.env.DB.prepare(`SELECT count(*) AS n FROM char_info`),
    c.env.DB.prepare(`SELECT count(*) AS n FROM char_ids`),
    c.env.DB.prepare(`SELECT count(*) AS n, max(embedded_at) AS latest FROM dictionary_entry_vector`),
  ])
  return c.json({
    entries: entries.results[0]?.n ?? 0,
    wordFrequencies: wordFreqs.results[0]?.n ?? 0,
    characters: charInfo.results[0]?.n ?? 0,
    decompositions: charIds.results[0]?.n ?? 0,
    vectors: vectors.results[0]?.n ?? 0,
    vectorsUpdatedAt: vectors.results[0]?.latest ?? null,
  })
})

// GET /api/dictionary/entry/:id/similar — entries closest in meaning (DICT_VECTORS neighbours).
//
// Query params: limit (default 8, max 30)
// Returns { indexed: false } when the entry has no vector (index not built yet), else
// { indexed: true, results: [{ ...entry, score }] }.
dictionaryRoutes.get('/entry/:id/similar', async (c) => {
  const id = Number.parseInt(c.req.param('id'), 10)
  if (!Number.isFinite(id)) return c.json({ error: 'Bad entry id' }, 400)
  const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') ?? '', 10) || 8, 1), 30)
  const { indexed, exists, results } = await similarEntries(c.env, id, limit)
  if (!exists) return c.json({ error: 'Entry not found' }, 404)
  return c.json({ indexed, results: results.map((m) => ({ ...m.entry, score: m.score })) })
})

// POST /api/dictionary/vectors/refresh
// Starts the workflow that embeds CEDICT entries into DICT_VECTORS (semantic search).
dictionaryRoutes.post('/vectors/refresh', async (c) => {
  const jobId = `dictionary-vectors-${Date.now()}`
  await c.env.DB.prepare(`INSERT INTO dictionary_vectors_job (id) VALUES (?)`).bind(jobId).run()
  await c.env.REFRESH_DICTIONARY_VECTORS_WORKFLOW.create({ id: jobId, params: { jobId } })
  return c.json({ jobId })
})

// GET /api/dictionary/vectors/refresh/:jobId
dictionaryRoutes.get('/vectors/refresh/:jobId', async (c) => {
  const job = await c.env.DB.prepare(
    `SELECT id, status, stage, total, processed, removed, started_at, completed_at, error
     FROM dictionary_vectors_job WHERE id = ?`,
  )
    .bind(c.req.param('jobId'))
    .first<{
      id: string; status: string; stage: string | null; total: number | null; processed: number; removed: number
      started_at: string; completed_at: string | null; error: string | null
    }>()
  if (!job) return c.json({ error: 'Job not found' }, 404)
  return c.json({
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    total: job.total,
    processed: job.processed,
    removed: job.removed,
    percent: job.total ? Math.round((job.processed / job.total) * 100) : job.status === 'completed' ? 100 : null,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    error: job.error,
  })
})

// POST /api/dictionary/char-data/refresh
// Starts the workflow that loads word frequencies (jieba) and Unihan strokes/radicals.
dictionaryRoutes.post('/char-data/refresh', async (c) => {
  const jobId = `char-data-refresh-${Date.now()}`
  await c.env.DB.prepare(`INSERT INTO char_data_refresh_job (id) VALUES (?)`).bind(jobId).run()
  await c.env.REFRESH_CHAR_DATA_WORKFLOW.create({ id: jobId, params: { jobId } })
  return c.json({ jobId })
})

// GET /api/dictionary/char-data/refresh/:jobId
dictionaryRoutes.get('/char-data/refresh/:jobId', async (c) => {
  const job = await c.env.DB.prepare(
    `SELECT id, status, stage, total, processed, started_at, completed_at, error
     FROM char_data_refresh_job WHERE id = ?`,
  )
    .bind(c.req.param('jobId'))
    .first<{
      id: string; status: string; stage: string | null; total: number | null; processed: number
      started_at: string; completed_at: string | null; error: string | null
    }>()
  if (!job) return c.json({ error: 'Job not found' }, 404)
  return c.json({
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    total: job.total,
    processed: job.processed,
    percent: job.total ? Math.round((job.processed / job.total) * 100) : null,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    error: job.error,
  })
})

dictionaryRoutes.route('/components', charIdsRoutes)

export default dictionaryRoutes
