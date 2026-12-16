/**
 * Within-document coreference: group a document's chunk-scope entities into
 * document-scope parent entities.
 *
 * One LLM call per document over its distinct surface forms (text, type,
 * frequency, one context each) via the generic resolver in ./extraction/resolve.
 * Identical strings are merged deterministically; the model joins aliases
 * (劉備 / 玄德 / 劉玄德, 杰克 / 老杰克) and names each entity. The previous
 * implementation sent every mention of every exact/edit-distance component —
 * hundreds of lines for a main character, often truncated — and could not join
 * aliases that share no characters. Model and options chosen from the local eval
 * (eval/resolution): glm-5.3-flash without contexts was on or near the frontier
 * on both corpora (F1 0.80 douluo / 0.84 sanguo); Workers AI retired it on
 * 2026-11-20. qwen3.8-27b is the best model still in the catalog for the same
 * strategy (0.84 / 0.73; next deepseek-v4.1-flash 0.77 / 0.69).
 */
import { resolveCoreference, combineConflicts, typeConflict, type CorefConflict, type CorefForm } from './extraction/resolve'
import { workersAiClient, type LlmClient } from './extraction/llm'

export const COREFERENCE_MODEL = '@cf/qwen/qwen3.8-27b' as keyof AiModels

export interface CoreferenceOptions {
  model?: string
  /** Show the model a context snippet per form (default false: in the eval it cost ~5× for no consistent gain). */
  context?: boolean
  /** Inject a client (tests, local scripts). Defaults to the env.AI binding. */
  client?: LlmClient
}

export interface CoreferenceResult {
  documentEntities: number
  chunkEntitiesLinked: number
  /** Model failures; the document still gets identical-text merges. */
  errors: string[]
  /** Model merges refused by the type and scope checks. */
  vetoed: string[]
}

/** D1 caps bound parameters per statement at 100. */
const ID_BATCH = 90

/**
 * Resolve document-wide entity coreference and (re)create a document-scope
 * parent for every resolved entity — including names mentioned only once, so
 * they appear in the document graph and can be linked across documents by
 * scope promotion. Idempotent: clears previous document-scope entities first. Never throws on
 * model failure — falls back to identical-text grouping and reports `errors`.
 */
export async function resolveDocumentCoreference(
  documentId: number,
  env: Env,
  opts: CoreferenceOptions = {},
): Promise<CoreferenceResult> {
  // Idempotency: clear previous coreference results (children first, so the
  // parent_id cascade does not delete them).
  await env.DB.batch([
    env.DB.prepare(`UPDATE extracted_entity SET parent_id = NULL WHERE source_document_id = ? AND scope = 'chunk'`).bind(documentId),
    env.DB.prepare(`DELETE FROM extracted_entity WHERE source_document_id = ? AND scope = 'document'`).bind(documentId),
  ])

  const rows = await env.DB.prepare(
    `SELECT ee.id, ee.entity_type, ee.extracted_text, ee.chunk_start_index, ee.chunk_end_index,
            tc.content AS chunk_content
     FROM extracted_entity ee
     JOIN text_chunk tc ON tc.id = ee.source_chunk_id
     WHERE ee.source_document_id = ? AND ee.scope = 'chunk' AND ee.extracted_text IS NOT NULL
     ORDER BY tc.chunk_order, ee.chunk_start_index`,
  )
    .bind(documentId)
    .all<{
      id: number
      entity_type: string
      extracted_text: string
      chunk_start_index: number | null
      chunk_end_index: number | null
      chunk_content: string
    }>()

  // Distinct surface forms, in first-occurrence order.
  const forms: Array<CorefForm & { ids: number[] }> = []
  const byKey = new Map<string, number>()
  for (const r of rows.results) {
    const key = `${r.extracted_text}\t${r.entity_type}`
    const at = byKey.get(key)
    if (at !== undefined) {
      forms[at].count++
      forms[at].ids.push(r.id)
      continue
    }
    const start = r.chunk_start_index ?? r.chunk_content.indexOf(r.extracted_text)
    const end = r.chunk_end_index ?? start + r.extracted_text.length
    const context =
      start >= 0
        ? (r.chunk_content.slice(Math.max(0, start - 30), start) + '【' + r.extracted_text + '】' + r.chunk_content.slice(end, end + 30)).replace(/\s+/g, ' ')
        : undefined
    byKey.set(key, forms.length)
    forms.push({ text: r.extracted_text, type: r.entity_type, count: 1, context, ids: [r.id] })
  }
  if (forms.length === 0) return { documentEntities: 0, chunkEntitiesLinked: 0, errors: [], vetoed: [] }

  const client = opts.client ?? workersAiClient(env.AI)
  const scope = await scopeConflict(env, documentId, [...new Set(forms.map((f) => f.text))])
  const result = await resolveCoreference(client, forms, {
    model: opts.model ?? (COREFERENCE_MODEL as string),
    context: opts.context ?? false,
    conflict: combineConflicts(typeConflict, scope),
  })
  if (result.errors.length) console.warn(`[coreference] document ${documentId}: ${result.errors.join('; ')}`)
  if (result.vetoed.length) console.log(`[coreference] document ${documentId}: vetoed ${result.vetoed.join('; ')}`)

  const parents = result.entities
    .map((e) => {
      const members = e.forms.map((i) => forms[i])
      const ids = members.flatMap((f) => f.ids)
      const type = [...members].sort((a, b) => b.count - a.count)[0].type
      return { label: e.label, type, ids }
    })
  if (parents.length === 0) return { documentEntities: 0, chunkEntitiesLinked: 0, errors: result.errors, vetoed: result.vetoed }

  const inserted = await env.DB.batch<{ id: number }>(
    parents.map((p) =>
      env.DB.prepare(
        `INSERT INTO extracted_entity (source_document_id, source_chunk_id, entity_type, extracted_text, label, scope)
         VALUES (?, NULL, ?, NULL, ?, 'document') RETURNING id`,
      ).bind(documentId, p.type, p.label),
    ),
  )
  const updates: D1PreparedStatement[] = []
  parents.forEach((p, i) => {
    const parentId = inserted[i].results[0].id
    for (let k = 0; k < p.ids.length; k += ID_BATCH) {
      const ids = p.ids.slice(k, k + ID_BATCH)
      updates.push(env.DB.prepare(`UPDATE extracted_entity SET parent_id = ? WHERE id IN (${ids.map(() => '?').join(', ')})`).bind(parentId, ...ids))
    }
  })
  await env.DB.batch(updates)

  const linked = parents.reduce((n, p) => n + p.ids.length, 0)
  console.log(`[coreference] document ${documentId}: ${parents.length} document entities over ${linked} chunk entities (${forms.length} surface forms)`)
  return { documentEntities: parents.length, chunkEntitiesLinked: linked, errors: result.errors, vetoed: result.vetoed }
}

