// In-memory stand-ins for Vectorize and the embedding model, so semantic
// dictionary search runs end to end in vitest. The fake embedding is a hashed
// bag of words (Latin words, single Han characters) — it checks plumbing and
// ranking code, not embedding quality (that is eval/dictionary-meaning).

const DIM = 512

function tokens(text: string): string[] {
  return [
    ...(text.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => !STOP.has(w)),
    ...(text.match(/\p{Script=Han}/gu) ?? []),
  ]
}
const STOP = new Set(['a', 'an', 'the', 'to', 'of', 'title', 'text', 'task', 'query', 'search', 'result', 'none', 'sb', 'sth'])

function hash(s: string): number {
  let h = 2166136261
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0)!, 16777619)
  return h >>> 0
}

/** Strip EmbeddingGemma prompt scaffolding ("title: X | text: …", "task: … | query: …"). */
function content(input: string): string {
  return input.replace(/^task: [^|]*\| query: /, '').replace(/^title: ([^|]*)\| text: /, '$1 ')
}

export function fakeEmbedding(text: string): number[] {
  const v = new Array<number>(DIM).fill(0)
  for (const t of tokens(content(text))) v[hash(t) % DIM]! += 1
  const n = Math.hypot(...v) || 1
  return v.map((x) => x / n)
}

export interface FakeAi {
  run: (model: string, args: { input?: string[]; messages?: Array<{ content: string }> }) => Promise<unknown>
  calls: number
}

/**
 * Embeddings for `input` calls; chat calls (`messages`) get `chat(lastUserMessage)`
 * as an OpenAI-style completion (default: an empty word list).
 */
export function fakeEmbeddingAi(chat: (prompt: string) => string = () => '{"words": []}'): FakeAi {
  const ai: FakeAi = {
    calls: 0,
    run: async (_model, args) => {
      ai.calls++
      if (args.messages) return { choices: [{ message: { content: chat(args.messages.at(-1)!.content) }, finish_reason: 'stop' }] }
      return { data: (args.input ?? []).map((t, index) => ({ index, embedding: fakeEmbedding(t) })) }
    },
  }
  return ai
}

type Meta = Record<string, string | number>
type Filter = Record<string, string | number | { $eq?: unknown; $ne?: unknown; $in?: unknown[]; $nin?: unknown[] }>

function passes(meta: Meta, filter?: Filter): boolean {
  if (!filter) return true
  return Object.entries(filter).every(([k, cond]) => {
    const v = meta[k]
    if (typeof cond !== 'object') return v === cond
    if ('$eq' in cond && v !== cond.$eq) return false
    if ('$ne' in cond && v === cond.$ne) return false
    if (cond.$in && !cond.$in.includes(v)) return false
    if (cond.$nin && cond.$nin.includes(v)) return false
    return true
  })
}

/**
 * Bag-of-words cosine mapped onto the real model's score scale: nothing in common →
 * 0.40 (like gibberish, under QUERY_FLOOR); one shared word of a few → ~0.55.
 */
function calibrate(cos: number): number {
  return 0.4 + 0.5 * cos
}

export interface FakeVectorize {
  store: Map<string, { values: number[]; metadata: Meta }>
  upsert(vectors: Array<{ id: string; values: number[]; metadata?: Meta }>): Promise<{ mutationId: string }>
  deleteByIds(ids: string[]): Promise<{ mutationId: string }>
  query(vector: number[], opts?: { topK?: number; filter?: Filter }): Promise<{ count: number; matches: Array<{ id: string; score: number }> }>
  queryById(id: string, opts?: { topK?: number; filter?: Filter }): Promise<{ count: number; matches: Array<{ id: string; score: number }> }>
}

export function fakeVectorize(): FakeVectorize {
  const store = new Map<string, { values: number[]; metadata: Meta }>()
  const query: FakeVectorize['query'] = async (vector, opts = {}) => {
    const matches = [...store.entries()]
      .filter(([, v]) => passes(v.metadata, opts.filter))
      .map(([id, v]) => ({ id, score: calibrate(v.values.reduce((s, x, i) => s + x * vector[i]!, 0)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.topK ?? 5)
    return { count: matches.length, matches }
  }
  return {
    store,
    async upsert(vectors) {
      for (const v of vectors) store.set(v.id, { values: v.values, metadata: v.metadata ?? {} })
      return { mutationId: 'm' }
    },
    async deleteByIds(ids) {
      for (const id of ids) store.delete(id)
      return { mutationId: 'm' }
    },
    query,
    async queryById(id, opts) {
      const v = store.get(id)
      return v ? query(v.values, opts) : { count: 0, matches: [] }
    },
  }
}
