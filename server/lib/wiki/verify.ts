/**
 * Citation verification: one judge call per article labels every cited
 * sentence supported / partial / unsupported against its cited passages, and
 * says which of the cited passages are relevant (citation precision). The same
 * prompt is the benchmark's groundedness metric (eval/wiki), so product and eval
 * agree on what "supported" means.
 */
import { extractJsonObject } from '../llm-utils'
import { addUsage, EMPTY_USAGE, type ChatUsage, type LlmClient } from '../extraction/llm'
import type { ContextPassage, EditorNote } from './context'
import { plainText, type ParsedSection } from './parse'
import type { Verdict } from '../../../shared/wiki/types'
export type { Verdict }

export const VERIFY_MODEL = '@cf/qwen/qwen3.8-27b'

export interface SentenceVerdict {
  section: number
  sentence: number
  verdict: Verdict
  /** Cited ids the judge found relevant to the sentence. */
  relevant: string[]
}

export interface VerificationResult {
  verdicts: SentenceVerdict[]
  usage: ChatUsage
  model: string
  errors: string[]
}

const SYSTEM = `You check citations in a wiki article. For each numbered claim you get the claim and the source passages it cites (Chinese text; the claim may be in English).

Label each claim:
- "supported": everything the claim asserts is stated in, or directly implied by, its cited passages (translation and paraphrase are fine).
- "partial": some of what it asserts is supported, but not all of it.
- "unsupported": the cited passages do not support it, or contradict it.

Also list "relevant": the cited ids that support at least part of the claim.

Answer with JSON only: {"verdicts":[{"id":1,"verdict":"supported","relevant":["E3"]}, …]} with one entry per claim.`

/** Max claims per judge call (keeps the JSON answer well under the token cap). */
const BATCH = 25

export async function verifyArticle(
  client: LlmClient,
  sections: ParsedSection[],
  passages: ContextPassage[],
  notes: EditorNote[],
  opts: { model?: string } = {},
): Promise<VerificationResult> {
  const model = opts.model ?? VERIFY_MODEL
  const text = new Map<string, string>([...passages.map((p) => [p.id, `《${p.documentTitle}》 ${p.text.trim()}`] as const), ...notes.map((n) => [n.id, `Editor note: ${n.text}`] as const)])
  const verdicts: SentenceVerdict[] = []
  const claims: Array<{ section: number; sentence: number; text: string; citations: string[] }> = []
  sections.forEach((s, si) =>
    s.sentences.forEach((sent, ti) => {
      const plain = plainText(sent.md)
      if (sent.citations.length === 0) {
        // Headings-as-bold and very short fragments aren't claims.
        if (plain.length >= 12 && !/^\*\*.*\*\*$/.test(sent.md)) verdicts.push({ section: si, sentence: ti, verdict: 'uncited', relevant: [] })
        return
      }
      claims.push({ section: si, sentence: ti, text: plain, citations: sent.citations.filter((c) => text.has(c)) })
    }),
  )

  let usage = EMPTY_USAGE
  const errors: string[] = []
  for (let b = 0; b < claims.length; b += BATCH) {
    const batch = claims.slice(b, b + BATCH)
    const cited = [...new Set(batch.flatMap((c) => c.citations))]
    const prompt = `PASSAGES:\n${cited.map((id) => `[${id}] ${text.get(id)}`).join('\n')}\n\nCLAIMS:\n${batch
      .map((c, i) => `${i + 1}. ${c.text} — cites ${c.citations.map((x) => `[${x}]`).join('')}`)
      .join('\n')}`
    let parsed: Map<number, { verdict: Verdict; relevant: string[] }> = new Map()
    try {
      const ask = (maxCompletionTokens: number) =>
        client.chat({
          model,
          messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: prompt },
          ],
          json: true,
          maxCompletionTokens,
        })
      let res = await ask(40 * batch.length + 200)
      usage = addUsage(usage, res.usage)
      parsed = parseVerdicts(res.content, batch.length)
      // Long "relevant" lists can overrun the cap mid-JSON: retry once with room to spare.
      if (parsed.size < batch.length && res.finishReason === 'length') {
        res = await ask(120 * batch.length + 600)
        usage = addUsage(usage, res.usage)
        const again = parseVerdicts(res.content, batch.length)
        if (again.size > parsed.size) parsed = again
      }
      if (parsed.size < batch.length) errors.push(`judge answered ${parsed.size}/${batch.length} claims`)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
    batch.forEach((c, i) => {
      const v = parsed.get(i + 1)
      // A claim the judge skipped gets no verdict; the UI leaves it unmarked.
      if (v) verdicts.push({ section: c.section, sentence: c.sentence, verdict: v.verdict, relevant: v.relevant.filter((r) => c.citations.includes(r)) })
    })
  }
  verdicts.sort((a, b) => a.section - b.section || a.sentence - b.sentence)
  return { verdicts, usage, model, errors }
}

