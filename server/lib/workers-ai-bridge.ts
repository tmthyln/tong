// Serves the container's virtual-host requests (http://workers-ai.tong/*)
// from inside the Workers runtime, via UmapContainer's outbound interception.

import { embedTexts } from './embedding'
import { withRetry, workersAiClient } from './extraction/llm'

/**
 * Names the document map's topic clusters. The label-quality eval (eval/topics)
 * chose glm-5.3-flash (descriptive 4.47, fully faithful 0.87, match 0.97);
 * Workers AI retired it on 2026-11-20. Of the models still in the catalog,
 * deepseek-v4.1-flash is best or tied on every label metric (4.33 / 0.83 /
 * 0.97) at ~$0.10 per run; glm-4.7-flash is the cheap alternative (4.28 /
 * 0.82 / 0.955 at ~$0.025). The 1214 snapshot replaced 1017 (retired 2026-12-28):
 * re-judged by glm-5.3 + gpt-oss-120b (deepseek-v4-pro, the old judge, is retired),
 * it is within 1017's own run-to-run spread (descriptive 4.72 vs 4.68–4.70, faithful
 * .962 vs .946–.967, match .945 vs .925–.980).
 */
export const TOPIC_NAMING_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214'

// Single owner of the virtual hostname: umap.ts uses it as the interception
// key and injects it into the container as WORKERS_AI_BASE_URL.
export const WORKERS_AI_VIRTUAL_HOST = 'workers-ai.tong'

const EMBED_BATCH_SIZE = 90
// Workers AI answers 3040 "Capacity temporarily exceeded" when too many
// embedding calls are in flight at once: the topic job's ~5,000-keyphrase
// vocabulary is 56 batches, and firing them all together lost about half
// (probed 2026-11-23; 8 at a time never failed). So batches run in bounded
// rounds, each batch retried with backoff.
const EMBED_CONCURRENCY = 8
const EMBED_ATTEMPTS = 3

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

interface ChatRequestBody {
  messages?: ChatMessage[]
  temperature?: number
  max_tokens?: number
}

interface EmbedRequestBody {
  texts?: string[]
}

export async function handleWorkersAiRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: 'method not allowed' }, { status: 405 })
  }
  const path = new URL(request.url).pathname
  try {
    if (path === '/chat') return await handleChat(request, env)
    if (path === '/embed') return await handleEmbed(request, env)
    return Response.json({ error: 'not found' }, { status: 404 })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'workers-ai bridge failure'
    console.error(`[workers-ai bridge] ${path} failed: ${message}`)
    // Paid-plan models allow 20 requests/min per account; say so with a 429 so
    // the container waits out the window instead of burning quick retries.
    return Response.json({ error: message }, { status: isRateLimit(message) ? 429 : 500 })
  }
}

/** Workers AI error 3021: "rate limiting: inference request per min rate reached". */
export function isRateLimit(message: string): boolean {
  return /\b3021\b|rate limit/i.test(message)
}

async function handleChat(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as ChatRequestBody
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return Response.json({ error: 'messages required' }, { status: 400 })
  }
  // Same call shape as the eval (thinking off, plain-text answer); token-budget
  // policy lives in the Python caller (workers_ai.py).
  const result = await workersAiClient(env.AI, { attempts: 2 }).chat({
    model: TOPIC_NAMING_MODEL,
    messages: body.messages as ChatMessage[],
    temperature: body.temperature ?? 0.4,
    maxCompletionTokens: body.max_tokens ?? 1024,
    json: false,
  })
  const content = result.content ?? ''
  return Response.json({ content })
}

async function handleEmbed(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as EmbedRequestBody
  if (!Array.isArray(body.texts) || body.texts.length === 0) {
    return Response.json({ error: 'texts required' }, { status: 400 })
  }
  const batches: string[][] = []
  for (let i = 0; i < body.texts.length; i += EMBED_BATCH_SIZE) {
    batches.push(body.texts.slice(i, i + EMBED_BATCH_SIZE))
  }
  const vectors: number[][] = []
  for (let i = 0; i < batches.length; i += EMBED_CONCURRENCY) {
    const round = await Promise.all(
      batches
        .slice(i, i + EMBED_CONCURRENCY)
        .map((texts) => withRetry(() => embedTexts(env, texts, 'clustering'), EMBED_ATTEMPTS))
    )
    for (const r of round) vectors.push(...r)
  }
  return Response.json({ vectors })
}
