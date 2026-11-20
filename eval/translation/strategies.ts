/**
 * Translation strategies under evaluation. Each turns one example into an
 * English hypothesis plus cost accounting.
 *
 * - basic        the source alone, neutral prompt — model capability.
 * - contextual   basic + the example's context (same-document sentences for
 *                wmt23, the retrieved English document for ragtrans).
 * - app-initial  production's initial-draft prompt and layout
 *                (server/lib/translation.ts: literary-translator system prompt,
 *                preceding/following context; no similar passages).
 * - mt           the app's MT baseline, m2m100 (draft -1). Fixed model.
 */
import { EMPTY_USAGE, type ChatUsage, type LlmClient } from '../../server/lib/extraction/llm'
import { buildInitialDraftMessages } from '../../server/lib/translation'
import type { Example } from './datasets'

export interface Hypothesis {
  /** Cleaned translation used for scoring. */
  text: string
  /** The model's verbatim output. */
  raw: string
  usage: ChatUsage
  calls: number
  errors: number
  wallMs: number
  truncated: number
  error?: string
}

export interface StrategyCtx {
  client: LlmClient
  rawRun: (model: string, args: Record<string, unknown>) => Promise<unknown>
  model: string
}

export interface Strategy {
  name: string
  description: string
  /** Uses the example's context (only meaningful on datasets that have one). */
  contextual: boolean
  fixedModel?: string
  run(ex: Example, ctx: StrategyCtx): Promise<Hypothesis>
}

export const MT_MODEL = '@cf/meta/m2m100-1.2b'
const MAX_TOKENS = 1024

const BASIC_SYSTEM = 'You are a professional translator. Translate the user\'s Chinese text into English. Output only the translation — no notes, no preamble, no alternatives.'

/**
 * Strip wrappers models add around a translation: thinking blocks, code
 * fences, a leading "Translation:" label, and quotes around the whole output.
 */
export function cleanTranslation(raw: string): string {
  let t = raw.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  t = t.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim()
  t = t.replace(/^(?:english\s+)?translation\s*:\s*/i, '').replace(/^english\s*:\s*/i, '').trim()
  if (t.length > 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('“') && t.endsWith('”')))) t = t.slice(1, -1).trim()
  return t
}

async function chat(ctx: StrategyCtx, messages: Array<{ role: 'system' | 'user'; content: string }>): Promise<Hypothesis> {
  const t0 = Date.now()
  try {
    const r = await ctx.client.chat({ model: ctx.model, messages, maxCompletionTokens: MAX_TOKENS, temperature: 0, json: false })
    const raw = r.content ?? ''
    return { text: cleanTranslation(raw), raw, usage: r.usage, calls: 1, errors: raw ? 0 : 1, wallMs: Date.now() - t0, truncated: r.finishReason === 'length' ? 1 : 0, error: raw ? undefined : 'empty response' }
  } catch (err) {
    return { text: '', raw: '', usage: EMPTY_USAGE, calls: 1, errors: 1, wallMs: Date.now() - t0, truncated: 0, error: String(err).slice(0, 300) }
  }
}

function contextBlocks(ex: Example): string[] {
  const c = ex.context ?? {}
  const parts: string[] = []
  if (c.doc) parts.push(`Reference material that may or may not be relevant (do not translate it):\n<doc>\n${c.doc}\n</doc>`)
  if (c.preceding?.length) parts.push(`Preceding sentences of the same document (for context only; do not translate them):\n${c.preceding.join('\n')}`)
  if (c.following?.length) parts.push(`Following sentences of the same document (for context only; do not translate them):\n${c.following.join('\n')}`)
  return parts
}

export const STRATEGIES: Strategy[] = [
  {
    name: 'basic',
    description: 'Source alone, neutral translator prompt.',
    contextual: false,
    run: (ex, ctx) => chat(ctx, [{ role: 'system', content: BASIC_SYSTEM }, { role: 'user', content: ex.src }]),
  },
  {
    name: 'contextual',
    description: 'Neutral prompt plus the example\'s context (same-document sentences, or a retrieved document).',
    contextual: true,
    run: (ex, ctx) => chat(ctx, [{ role: 'system', content: BASIC_SYSTEM }, { role: 'user', content: [...contextBlocks(ex), `Translate into English:\n${ex.src}`].join('\n\n') }]),
  },
  {
    name: 'app-initial',
    description: 'Production initial-draft prompt and context layout (preceding/following; no similar passages).',
    contextual: true,
    run: (ex, ctx) => {
      const c = ex.context ?? {}
      const messages = buildInitialDraftMessages(ex.src, (c.preceding ?? []).map((content) => ({ content })), (c.following ?? []).map((content) => ({ content })), [])
      return chat(ctx, messages)
    },
  },
  {
    name: 'mt',
    description: 'm2m100-1.2b, the app\'s MT baseline (draft -1).',
    contextual: false,
    fixedModel: MT_MODEL,
    run: async (ex, ctx) => {
      const t0 = Date.now()
      try {
        const r = (await ctx.rawRun(MT_MODEL, { text: ex.src, source_lang: 'chinese', target_lang: 'english' })) as { translated_text?: string }
        const raw = r?.translated_text ?? ''
        // m2m100 reports no usage; its cost is not metered here.
        return { text: raw.trim(), raw, usage: EMPTY_USAGE, calls: 1, errors: raw ? 0 : 1, wallMs: Date.now() - t0, truncated: 0, error: raw ? undefined : 'empty response' }
      } catch (err) {
        return { text: '', raw: '', usage: EMPTY_USAGE, calls: 1, errors: 1, wallMs: Date.now() - t0, truncated: 0, error: String(err).slice(0, 300) }
      }
    },
  },
]

export function getStrategy(name: string): Strategy {
  const s = STRATEGIES.find((x) => x.name === name)
  if (!s) throw new Error(`unknown strategy ${name} (${STRATEGIES.map((x) => x.name).join(', ')})`)
  return s
}
