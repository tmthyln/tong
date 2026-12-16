/**
 * Prompting for page generation: full article, revision with feedback, and
 * rewriting only stale sections. The model writes constrained Markdown (see
 * parse.ts); sourcing rules always outrank editorial steering.
 */
import { addUsage, type ChatMessage, type ChatResult, type LlmClient } from '../extraction/llm'
import type { ContextEntity, WikiContext } from './context'
import type { WikiLanguage } from '../../../shared/wiki/types'
export type { WikiLanguage }

/**
 * Default generator, from eval/wiki (README): deepseek-v4.1-flash had the best
 * citation support (0.99 vs gemma-4-26b 0.95) and wrote ~2.5× longer pages at
 * ~3.5× the cost ($0.0034/page). gemma-4-26b is the cheap option (wiki settings).
 * The 1214 snapshot replaced 1017 (retired 2026-12-28): same support (0.98), fewer
 * uncited sentences (0.02 vs 0.04), more links (16 vs 14), shorter pages (626 vs 839 words).
 */
export const WIKI_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214'
export const WIKI_MAX_TOKENS = 3000

export interface Steering {
  /** Wiki-wide instructions (wiki_config.steering). */
  wiki?: string | null
  /** Page-level instructions (wiki_page.steering). */
  page?: string | null
  /** One-off instructions for this generation only. */
  once?: string | null
}

export interface GenerationRequest {
  context: WikiContext
  steering?: Steering
  language?: WikiLanguage
  /** Previous revision's Markdown (feedback / stale-sections modes). */
  previous?: string | null
  /** Headings of the sections to rewrite ('(lead)' for the lead); stale-sections mode. */
  rewriteSections?: string[]
  /** Map-reduce: cited per-document notes shown instead of the passages (see mapreduce.ts). */
  digest?: string
  /** Update mode: graph change lines from a review ("+ a —EDGE→ b …"). */
  changes?: string[]
  /** Section ordinals the reviewer expects to change (update mode hint). */
  focusSections?: string[]
}

const LANGUAGE_RULE: Record<WikiLanguage, string> = {
  en: 'Write in English. Link labels stay in Chinese exactly as listed; for display text use the preferred translation when one is given, otherwise pinyin with tone marks omitted (e.g. [[唐三|Tang San]]). You may add the Chinese name in parentheses at the first mention in the lead.',
  zh: 'Write in Simplified Chinese (简体中文), in a clear encyclopedic register. Link labels stay exactly as listed; display text is optional ([[唐三]]).',
}

export function systemPrompt(language: WikiLanguage = 'en'): string {
  return `You write encyclopedic wiki articles about entities that appear in a collection of Chinese texts (novels, histories, essays), like a well-sourced fan wiki.

SOURCING RULES (these override everything else):
1. Use ONLY the numbered source passages [E#] and editor notes [U#] provided. Never add outside knowledge, guesses or plausible filler.
2. Every sentence that states a fact ends with its citations, e.g. "… joined the sect.[E3][E7]". Cite only passages that directly support that sentence. Prefer passages over editor notes; cite an editor note [U#] only for a point no passage supports.
3. FACTS come from automatic extraction and may be wrong: state a fact only if a passage supports it, and cite that passage, not the fact.
4. If passages conflict or are ambiguous, say so briefly rather than choosing silently.

FORMAT:
- Plain Markdown. No title line, no infobox, no references section, no tables, no images.
- Start with a lead paragraph (no heading) that says who or what the subject is.
- Then 2–6 sections with "## " headings that fit the subject and the evidence (for a person e.g. Background, Abilities, Relationships, Story; for a place e.g. Geography, History, Notable people). Omit any section without evidence. Bullet lists are fine for enumerations.
- Entities marked OWN PAGE have their own article: say at most two sentences about them, in relation to the subject, and link them; don't retell their story.
- Link entities with [[label]] or [[label|display text]], using labels from ENTITIES exactly. Link an entity at its first mention in each section; never link the subject to itself; never invent link labels.
- Length follows the evidence: a minor subject gets one short paragraph; a major one up to ~800 words.
- ${LANGUAGE_RULE[language]}
- After the article you may add a final line starting with "NOTES:" for the editor (e.g. feedback you could not apply and why). Notes are not shown in the article.`
}

function entityLine(e: ContextEntity): string {
  const extra = [e.preferredTranslation ? `preferred translation: ${e.preferredTranslation}` : null, e.aliases.length > 1 ? `aliases: ${e.aliases.filter((a) => a !== e.label).join(', ')}` : null]
    .filter(Boolean)
    .join('; ')
  return `- ${e.label} | ${e.type}${extra ? ` | ${extra}` : ''}${e.hasPage ? ' | OWN PAGE' : ''}`
}