export function parseVerdicts(content: string | null, n: number): Map<number, { verdict: Verdict; relevant: string[] }> {
  const out = new Map<number, { verdict: Verdict; relevant: string[] }>()
  if (!content) return out
  let raw: unknown
  try {
    raw = JSON.parse(extractJsonObject(content))
  } catch {
    // Truncated answer: salvage every complete verdict object.
    raw = { verdicts: [...content.matchAll(/\{[^{}]*"verdict"[^{}]*\}/g)].flatMap((m) => {
      try {
        return [JSON.parse(m[0])]
      } catch {
        return []
      }
    }) }
  }
  const list = (raw as { verdicts?: unknown })?.verdicts
  if (!Array.isArray(list)) return out
  list.forEach((x, i) => {
    const o = x as { id?: unknown; verdict?: unknown; relevant?: unknown }
    const id = typeof o.id === 'number' ? o.id : Number(o.id) || i + 1
    const v = String(o.verdict ?? '').toLowerCase()
    const verdict: Verdict | null = v.startsWith('support') ? 'supported' : v.startsWith('partial') ? 'partial' : v.startsWith('unsupport') || v.startsWith('not') ? 'unsupported' : null
    if (!verdict || id < 1 || id > n) return
    const relevant = Array.isArray(o.relevant) ? o.relevant.map((r) => String(r).replace(/[[\]]/g, '')) : []
    out.set(id, { verdict, relevant })
  })
  return out
}

/** Aggregate metrics over verdicts (shared with eval/wiki). */
export function citationMetrics(sections: ParsedSection[], verdicts: SentenceVerdict[]) {
  const judged = verdicts.filter((v) => v.verdict !== 'uncited')
  const cited = sections.reduce((n, s) => n + s.sentences.filter((t) => t.citations.length > 0).length, 0)
  const uncited = verdicts.filter((v) => v.verdict === 'uncited').length
  // NaN when nothing was judged (judge failure), so callers can't mistake it for 0% support.
  const support = judged.length ? judged.reduce((s, v) => s + (v.verdict === 'supported' ? 1 : v.verdict === 'partial' ? 0.5 : 0), 0) / judged.length : NaN
  const markers = sections.flatMap((s) => s.sentences)
  const bySentence = new Map(judged.map((v) => [`${v.section}:${v.sentence}`, v]))
  let totalCitations = 0
  let relevant = 0
  sections.forEach((s, si) =>
    s.sentences.forEach((t, ti) => {
      const v = bySentence.get(`${si}:${ti}`)
      if (!v) return
      totalCitations += t.citations.length
      relevant += v.relevant.length
    }),
  )
  return {
    sentences: markers.length,
    cited,
    judged: judged.length,
    uncitedRate: cited + uncited ? uncited / (cited + uncited) : 0,
    support,
    supportedShare: judged.length ? judged.filter((v) => v.verdict === 'supported').length / judged.length : 0,
    unsupportedShare: judged.length ? judged.filter((v) => v.verdict === 'unsupported').length / judged.length : 0,
    citationPrecision: totalCitations ? relevant / totalCitations : 0,
  }
}
