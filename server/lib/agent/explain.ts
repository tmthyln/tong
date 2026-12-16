// Shared core for the "Explain" and "Disambiguate" capabilities.
//
// Extracted from server/routes/dictionary.ts so the same logic can be used both
// standalone (the existing POST /api/dictionary/explain|disambiguate routes) and
// by the translation agent. The routes stay thin wrappers over these functions;
// Both go through the shared LLM client (server/lib/extraction/llm.ts), so any
// Workers AI chat model works; eval/explain benchmarks the candidates.

import { workersAiClient, type ChatMessage, type ChatRequest, type ChatResult, type LlmClient } from '../extraction/llm'

/**
 * eval/reader explain (21 reader cases, 12 models, glm-5.3 + gpt-oss-120b judging):
 * deepseek-v4.1-flash 4.71 / 5 with no wrong answers, then glm-5.3 4.66 (5× the
 * cost), qwen3.8-27b 4.64, gemma-4-26b 4.59; the previous llama-3.3-70b scored 3.98
 * with 4 wrong (说 in 不亦说乎 as "to say"). deepseek's 20 requests a minute are
 * shared with Meaning, Define and the wiki, so gemma (300/min, $0.11 per 1k) answers
 * when it fails.
 */
export const EXPLAIN_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214'
export const EXPLAIN_FALLBACK_MODEL = '@cf/google/gemma-4-26b-a4b-it'
export const EXPLAIN_TEMPERATURE = 0.3
/** Room for 2–3 sentences (and a reasoning model's short think, if any). */
export const EXPLAIN_MAX_TOKENS = 500

const TUTOR_SYSTEM_PROMPT =
  'You are a Chinese language tutor. Give direct, compact explanations in English. ' +
  'Never use filler phrases like "In this passage", "The context suggests", "Here,", ' +
  'or "This word". Start immediately with the meaning or usage.'

export interface ExplainEntry {
  traditional: string
  simplified: string
  pinyin: string
  definitions: string[]
}

export interface DisambiguateEntry extends ExplainEntry {
  id: number
}

export interface ExplainParams {
  term: string
  /** Dictionary entries, the one that fits first (Define puts its resolved entry there). */
  entries: ExplainEntry[]
  documentId: number
  chunkId: number
  /** Text just before / after the selection: marks which occurrence is meant. */
  before?: string
  after?: string
  /** What Define resolved the selection to. */
  resolved?: ExplainResolution
}

export interface ExplainResolution {
  /** The word the selection belongs to as used here (the selection, or a longer word). */
  word?: string
  /** The selection cuts across words here; `word` lists them. */
  split?: boolean
  /** Senses of entries[0] that apply here (Define's AI step). */
  senses?: string[]
  /** An AI gloss, when CEDICT has no entry that fits. */
  gloss?: string
  /** The selection is a phrase: its words, in order. */
  parts?: ExplainEntry[]
}

export interface DisambiguateParams {
  term: string
  entries: DisambiguateEntry[]
  documentId: number
  chunkId: number
}

export type ExplainResult =
  | { ok: true; explanation: string }
  | { ok: false; status: 404; error: string }

export type DisambiguateResult =
  | { ok: true; explanation: string; entryId: number | undefined }
  | { ok: false; status: 404; error: string }

export interface ExplainDeps {
  llm?: LlmClient
}

/**
 * Fetch the target chunk plus its ±2 neighbors, concatenated for prompt context.
 * Returns `null` if the chunk does not exist in the given document.
 */
export async function fetchContextWindow(
  env: Env,
  documentId: number,
  chunkId: number,
): Promise<string | null> {
  const targetChunk = await env.DB
    .prepare('SELECT chunk_order FROM text_chunk WHERE id = ? AND source_document_id = ?')
    .bind(chunkId, documentId)
    .first<{ chunk_order: number }>()

  if (!targetChunk) return null

  const order = targetChunk.chunk_order

  const { results: contextChunks } = await env.DB
    .prepare(
      `SELECT content FROM text_chunk
       WHERE source_document_id = ?
         AND chunk_order BETWEEN ? AND ?
       ORDER BY chunk_order`,
    )
    .bind(documentId, order - 2, order + 2)
    .all<{ content: string }>()

  return contextChunks.map((r) => r.content).join('\n\n')
}

function formatEntry(e: ExplainEntry): string {
  return `${e.traditional} (${e.pinyin}): ${e.definitions.join('; ')}`
}

/** Wrap the selected occurrence of `term` in 【】 when before/after (or uniqueness) locate it in the text. */
export function markSelection(text: string, term: string, before = '', after = ''): string {
  for (const n of [12, 6, 3, 0]) {
    const b = before.slice(-n)
    const a = after.slice(0, n)
    const probe = b + term + a
    const at = text.indexOf(probe)
    // Only an occurrence the probe pins down (unique in the text).
    if (at >= 0 && text.indexOf(probe, at + 1) < 0) {
      const i = at + b.length
      return `${text.slice(0, i)}【${term}】${text.slice(i + term.length)}`
    }
  }
  return text
}

