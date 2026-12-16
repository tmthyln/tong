// "Define" for text selected in the reader: several tools in turn, each only
// when the one before failed or left the answer uncertain.
//
//   1. headword — the selection as one CEDICT headword (Basic search, exact tier).
//   2. context  — Advanced segmentation of the selection with a few characters on
//                 each side: does the selection cut through a longer word (冰 in
//                 电冰箱, 生活 in 学生活动)?
//   3. segment  — not a headword: Advanced segmentation of the selection itself
//                 (a phrase → its words; uncovered text → gaps).
//   4. ai       — only when the answer is still uncertain (no entry, gaps, only
//                 single characters, several readings, many senses, names only,
//                 cross-reference-only entries, a word boundary in context): an
//                 LLM reads the sentence and picks the word, the candidate entry
//                 and its senses that fit, or says the selection cuts across
//                 words; a word it names is checked against CEDICT, and only when
//                 nothing in CEDICT fits is its own gloss shown (marked as AI).
//
// Steps 1–3 are SQL and return in tens of milliseconds; the client asks again with
// `ai` for step 4 when the first answer says it is needed, so dictionary results
// are on screen while the model reads the context.

import { workersAiClient, type LlmClient } from '../extraction/llm'
import { ENTRY_COLUMNS, ENTRY_FROM, ENTRY_ORDER, headwordKey, withDefinitions, type DictEntry, type EntryRow } from './entries'
import { basicSearch } from './basic'
import { sequenceSearch, type SequenceSegment } from './sequence'
import { embeddingSenses } from './vectors'
import { MEANING_FALLBACK_MODEL, MEANING_MODEL } from './meaning'

/**
 * deepseek-v4.1-flash (MEANING_MODEL, the 1214 snapshot): 22/23 on eval/reader's Define
 * cases (word boundaries, readings, slang, classical), as did the retired 1017 snapshot,
 * against gemma-4-26b's 18/23. Its 20 requests a minute are shared with the wiki,
 * Meaning search and Explain, so gemma answers when it fails.
 */
export const DEFINE_MODEL = MEANING_MODEL
export const DEFINE_FALLBACK_MODEL = MEANING_FALLBACK_MODEL
/** Bump when the prompt changes: cached answers are keyed by it. */
export const DEFINE_PROMPT_VERSION = 'd3'

/** Longest selection defined (longer: select less, or use Explain). */
export const MAX_TERM_CHARS = 60
/** Characters of the surrounding text the client sends on each side (the AI's context). */
export const CONTEXT_CHARS = 80
/** Han characters on each side used for the word-boundary check. */
const BOUNDARY_CHARS = 6
/** An entry with this many real senses is worth narrowing down in context. */
const MANY_SENSES = 4
/** The AI fills gaps only for short selections; for a sentence that is translation (Explain). */
const AI_MAX_GAP_TERM = 12
const AI_CANDIDATES = 8
const AI_SENSES = 10
const AI_TIMEOUT_MS = 8000

export type DefineReason =
  /** Not a headword, and no segmentation (non-Chinese text). */
  | 'miss'
  /** Segmentation left text no entry covers. */
  | 'gaps'
  /** Not a headword and only single characters cover it (绝绝子 → 绝 绝 子: slang, a new word). */
  | 'pieces'
  /** Several entries with real senses (行 xíng / háng, 干 乾 / 幹). */
  | 'readings'
  /** One entry with many senses (打, 开). */
  | 'senses'
  /** Only cross-references, surnames, variants. */
  | 'weak'
  /** In context the selection is part of a longer word, or cuts across words. */
  | 'boundary'
  /** Only proper nouns (凡尔赛 Versailles — or the slang?). */
  | 'names'

export interface DefinePart {
  text: string
  /** [] for text no entry covers. */
  entries: DictEntry[]
}

export interface DefineStep {
  step: 'headword' | 'context' | 'segment' | 'ai'
  outcome: 'hit' | 'miss' | 'error'
  detail?: string
}