/**
 * The knowledge scope's verdict on merging two names: a conflict when each is
 * the label of its own scope entity and, in the scope's other documents, each
 * name is mostly a mention of its own entity rather than of the other's. The
 * model sees names without context and joins a title with whoever is around
 * (大师 with 唐三 in one chapter, with 老杰克 in two others); the rest of the
 * scope knows 大师 is somebody. A nickname the scope already joins (小三, mostly
 * under 唐三 even where some chapter left it alone) stays mergeable. Null when
 * the document has no knowledge scope or the scope has no entities yet.
 */
async function scopeConflict(env: Env, documentId: number, texts: string[]): Promise<CorefConflict | null> {
  const doc = await env.DB.prepare('SELECT knowledge_scope_id FROM document WHERE id = ?')
    .bind(documentId)
    .first<{ knowledge_scope_id: number | null }>()
  if (doc?.knowledge_scope_id == null) return null
  const { results } = await env.DB.prepare(
    `SELECT s.id AS sid, s.label, c.extracted_text AS text, COUNT(*) AS n
     FROM extracted_entity s
     JOIN extracted_entity d ON d.parent_id = s.id AND d.scope = 'document'
     JOIN extracted_entity c ON c.parent_id = d.id AND c.scope = 'chunk'
     WHERE s.scope = 'scope' AND s.knowledge_scope_id = ? AND d.source_document_id != ?
       AND c.extracted_text IN (SELECT value FROM json_each(?))
     GROUP BY s.id, c.extracted_text`,
  )
    .bind(doc.knowledge_scope_id, documentId, JSON.stringify(texts))
    .all<{ sid: number; label: string; text: string; n: number }>()
  if (results.length === 0) return null

  // Mentions of each name per scope entity, and each name's own entity: the
  // one labelled with it that holds most of its mentions.
  const under = new Map<string, Map<number, number>>()
  const own = new Map<string, { sid: number; n: number }>()
  for (const r of results) {
    let m = under.get(r.text)
    if (!m) under.set(r.text, (m = new Map()))
    m.set(r.sid, r.n)
    if (r.label === r.text && r.n > (own.get(r.text)?.n ?? 0)) own.set(r.text, { sid: r.sid, n: r.n })
  }
  const count = (text: string, sid: number) => under.get(text)?.get(sid) ?? 0
  return (a, b) => {
    const oa = own.get(a.text)
    const ob = own.get(b.text)
    if (!oa || !ob || oa.sid === ob.sid) return null
    const crossA = count(a.text, ob.sid)
    const crossB = count(b.text, oa.sid)
    if (oa.n <= crossA || ob.n <= crossB) return null
    return `scope: ${a.text} (${oa.n} vs ${crossA}) and ${b.text} (${ob.n} vs ${crossB}) are separate entities elsewhere`
  }
}
