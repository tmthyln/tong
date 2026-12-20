import { embedText } from './embedding'
import { workersAiClient } from './extraction/llm'

/**
 * Model for LLM translation drafts (drafts 0, 1 and term-preference revisions).
 * Chosen by eval/translation (2026-11-19): tied with the best Workers AI models
 * on COMET-22 for zh→en (WMT23, FLORES), ~6× cheaper and 2–5× faster than the
 * previous llama-3.3-70b. Thinking is disabled via the shared client.
 */
export const TRANSLATION_MODEL = '@cf/google/gemma-4-26b-a4b-it'
/** `translator` column label for drafts written by TRANSLATION_MODEL. */
export const TRANSLATOR_LLM = 'ai:gemma4'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const MT_MODEL = '@cf/meta/m2m100-1.2b' as any

export const TRANSLATION_SYSTEM_PROMPT = `You are a literary translator. Translate the target Chinese text into fluent English.
Preserve names, titles, and proper nouns in their Chinese form (pinyin or romanisation).
Do not add commentary. Output only the translated text.`

async function fetchSurroundingChunks(
  documentId: number,
  chunkId: number,
  env: Env
): Promise<{ preceding: Array<{ id: number; content: string }>; following: Array<{ id: number; content: string }> }> {
  const currentChunk = await env.DB.prepare(
    'SELECT chunk_order FROM text_chunk WHERE id = ?'
  )
    .bind(chunkId)
    .first<{ chunk_order: number }>()

  if (!currentChunk) return { preceding: [], following: [] }

  const order = currentChunk.chunk_order

  const [precedingResult, followingResult] = await Promise.all([
    env.DB.prepare(
      'SELECT id, content FROM text_chunk WHERE source_document_id = ? AND chunk_order >= ? AND chunk_order < ? ORDER BY chunk_order ASC'
    )
      .bind(documentId, order - 3, order)
      .all<{ id: number; content: string }>(),
    env.DB.prepare(
      'SELECT id, content FROM text_chunk WHERE source_document_id = ? AND chunk_order > ? AND chunk_order <= ? ORDER BY chunk_order ASC'
    )
      .bind(documentId, order, order + 2)
      .all<{ id: number; content: string }>(),
  ])

  return {
    preceding: precedingResult.results,
    following: followingResult.results,
  }
}

async function fetchSimilarChunksWithTranslations(
  chunkId: number,
  content: string,
  excludeIds: number[],
  env: Env
): Promise<Array<{ content: string; translation: string }>> {
  // Chunk-to-chunk similarity: embed as a document so it lands in the same
  // space as the indexed chunks.
  let vector: number[] | undefined
  try {
    vector = await embedText(env, content, 'document')
  } catch {
    return []
  }
  if (!vector) return []

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let queryResult: any
  try {
    queryResult = await env.CHUNK_VECTORS.query(vector, { topK: 8, namespace: 'document' })
  } catch {
    return []
  }

  const candidateIds = (queryResult?.matches ?? [])
    .map((m: { id: string }) => Number(m.id))
    .filter((id: number) => id !== chunkId && !excludeIds.includes(id))
    .slice(0, 3)

  if (candidateIds.length === 0) return []

  const placeholders = candidateIds.map(() => '?').join(',')
  const rows = await env.DB.prepare(
    `SELECT tc.content AS chunk_content, tr.content AS translation
     FROM text_chunk tc
     JOIN translation_chunk tr ON tr.text_chunk_id = tc.id
     WHERE tc.id IN (${placeholders})
     GROUP BY tc.id
     ORDER BY tr.draft_number DESC, tr.date_created DESC`
  )
    .bind(...candidateIds)
    .all<{ chunk_content: string; translation: string }>()

  return rows.results.map((r) => ({ content: r.chunk_content, translation: r.translation }))
}

