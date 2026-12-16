import { describe, it, expect, vi } from 'vitest'
import { explainTermInContext, disambiguateTerm } from './explain'

// Mocks env.DB (prepare→bind→first/all) and env.AI.run. The DB chain is shared:
// fetchContextWindow calls first() (chunk order) then all() (context chunks).
function makeEnv(opts: {
  chunkOrder: number | null
  context?: { content: string }[]
  aiResponse?: string
}) {
  const first = vi.fn().mockResolvedValue(
    opts.chunkOrder === null ? null : { chunk_order: opts.chunkOrder },
  )
  const all = vi.fn().mockResolvedValue({ results: opts.context ?? [] })
  const bind = vi.fn(() => ({ first, all }))
  const prepare = vi.fn(() => ({ bind }))
  const run = vi.fn().mockResolvedValue({ response: opts.aiResponse ?? '' })
  const env = { DB: { prepare }, AI: { run } } as unknown as Env
  return { env, prepare, first, all, run }
}

const EXPLAIN_ENTRIES = [
  { traditional: '如此', simplified: '如此', pinyin: 'ru2 ci3', definitions: ['so', 'thus'] },
]

const DISAMBIG_ENTRIES = [
  { id: 10, traditional: '行', simplified: '行', pinyin: 'xing2', definitions: ['to walk'] },
  { id: 20, traditional: '行', simplified: '行', pinyin: 'hang2', definitions: ['a row; a trade'] },
]

describe('explainTermInContext', () => {
  it('returns the model explanation when the chunk is found', async () => {
    const { env, run } = makeEnv({
      chunkOrder: 5,
      context: [{ content: '前文。' }, { content: '目标句。' }],
      aiResponse: '强调程度。',
    })

    const result = await explainTermInContext(env, {
      term: '如此',
      entries: EXPLAIN_ENTRIES,
      documentId: 1,
      chunkId: 2,
    })

    expect(result).toEqual({ ok: true, explanation: '强调程度。' })
    expect(run).toHaveBeenCalledTimes(1)
    // Context window and term are threaded into the prompt.
    const promptArgs = run.mock.calls[0][1] as { messages: { content: string }[] }
    expect(promptArgs.messages[1].content).toContain('如此')
    expect(promptArgs.messages[1].content).toContain('目标句。')
  })

  it('marks the selected occurrence and threads what Define resolved into the prompt', async () => {
    const { env, run } = makeEnv({
      chunkOrder: 5,
      context: [{ content: '他走了。银行今天不开门，他只好走了。' }],
      aiResponse: '…',
    })
    await explainTermInContext(env, {
      term: '走',
      entries: [{ traditional: '走', simplified: '走', pinyin: 'zou3', definitions: ['to walk', 'to leave'] }],
      documentId: 1,
      chunkId: 2,
      before: '他只好',
      after: '了。',
      resolved: { senses: ['to leave'] },
    })
    const prompt = (run.mock.calls[0][1] as { messages: { content: string }[] }).messages[1].content
    expect(prompt).toContain('他走了。银行今天不开门，他只好【走】了。')
    expect(prompt).toContain('the sense that applies here: to leave')
  })

  it('returns a 404 result and skips the model when the chunk is missing', async () => {
    const { env, run } = makeEnv({ chunkOrder: null })

    const result = await explainTermInContext(env, {
      term: '如此',
      entries: EXPLAIN_ENTRIES,
      documentId: 1,
      chunkId: 999,
    })

    expect(result).toEqual({ ok: false, status: 404, error: 'Chunk not found' })
    expect(run).not.toHaveBeenCalled()
  })
})