export interface DefineAi {
  /** The word the selection belongs to, as used here (the selection or a longer word containing it). */
  word: string
  /** The CEDICT entry that fits (one of the candidates, or `word`'s own entry); null when none does. */
  entryId: number | null
  /** 0-based indexes into that entry's definitions that apply here. */
  senses: number[]
  /** The model's short gloss of the word as used here (shown only when no entry fits). */
  gloss: string | null
  /** The selection is not a unit here: it cuts across words (生活 in 学生活动); `word` lists them. */
  split?: boolean
  model: string
}

export interface DefineParams {
  term?: string
  /** Text just before / after the selection in its chunk (up to CONTEXT_CHARS each). */
  before?: string
  after?: string
  /** Run the AI step when the dictionary steps leave the answer uncertain. */
  ai?: boolean
}

export interface DefineResponse {
  term: string
  /** The selection as one headword: its entries (readings, homographs), commonest first. */
  entries: DictEntry[]
  /** The selection is not one headword: its words in order (gaps have no entries). */
  parts: DefinePart[] | null
  /** In context, the words overlapping the selection when they don't line up with it. */
  context: DefinePart[] | null
  /** Why the answer is uncertain; empty = the dictionary answer stands. */
  reasons: DefineReason[]
  /** The AI step would help (and has context to work with). */
  needsAi: boolean
  ai?: DefineAi
  /** An entry the AI named that isn't among the entries above (its word's own entry). */
  aiEntry?: DictEntry
  aiError?: string
  steps: DefineStep[]
  error?: string
}

export interface DefineDeps {
  llm?: LlmClient
  timeoutMs?: number
  waitUntil?: (p: Promise<unknown>) => void
}

const HAN = /\p{Script=Han}/u
const HAN_ONLY = /^\p{Script=Han}+$/u
const EDGE_JUNK = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu

export function normalizeTerm(term: string | undefined): string {
  return (term ?? '').normalize('NFC').replace(EDGE_JUNK, '').replace(/\s+/g, ' ')
}

/** The run of Han characters touching the selection on one side (at most `max`). */
export function hanRun(text: string, side: 'before' | 'after', max = BOUNDARY_CHARS): string {
  const chars = [...text]
  const out: string[] = []
  if (side === 'before') {
    for (let i = chars.length - 1; i >= 0 && out.length < max && HAN.test(chars[i]!); i--) out.unshift(chars[i]!)
  } else {
    for (let i = 0; i < chars.length && out.length < max && HAN.test(chars[i]!); i++) out.push(chars[i]!)
  }
  return out.join('')
}

function realSenses(e: DictEntry): number {
  return embeddingSenses(e.definitions).length
}