export function buildInitialDraftMessages(
  content: string,
  preceding: Array<{ content: string }>,
  following: Array<{ content: string }>,
  similar: Array<{ content: string; translation: string }>
) {
  const parts: string[] = []

  if (preceding.length > 0) {
    parts.push('=== Preceding context ===')
    parts.push(preceding.map((c) => c.content).join('\n'))
  }

  parts.push('=== Text to translate ===')
  parts.push(content)

  if (following.length > 0) {
    parts.push('=== Following context ===')
    parts.push(following.map((c) => c.content).join('\n'))
  }

  if (similar.length > 0) {
    parts.push('=== Similar passages (with translations) ===')
    parts.push(similar.map((s) => `${s.content} → ${s.translation}`).join('\n'))
  }

  parts.push('\nTranslate only the "Text to translate" section.')

  return [
    { role: 'system' as const, content: TRANSLATION_SYSTEM_PROMPT },
    { role: 'user' as const, content: parts.join('\n\n') },
  ]
}

function buildRevisionMessages(
  content: string,
  preceding: Array<{ content: string }>,
  following: Array<{ content: string }>,
  similar: Array<{ content: string; translation: string }>,
  precedingTranslations: string[],
  followingTranslations: string[],
  previousDraft: string
) {
  const parts: string[] = []

  if (preceding.length > 0) {
    parts.push('=== Preceding context ===')
    parts.push(preceding.map((c) => c.content).join('\n'))
  }

  parts.push('=== Text to translate ===')
  parts.push(content)

  if (following.length > 0) {
    parts.push('=== Following context ===')
    parts.push(following.map((c) => c.content).join('\n'))
  }

  if (precedingTranslations.length > 0) {
    parts.push('=== Preceding translations ===')
    parts.push(precedingTranslations.join('\n'))
  }

  if (followingTranslations.length > 0) {
    parts.push('=== Following translations ===')
    parts.push(followingTranslations.join('\n'))
  }

  if (similar.length > 0) {
    parts.push('=== Similar passages (with translations) ===')
    parts.push(similar.map((s) => `${s.content} → ${s.translation}`).join('\n'))
  }

  parts.push('=== Your previous draft ===')
  parts.push(previousDraft)

  parts.push(
    '\nImprove the translation of only the "Text to translate" section, targeting consistency with surrounding translations.'
  )

  return [
    { role: 'system' as const, content: TRANSLATION_SYSTEM_PROMPT },
    { role: 'user' as const, content: parts.join('\n\n') },
  ]
}

async function runTranslation(
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  env: Env
): Promise<string> {
  const result = await workersAiClient(env.AI).chat({
    model: TRANSLATION_MODEL,
    messages,
    temperature: 0.3,
    maxCompletionTokens: 1024,
    json: false,
  })

  const text = result.content?.trim()
  if (!text) throw new Error('Translation failed: no response from LLM')
  return text
}