describe('disambiguateTerm', () => {
  it('returns the chosen entryId and explanation from valid JSON', async () => {
    const { env } = makeEnv({
      chunkOrder: 3,
      context: [{ content: '银行营业。' }],
      aiResponse: '{"entryId": 20, "explanation": "means a trade/row here"}',
    })

    const result = await disambiguateTerm(env, {
      term: '行',
      entries: DISAMBIG_ENTRIES,
      documentId: 1,
      chunkId: 2,
    })

    expect(result).toEqual({ ok: true, entryId: 20, explanation: 'means a trade/row here' })
  })

  it('falls back to the first entry id when the model returns an unknown id', async () => {
    const { env } = makeEnv({
      chunkOrder: 3,
      aiResponse: '{"entryId": 999, "explanation": "x"}',
    })

    const result = await disambiguateTerm(env, {
      term: '行',
      entries: DISAMBIG_ENTRIES,
      documentId: 1,
      chunkId: 2,
    })

    expect(result).toMatchObject({ ok: true, entryId: 10, explanation: 'x' })
  })

  it('falls back to the first entry id and empty explanation on malformed JSON', async () => {
    const { env } = makeEnv({ chunkOrder: 3, aiResponse: 'not json at all' })

    const result = await disambiguateTerm(env, {
      term: '行',
      entries: DISAMBIG_ENTRIES,
      documentId: 1,
      chunkId: 2,
    })

    expect(result).toEqual({ ok: true, entryId: 10, explanation: '' })
  })

  it('returns a 404 result when the chunk is missing', async () => {
    const { env, run } = makeEnv({ chunkOrder: null })

    const result = await disambiguateTerm(env, {
      term: '行',
      entries: DISAMBIG_ENTRIES,
      documentId: 1,
      chunkId: 999,
    })

    expect(result).toEqual({ ok: false, status: 404, error: 'Chunk not found' })
    expect(run).not.toHaveBeenCalled()
  })
})

describe('markSelection', () => {
  it('marks the occurrence before/after point to, or a unique one', async () => {
    const { markSelection } = await import('./explain')
    expect(markSelection('他走了，又走了。', '走', '又', '了。')).toBe('他走了，又【走】了。')
    expect(markSelection('他走了。', '走')).toBe('他【走】了。')
    expect(markSelection('他走了，又走了。', '走')).toBe('他走了，又走了。')
    expect(markSelection('没有。', '走')).toBe('没有。')
  })
})

describe('explain through the shared LLM client', () => {
  it('asks EXPLAIN_MODEL for plain text and strips stray reasoning', async () => {
    const { EXPLAIN_MODEL } = await import('./explain')
    const { env } = makeEnv({ chunkOrder: 1, context: [{ content: '目标句。' }] })
    const calls: Array<{ model: string; json?: boolean }> = []
    const llm = {
      async chat(req: { model: string; json?: boolean }) {
        calls.push(req)
        return { model: req.model, content: '<think>hmm</think>\n Means "so". ', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 1 }
      },
    }
    const result = await explainTermInContext(env, { term: '如此', entries: EXPLAIN_ENTRIES, documentId: 1, chunkId: 2 }, { llm })
    expect(result).toEqual({ ok: true, explanation: 'Means "so".' })
    expect(calls).toMatchObject([{ model: EXPLAIN_MODEL, json: false }])
  })
})

describe('explain model fallback', () => {
  it('asks EXPLAIN_FALLBACK_MODEL when EXPLAIN_MODEL fails', async () => {
    const { EXPLAIN_MODEL, EXPLAIN_FALLBACK_MODEL } = await import('./explain')
    const { env } = makeEnv({ chunkOrder: 1, context: [{ content: '目标句。' }] })
    const models: string[] = []
    const llm = {
      async chat(req: { model: string }) {
        models.push(req.model)
        if (req.model === EXPLAIN_MODEL) throw new Error('3021: rate limited')
        return { model: req.model, content: 'ok', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, neurons: 0 }, latencyMs: 1 }
      },
    }
    const result = await explainTermInContext(env, { term: '如此', entries: EXPLAIN_ENTRIES, documentId: 1, chunkId: 2 }, { llm })
    expect(result).toEqual({ ok: true, explanation: 'ok' })
    expect(models).toEqual([EXPLAIN_MODEL, EXPLAIN_FALLBACK_MODEL])
  })
})