/** The source blocks every wiki prompt shares: subject, entities (link labels), graph facts, passages (or a digest). */
export function sourceBlocks(context: WikiContext, opts: { digest?: string } = {}): string[] {
  const byId = new Map(context.entities.map((e) => [e.id, e]))
  const subject = byId.get(context.subjectId)!
  const parts: string[] = []
  parts.push(`SUBJECT: ${subject.label} (${subject.type})${subject.preferredTranslation ? `, preferred translation "${subject.preferredTranslation}"` : ''}${subject.aliases.length > 1 ? `; also called ${subject.aliases.filter((a) => a !== subject.label).join(', ')}` : ''}`)
  parts.push(`ENTITIES (link labels):\n${context.entities.map(entityLine).join('\n')}`)
  if (context.facts.length) {
    const lbl = (id: number) => byId.get(id)?.label ?? String(id)
    parts.push(
      `FACTS (automatic extraction, unverified; passages listed where they appear):\n${context.facts
        .map((f) => `- ${lbl(f.from)} —${f.edgeType}→ ${lbl(f.to)}${f.passageIds.length ? ` (${f.passageIds.join(', ')})` : ' (no passage included)'}`)
        .join('\n')}`,
    )
  }
  if (opts.digest) {
    parts.push(
      `RESEARCH NOTES (taken from the source passages; the [E#] ids after each note are the passages that support it: cite those ids, and only for what the note says):\n${opts.digest}`,
    )
  } else {
    parts.push(`SOURCE PASSAGES:\n${context.passages.map((p) => `[${p.id}] 《${p.documentTitle}》\n${p.text.trim()}`).join('\n\n')}`)
  }
  return parts
}

export function userPrompt(req: GenerationRequest): string {
  const { context } = req
  const subject = context.entities.find((e) => e.id === context.subjectId)!
  const parts = sourceBlocks(context, { digest: req.digest })
  if (context.notes.length) {
    parts.push(
      `EDITOR NOTES (reader feedback on the previous revision):\n${context.notes
        .map((n) => `[${n.id}] (${n.kind})${n.quote ? ` on "${n.quote}"` : ''}: ${n.text}`)
        .join('\n')}`,
    )
  }
  const steering = [req.steering?.wiki, req.steering?.page, req.steering?.once].map((s) => s?.trim()).filter(Boolean)
  if (steering.length) {
    parts.push(`EDITORIAL INSTRUCTIONS (style and focus only; they never override the sourcing rules):\n${steering.map((s) => `- ${s}`).join('\n')}`)
  }
  if (req.previous) parts.push(`PREVIOUS REVISION:\n${req.previous}`)
  if (req.changes?.length) parts.push(`GRAPH CHANGES SINCE THE PREVIOUS REVISION ("+" new, "~" changed, "−" removed):\n${req.changes.join('\n')}`)

  if (req.changes?.length && req.previous) {
    parts.push(
      `TASK: Update the previous revision of the article about ${subject.label} for the graph changes. Integrate new information where it belongs (add a section if nothing fits)${req.focusSections?.length ? `, mainly in ${req.focusSections.map((h) => `"${h}"`).join(', ')}` : ''}; correct statements the changes contradict; drop or soften statements that rely only on removed facts. Copy everything else verbatim with its citations. Every new statement needs a passage citation.`,
    )
  } else if (req.rewriteSections?.length) {
    parts.push(
      `TASK: Some facts behind the previous revision changed. Rewrite ONLY these sections from the current passages: ${req.rewriteSections.map((h) => `"${h}"`).join(', ')}. Return the complete article: every other section copied verbatim from the previous revision, with the same headings.`,
    )
  } else if (req.previous && context.notes.length) {
    parts.push(
      `TASK: Revise the previous revision of the article about ${subject.label} to address every editor note. Keep what is still correct and supported. If a note contradicts the passages, keep the supported statement and explain in NOTES. Citations must refer to the passages above (their numbers may differ from the previous revision).`,
    )
  } else if (req.previous) {
    parts.push(`TASK: Write a fresh revision of the article about ${subject.label}, improving on the previous revision. Citations must refer to the passages above.`)
  } else {
    parts.push(`TASK: Write the wiki article about ${subject.label}.`)
  }
  return parts.join('\n\n')
}

export function buildMessages(req: GenerationRequest): ChatMessage[] {
  return [
    { role: 'system', content: systemPrompt(req.language ?? 'en') },
    { role: 'user', content: userPrompt(req) },
  ]
}

export async function generateArticle(
  client: LlmClient,
  req: GenerationRequest,
  opts: { model?: string; maxTokens?: number } = {},
): Promise<ChatResult> {
  const ask = (temperature: number) =>
    client.chat({
      model: opts.model ?? WIKI_MODEL,
      messages: buildMessages(req),
      json: false,
      temperature,
      maxCompletionTokens: opts.maxTokens ?? WIKI_MAX_TOKENS,
    })
  let res = await ask(0.2)
  // Small models occasionally loop ("[[X|Y]] [[X|Y]] …") until the token cap: one warmer retry.
  if (res.finishReason === 'length' && isDegenerate(res.content ?? '')) {
    const retry = await ask(0.6)
    if (!isDegenerate(retry.content ?? '')) res = { ...retry, usage: addUsage(res.usage, retry.usage), latencyMs: res.latencyMs + retry.latencyMs }
    else throw new Error('wiki generation degenerated into repetition twice')
  }
  if (!res.content?.trim()) throw new Error(`wiki generation returned no content (finish: ${res.finishReason ?? 'unknown'})`)
  return res
}

/** A run of ≥ 12 chars repeated ≥ 6 times back to back near the end: the model is looping. */
export function isDegenerate(text: string): boolean {
  const tail = text.slice(-3000)
  return /(.{12,200}?)(?:\s*\1){5,}/s.test(tail)
}