async function storeTranslation(
  chunkId: number,
  content: string,
  draftNumber: number,
  env: Env,
  translator = TRANSLATOR_LLM
): Promise<void> {
  const now = new Date().toISOString()
  await env.DB.prepare(
    `INSERT INTO translation_chunk (text_chunk_id, content, translator, draft_number, date_created, date_last_modified)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(chunkId, content, translator, draftNumber, now, now)
    .run()
}

/**
 * Insert `content` as the chunk's next draft, numbering it in the same statement (one statement is atomic), so writers
 * racing each other — a user's save, a background retranslation, an accepted suggestion — never share a draft number.
 */
export async function insertNextDraft(env: Env, chunkId: number, content: string, translator: string): Promise<number> {
  const now = new Date().toISOString()
  const row = await env.DB.prepare(
    `INSERT INTO translation_chunk (text_chunk_id, content, translator, draft_number, date_created, date_last_modified)
     SELECT ?, ?, ?, COALESCE(MAX(draft_number), 0) + 1, ?, ? FROM translation_chunk WHERE text_chunk_id = ?
     RETURNING draft_number`
  )
    .bind(chunkId, content, translator, now, now, chunkId)
    .first<{ draft_number: number }>()
  return row!.draft_number
}

/**
 * Write an agent-authored translation as a new draft (translator `ai:agent`).
 * Used when the user accepts a translation suggestion. Follows the draft-number
 * rule: AI-authored content always increments to a new draft.
 */
export async function writeAgentTranslationDraft(
  env: Env,
  chunkId: number,
  content: string
): Promise<{ draftNumber: number }> {
  return { draftNumber: await insertNextDraft(env, chunkId, content, 'ai:agent') }
}

function buildLLMWithMTMessages(
  content: string,
  preceding: Array<{ content: string }>,
  following: Array<{ content: string }>,
  similar: Array<{ content: string; translation: string }>,
  mtTranslation: string | null
) {
  const parts: string[] = []

  if (preceding.length > 0) {
    parts.push('=== Preceding context ===')
    parts.push(preceding.map((c) => c.content).join('\n'))
  }

  parts.push('=== Text to translate ===')
  parts.push(content)

  if (following.length > 0) {
    parts.push('=== Following context ===')
    parts.push(following.map((c) => c.content).join('\n'))
  }

  if (similar.length > 0) {
    parts.push('=== Similar passages (with translations) ===')
    parts.push(similar.map((s) => `${s.content} → ${s.translation}`).join('\n'))
  }

  if (mtTranslation) {
    parts.push('=== Machine translation reference ===')
    parts.push(mtTranslation)
  }

  parts.push(
    '\nTranslate only the "Text to translate" section. Use the machine translation as a reference for vocabulary and proper nouns, but produce a fluent, literary translation.'
  )

  return [
    { role: 'system' as const, content: TRANSLATION_SYSTEM_PROMPT },
    { role: 'user' as const, content: parts.join('\n\n') },
  ]
}

export async function translateChunkInitialDraft(
  chunkId: number,
  documentId: number,
  content: string,
  env: Env
): Promise<void> {
  const { preceding, following } = await fetchSurroundingChunks(documentId, chunkId, env)
  const excludeIds = [chunkId, ...preceding.map((c) => c.id), ...following.map((c) => c.id)]
  const similar = await fetchSimilarChunksWithTranslations(chunkId, content, excludeIds, env)

  const messages = buildInitialDraftMessages(content, preceding, following, similar)
  const translation = await runTranslation(messages, env)
  await storeTranslation(chunkId, translation, 1, env)
}

export async function translateChunkRevision(
  chunkId: number,
  documentId: number,
  content: string,
  env: Env
): Promise<void> {
  const { preceding, following } = await fetchSurroundingChunks(documentId, chunkId, env)
  const excludeIds = [chunkId, ...preceding.map((c) => c.id), ...following.map((c) => c.id)]
  const similar = await fetchSimilarChunksWithTranslations(chunkId, content, excludeIds, env)

  // Fetch latest translation for each surrounding chunk
  const fetchLatest = async (id: number): Promise<string | null> => {
    const row = await env.DB.prepare(
      'SELECT content FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number DESC, date_created DESC LIMIT 1'
    )
      .bind(id)
      .first<{ content: string }>()
    return row?.content ?? null
  }

  const [precedingTranslations, followingTranslations, previousDraftRow] = await Promise.all([
    Promise.all(preceding.map((c) => fetchLatest(c.id))),
    Promise.all(following.map((c) => fetchLatest(c.id))),
    env.DB.prepare(
      'SELECT content FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number DESC, date_created DESC LIMIT 1'
    )
      .bind(chunkId)
      .first<{ content: string }>(),
  ])

  const previousDraft = previousDraftRow?.content ?? ''

  const messages = buildRevisionMessages(
    content,
    preceding,
    following,
    similar,
    precedingTranslations.filter((t): t is string => t !== null),
    followingTranslations.filter((t): t is string => t !== null),
    previousDraft
  )
  const translation = await runTranslation(messages, env)
  await storeTranslation(chunkId, translation, 2, env)
}

// draft_number = -1: raw machine translation baseline
export async function translateChunkMTBaseline(
  chunkId: number,
  content: string,
  env: Env
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (env.AI as any).run(MT_MODEL, {
    text: content,
    source_lang: 'chinese',
    target_lang: 'english',
  })

  const text =
    result && typeof result === 'object' && 'translated_text' in result
      ? (result.translated_text as string)
      : undefined
  if (!text) throw new Error('MT baseline failed: no translation returned')
  await storeTranslation(chunkId, text.trim(), -1, env, 'mt:m2m100')
}

// draft_number = 0: LLM translation with MT output as reference context
export async function translateChunkLLMWithMTContext(
  chunkId: number,
  documentId: number,
  content: string,
  env: Env
): Promise<void> {
  const [{ preceding, following }, mtRow] = await Promise.all([
    fetchSurroundingChunks(documentId, chunkId, env),
    env.DB.prepare(
      'SELECT content FROM translation_chunk WHERE text_chunk_id = ? AND draft_number = -1 LIMIT 1'
    )
      .bind(chunkId)
      .first<{ content: string }>(),
  ])

  const excludeIds = [chunkId, ...preceding.map((c) => c.id), ...following.map((c) => c.id)]
  const similar = await fetchSimilarChunksWithTranslations(chunkId, content, excludeIds, env)

  const messages = buildLLMWithMTMessages(content, preceding, following, similar, mtRow?.content ?? null)
  const translation = await runTranslation(messages, env)
  await storeTranslation(chunkId, translation, 0, env, `${TRANSLATOR_LLM}-mt`)
}

function buildTermPreferenceMessages(
  content: string,
  preceding: Array<{ content: string }>,
  following: Array<{ content: string }>,
  similar: Array<{ content: string; translation: string }>,
  preferredTerms: Array<{ text: string; translation: string }>,
  existingTranslation: string
) {
  const parts: string[] = []

  if (preceding.length > 0) {
    parts.push('=== Preceding context ===')
    parts.push(preceding.map((c) => c.content).join('\n'))
  }

  parts.push('=== Text to translate ===')
  parts.push(content)

  if (following.length > 0) {
    parts.push('=== Following context ===')
    parts.push(following.map((c) => c.content).join('\n'))
  }

  if (similar.length > 0) {
    parts.push('=== Similar passages (with translations) ===')
    parts.push(similar.map((s) => `${s.content} → ${s.translation}`).join('\n'))
  }

  parts.push('=== Current translation ===')
  parts.push(existingTranslation)

  parts.push('=== Preferred term translations ===')
  parts.push(preferredTerms.map((t) => `「${t.text}」 → "${t.translation}"`).join('\n'))

  parts.push(
    '\nReview the current translation in light of the preferred term above.\nIf the source text contains the entity, revise the translation to use the preferred\nrendering. If no change is warranted, return the translation as-is.'
  )

  return [
    { role: 'system' as const, content: TRANSLATION_SYSTEM_PROMPT },
    { role: 'user' as const, content: parts.join('\n\n') },
  ]
}

export async function retranslateChunkWithTermPreferences(
  chunkId: number,
  documentId: number,
  content: string,
  preferredTerms: Array<{ text: string; translation: string }>,
  env: Env
): Promise<void> {
  const { preceding, following } = await fetchSurroundingChunks(documentId, chunkId, env)
  const excludeIds = [chunkId, ...preceding.map((c) => c.id), ...following.map((c) => c.id)]
  const similar = await fetchSimilarChunksWithTranslations(chunkId, content, excludeIds, env)

  const latestDraftRow = await env.DB.prepare(
    'SELECT content FROM translation_chunk WHERE text_chunk_id = ? ORDER BY draft_number DESC LIMIT 1'
  ).bind(chunkId).first<{ content: string }>()
  const existingTranslation = latestDraftRow?.content ?? ''

  const messages = buildTermPreferenceMessages(content, preceding, following, similar, preferredTerms, existingTranslation)
  const translation = await runTranslation(messages, env)
  // numbered when written: the user may have saved a draft during the LLM call
  await insertNextDraft(env, chunkId, translation, TRANSLATOR_LLM)
}