function resolutionText(term: string, entries: ExplainEntry[], resolved: ExplainResolution | undefined): string {
  const top = entries[0]
  if (resolved?.split && resolved.word) {
    return `In this text "${term}" is not one word: it cuts across ${resolved.word.split(' ').join(' + ')}.${top ? `\nOn its own: ${formatEntry(top)}` : ''}`
  }
  if (resolved?.parts?.length) {
    return `A phrase; its words:\n${resolved.parts.map((p) => (p.definitions.length ? formatEntry(p) : `${p.traditional}: (not in the dictionary)`)).join('\n')}`
  }
  if (!top) return resolved?.gloss ? `Not in the dictionary. Suggested gloss: ${resolved.gloss}` : '(no dictionary entry)'
  const word = resolved?.word && resolved.word !== term ? `As used here, "${term}" is part of the word ${resolved.word}.\n` : ''
  const senses = resolved?.senses?.length
    ? `${top.traditional} (${top.pinyin}), the sense that applies here: ${resolved.senses.join('; ')}\nAll senses: ${top.definitions.join('; ')}`
    : formatEntry(top)
  return word + senses
}

/** The Explain prompt for a selection and its surrounding text (±2 chunks). */
export function explainMessages(
  params: Pick<ExplainParams, 'term' | 'entries' | 'before' | 'after' | 'resolved'>,
  contextText: string,
): ChatMessage[] {
  const { term, entries, resolved } = params
  const otherEntries = entries.slice(1, 5)
  const otherEntriesText =
    otherEntries.length > 0 ? otherEntries.map(formatEntry).join('\n') : '(none)'
  const marked = markSelection(contextText, term, params.before, params.after)
  const where = marked !== contextText ? ' (marked 【】 in the text)' : ''

  return [
    { role: 'system', content: TUTOR_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `The learner selected "${term}"${where} and has read this definition:
${resolutionText(term, entries, resolved)}

Other dictionary entries for it:
${otherEntriesText}

Text:
${marked}

In 2–3 sentences, explain what "${term}" means in this sentence, building on the definition above: which sense applies and why, and how it works here (grammatical role, nuance or connotation, a set phrase or construction it is part of; for a phrase, how its words combine). Do not repeat the definition word for word.`,
    },
  ]
}

/** EXPLAIN_MODEL, or EXPLAIN_FALLBACK_MODEL when it fails (rate limit, capacity, outage). */
async function chatWithFallback(llm: LlmClient, req: Omit<ChatRequest, 'model'>): Promise<ChatResult> {
  try {
    return await llm.chat({ ...req, model: EXPLAIN_MODEL })
  } catch (err) {
    console.warn(`explain: ${EXPLAIN_MODEL} failed (${err instanceof Error ? err.message : String(err)}); using ${EXPLAIN_FALLBACK_MODEL}`)
    return llm.chat({ ...req, model: EXPLAIN_FALLBACK_MODEL })
  }
}

/** A model's reply without stray reasoning (<think>…</think>) or wrapping quotes. */
export function cleanExplanation(content: string | null): string {
  return (content ?? '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .trim()
}

/** Explain what `term` means where the learner selected it, building on the definition shown (2–3 sentences). */
export async function explainTermInContext(
  env: Env,
  params: ExplainParams,
  deps: ExplainDeps = {},
): Promise<ExplainResult> {
  const contextText = await fetchContextWindow(env, params.documentId, params.chunkId)
  if (contextText === null) return { ok: false, status: 404, error: 'Chunk not found' }

  const llm = deps.llm ?? workersAiClient(env.AI, { attempts: 1 })
  const r = await chatWithFallback(llm, {
    messages: explainMessages(params, contextText),
    temperature: EXPLAIN_TEMPERATURE,
    maxCompletionTokens: EXPLAIN_MAX_TOKENS,
    json: false,
  })
  return { ok: true, explanation: cleanExplanation(r.content) }
}

/** Pick which dictionary entry best matches the usage and explain why. */
export async function disambiguateTerm(
  env: Env,
  params: DisambiguateParams,
  deps: ExplainDeps = {},
): Promise<DisambiguateResult> {
  const { term, entries, documentId, chunkId } = params

  const contextText = await fetchContextWindow(env, documentId, chunkId)
  if (contextText === null) return { ok: false, status: 404, error: 'Chunk not found' }

  const entriesList = entries
    .map((e, i) => `${i + 1}. [id=${e.id}] ${e.traditional} (${e.pinyin}): ${e.definitions.join('; ')}`)
    .join('\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: TUTOR_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `The learner selected: "${term}"

Dictionary entries (numbered):
${entriesList}

Surrounding text:
${contextText}

Which entry best matches how "${term}" is used here?
Reply with JSON: { "entryId": <number>, "explanation": "<1–2 sentences>" }
The explanation should say which meaning applies and why, without filler phrases.`,
    },
  ]

  const llm = deps.llm ?? workersAiClient(env.AI, { attempts: 1 })
  const r = await chatWithFallback(llm, { messages, temperature: EXPLAIN_TEMPERATURE, maxCompletionTokens: EXPLAIN_MAX_TOKENS, json: true })
  const raw = cleanExplanation(r.content) || '{}'
  let parsed: { entryId?: unknown; explanation?: unknown } = {}
  try {
    parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
  } catch {
    /* fall through to defaults */
  }

  const validIds = new Set(entries.map((e) => e.id))
  const entryId =
    typeof parsed.entryId === 'number' && validIds.has(parsed.entryId)
      ? parsed.entryId
      : entries[0]?.id
  const explanation = typeof parsed.explanation === 'string' ? parsed.explanation : ''

  return { ok: true, explanation, entryId }
}