async function exactEntries(env: Env, term: string): Promise<DictEntry[]> {
  if (HAN_ONLY.test(term)) {
    const res = await basicSearch(env, { q: term, headwordsOnly: true, semantic: false })
    return res.groups.flatMap((g) => g.results).filter((e) => e.match === undefined || e.match === 'exact')
  }
  // Latin, digits, mixed (T恤, AA制): the headword as written, never read as pinyin.
  const key = headwordKey(term)
  const { results } = await env.DB
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
              WHERE e.simplified_key = ?1 OR e.traditional_key = ?1 ${ENTRY_ORDER}`)
    .bind(key)
    .all<EntryRow>()
  return withDefinitions(env, results)
}

function wordParts(segments: SequenceSegment[]): DefinePart[] {
  return segments
    .filter((s) => s.kind !== 'separator')
    .map((s) => ({ text: s.text, entries: s.kind === 'word' ? s.entries : [] }))
}

/** The selection's words: Han runs segmented, other runs looked up as written. */
async function segmentTerm(env: Env, term: string): Promise<DefinePart[]> {
  const runs = term.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []
  const parts: DefinePart[] = []
  for (const run of runs) {
    if (HAN.test(run)) {
      const seq = (await sequenceSearch(env, run, 1)).segmentations[0]
      parts.push(...(seq ? wordParts(seq.segments) : [{ text: run, entries: [] }]))
    } else {
      const text = run.replace(EDGE_JUNK, '')
      if (!text) continue
      parts.push({ text, entries: await exactEntries(env, text) })
    }
  }
  return parts
}

/**
 * The words of the context segmentation that overlap the selection, when they don't
 * line up with it (null when they do, or there is no Chinese context).
 */
async function contextWords(env: Env, term: string, before: string, after: string): Promise<DefinePart[] | null> {
  if (!HAN_ONLY.test(term) || (!before && !after)) return null
  const window = before + term + after
  const seq = (await sequenceSearch(env, window, 1)).segmentations[0]
  if (!seq) return null
  const from = before.length
  const to = from + term.length
  const overlapping = seq.segments.filter((s) => s.kind !== 'separator' && s.to > from && s.from < to)
  const aligned = overlapping.every((s) => s.from >= from && s.to <= to)
  return aligned ? null : wordParts(overlapping)
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!Number.isFinite(ms)) return p
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))])
}

export async function defineTerm(env: Env, params: DefineParams, deps: DefineDeps = {}): Promise<DefineResponse> {
  const term = normalizeTerm(params.term)
  const res: DefineResponse = { term, entries: [], parts: null, context: null, reasons: [], needsAi: false, steps: [] }
  if (!term) return { ...res, error: 'Nothing selected' }
  if ([...term].length > MAX_TERM_CHARS) return { ...res, error: `Select at most ${MAX_TERM_CHARS} characters` }
  // Punctuation trimmed off the selection's edges belongs to its context (他说“冰箱”: 说 is not next to 冰).
  const raw = (params.term ?? '').normalize('NFC')
  const lead = raw.match(/^[\s\p{P}\p{S}]+/u)?.[0] ?? ''
  const trail = raw.slice(lead.length).match(/[\s\p{P}\p{S}]+$/u)?.[0] ?? ''
  const beforeText = ((params.before ?? '') + lead).slice(-CONTEXT_CHARS)
  const afterText = (trail + (params.after ?? '')).slice(0, CONTEXT_CHARS)
  const before = hanRun(beforeText, 'before')
  const after = hanRun(afterText, 'after')

  // 1 + 2: the headword and the context check are independent.
  const [entries, context] = await Promise.all([
    exactEntries(env, term),
    contextWords(env, term, before, after).catch(() => null),
  ])
  res.entries = entries
  res.steps.push({ step: 'headword', outcome: entries.length ? 'hit' : 'miss', detail: entries.length ? `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}` : undefined })
  if (before || after) {
    res.context = context
    res.steps.push({ step: 'context', outcome: context ? 'miss' : 'hit', detail: context ? `part of ${context.map((p) => p.text).join(' ')}` : 'word boundaries agree' })
    if (context) res.reasons.push('boundary')
  }

  // 3: not a headword — its words.
  if (!entries.length) {
    res.parts = await segmentTerm(env, term)
    const gaps = res.parts.filter((p) => !p.entries.length)
    const covered = res.parts.length > 0 && !gaps.length
    res.steps.push({ step: 'segment', outcome: covered ? 'hit' : 'miss', detail: `${res.parts.length} word${res.parts.length === 1 ? '' : 's'}${gaps.length ? `, ${gaps.length} not in CEDICT` : ''}` })
    if (!res.parts.length) res.reasons.push('miss')
    else if (gaps.length) res.reasons.push('gaps')
    else if (res.parts.length > 1 && res.parts.every((p) => [...p.text].length === 1)) res.reasons.push('pieces')
  } else {
    const real = entries.filter((e) => realSenses(e) > 0)
    if (entries.every((e) => isName(e))) res.reasons.push('names')
    else if (!real.length) res.reasons.push('weak')
    else if (real.length > 1) res.reasons.push('readings')
    else if (realSenses(real[0]!) >= MANY_SENSES) res.reasons.push('senses')
  }

  const hasContext = !!(beforeText.trim() || afterText.trim())
  // A gap or a run of single characters is worth asking about even without context.
  const gapOnly = res.reasons.every((r) => r === 'miss' || r === 'gaps' || r === 'pieces')
  res.needsAi = res.reasons.length > 0 && (gapOnly ? [...term].length <= AI_MAX_GAP_TERM : hasContext)
  if (!params.ai || !res.needsAi) return res

  // 4: the AI reads the sentence.
  const candidates = aiCandidates(res)
  try {
    const llm = deps.llm ?? workersAiClient(env.AI, { attempts: 1 })
    const answer = await withTimeout(
      cachedAnswer(
        new URLSearchParams({ t: term, b: beforeText, a: afterText, c: candidates.map((e) => e.id).join(','), m: DEFINE_MODEL }).toString(),
        () => askModel(llm, term, beforeText, afterText, candidates, res.context),
        deps.waitUntil,
      ),
      deps.timeoutMs ?? AI_TIMEOUT_MS,
    )
    const resolved = await resolveAnswer(env, answer, term, beforeText + term + afterText, candidates, res.context)
    res.ai = resolved.ai
    if (resolved.entry) res.aiEntry = resolved.entry
    res.steps.push({
      step: 'ai',
      outcome: resolved.ai.entryId != null || resolved.ai.split || resolved.ai.gloss ? 'hit' : 'miss',
      detail: resolved.ai.split
        ? `cuts across ${resolved.ai.word}`
        : resolved.ai.entryId != null ? `${resolved.ai.word}: CEDICT entry` : resolved.ai.gloss ? 'own gloss (no CEDICT entry fits)' : 'no answer',
    })
  } catch (err) {
    res.aiError = err instanceof Error ? err.message : String(err)
    res.steps.push({ step: 'ai', outcome: 'error', detail: res.aiError })
  }
  return res
}

/** Entries the AI chooses among: the selection's own, then the context words'. */
function aiCandidates(res: DefineResponse): DictEntry[] {
  const out: DictEntry[] = []
  const seen = new Set<number>()
  const add = (e: DictEntry) => {
    if (seen.has(e.id) || out.length >= AI_CANDIDATES) return
    seen.add(e.id)
    out.push(e)
  }
  res.entries.forEach(add)
  for (const p of res.context ?? []) p.entries.slice(0, 3).forEach(add)
  return out
}

function isName(e: DictEntry): boolean {
  return /^[A-Z]/.test(e.pinyin)
}

interface ModelAnswer {
  word: string
  candidate: number | null
  senses: number[]
  gloss: string | null
  split: boolean
  model: string
}

export function defineMessages(
  term: string, before: string, after: string, candidates: DictEntry[], context: DefinePart[] | null = null,
): Array<{ role: 'system' | 'user'; content: string }> {
  const list = candidates.length
    ? candidates.map((e, i) => {
        const senses = e.definitions.slice(0, AI_SENSES).map((d, j) => `(${j + 1}) ${d}`).join(' ')
        return `${i + 1}. ${e.simplified}${e.traditional !== e.simplified ? `/${e.traditional}` : ''} [${e.pinyin}]: ${senses}`
      }).join('\n')
    : '(none: CC-CEDICT has no entry for it)'
  const system = 'You are a Chinese–English lexicographer helping a learner read a text. Reply with JSON only.'
  const user = `Text (the learner's selection is marked with 【】):
${before}【${term}】${after}

Dictionary candidates (CC-CEDICT):
${list}
${context?.length ? `\nA word segmenter reads the text around the selection as: ${context.map((p) => p.text).join(' / ')}. It may be wrong; judge for yourself.\n` : ''}
As the selection is used in this text: which word does it belong to (the selection itself, or the longer word or set expression in the text that contains it), which candidate fits, and which of that candidate's senses apply? Slang, internet usage and new words may not be in the dictionary: then no candidate fits.
If the selection is not a unit of meaning in this text at all, because it cuts across two words (like 人民 in 个人民主 = 个人 + 民主), set "split" to true.
Reply with JSON: {"word": "<that word, copied from the text>", "split": <true or false>, "candidate": <candidate number, or null if none fits>, "senses": [<sense numbers of that candidate that apply here>], "gloss": "<short English gloss of the word as used here, at most 12 words>"}`
  return [{ role: 'system', content: system }, { role: 'user', content: user }]
}

export function parseAnswer(content: string | null, model: string): ModelAnswer {
  let json: Record<string, unknown> = {}
  try {
    const s = content ?? ''
    json = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)) as Record<string, unknown>
  } catch { /* empty answer */ }
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : null)
  return {
    word: typeof json.word === 'string' ? json.word.normalize('NFC').replace(EDGE_JUNK, '') : '',
    candidate: num(json.candidate),
    senses: Array.isArray(json.senses) ? json.senses.map(num).filter((n): n is number => n !== null) : [],
    gloss: typeof json.gloss === 'string' && json.gloss.trim() ? json.gloss.trim().slice(0, 160) : null,
    split: json.split === true || json.split === 'true',
    model,
  }
}

async function askModel(
  llm: LlmClient, term: string, before: string, after: string, candidates: DictEntry[], context: DefinePart[] | null,
): Promise<ModelAnswer> {
  const messages = defineMessages(term, before, after, candidates, context)
  const ask = async (model: string) => {
    const r = await llm.chat({ model, messages, temperature: 0, maxCompletionTokens: 300 })
    return parseAnswer(r.content, model)
  }
  try {
    return await ask(DEFINE_MODEL)
  } catch (err) {
    console.warn(`define: ${DEFINE_MODEL} failed (${err instanceof Error ? err.message : String(err)}); using ${DEFINE_FALLBACK_MODEL}`)
    return ask(DEFINE_FALLBACK_MODEL)
  }
}

/**
 * Check the model's answer against the dictionary: the candidate number and senses
 * must exist; a word it names must occur in the text and overlap the selection's
 * characters, and becomes an entry only if CEDICT has it.
 */
async function resolveAnswer(
  env: Env, answer: ModelAnswer, term: string, text: string, candidates: DictEntry[], context: DefinePart[] | null,
): Promise<{ ai: DefineAi; entry?: DictEntry }> {
  // Cutting across words: only when segmentation saw it too (the words come from there, not the model).
  if (answer.split && context && context.length > 1) {
    return { ai: { word: context.map((p) => p.text).join(' '), entryId: null, senses: [], gloss: answer.gloss, split: true, model: answer.model } }
  }
  const word = answer.word && text.includes(answer.word) && [...answer.word].some((c) => term.includes(c)) ? answer.word : term
  let entry = answer.candidate != null ? candidates[answer.candidate - 1] : undefined
  let extra: DictEntry | undefined
  if (!entry && word !== term) {
    const found = (await exactEntries(env, word)).filter((e) => realSenses(e) > 0)
    extra = found[0]
    entry = extra
  }
  const senses = entry && answer.candidate != null && entry === candidates[answer.candidate - 1]
    ? [...new Set(answer.senses.map((n) => n - 1).filter((i) => i >= 0 && i < Math.min(entry!.definitions.length, AI_SENSES)))]
    : []
  return {
    ai: { word, entryId: entry?.id ?? null, senses, gloss: answer.gloss, model: answer.model },
    entry: extra,
  }
}

/** The model's answer from the Cache API when the same selection in the same text was defined before. */
async function cachedAnswer(
  key: string, compute: () => Promise<ModelAnswer>, waitUntil?: (p: Promise<unknown>) => void,
): Promise<ModelAnswer> {
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined
  const req = new Request(`https://tong.internal/dictionary/define/${DEFINE_PROMPT_VERSION}?${key}`)
  if (cache) {
    const hit = await cache.match(req).catch(() => undefined)
    if (hit) return hit.json() as Promise<ModelAnswer>
  }
  const work = compute().then(async (answer) => {
    // Only the primary model's answers: a fallback answer would otherwise stand in for 30 days.
    if (cache && answer.word && answer.model === DEFINE_MODEL) {
      await cache.put(req, new Response(JSON.stringify(answer), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=2592000' },
      })).catch(() => undefined)
    }
    return answer
  })
  waitUntil?.(work.catch(() => undefined))
  return work
}
