/**
 * The clef mistranslation judge's prompt and readout (pure; the Worker makes the Workers AI call).
 *
 * Prompt = the research repo's `single_gloss_back` variant (xla.clef_prompts, selected in
 * docs/clef_refinement_distillation.md): the sentence pair with the group's words in [[ ]], the marked words repeated on
 * their own lines (the main gain: the judge answers for the span, not the sentence), one 5-way question and a literal
 * back-translation yes/no. Readout = `cal-transfer`: logistic regression on the answer logits, fitted on the benchmark's
 * tuning half (clef-calibrator.json, written by scripts/web/export_tong_classify.py). Held-out half: macro-F1 0.732,
 * mistranslation P .72 / R .78 (raw argmax: .59 / .70). ~540 input tokens per group, $0.24 / M tokens on full clef.
 */
import calibrator from './clef-calibrator.json'
import type { GroupType, Span } from './types'

export const CLEF_MODEL = '@cf/cloudflare/clef'
export const CLEF_PRICE_PER_M = 0.24 // USD per 1M input tokens (output is free)
export const CLEF_TOKENS_PER_GROUP = 620 // research mean 543 on the benchmark; ~625 on Tong's fiction (production, 2026-12-03)
/**
 * A judged `shifted` group becomes an issue (shown as one, followed up by the agent) only at this calibrated
 * p(mistranslation). Benchmark held-out half: argmax alone P .72 / R .78; p >= 0.6 P .95 / R .78 (true positives all
 * >= 0.68, false positives mostly 0.38-0.56). Below it the group is shown as a low-confidence "possible" mark.
 */
export const MISTRANSLATION_MIN_P = 0.6

const LANG_NAME: Record<string, string> = { en: 'English', zh: 'Chinese', de: 'German', fr: 'French', ro: 'Romanian' }

const ONLY = 'Judge only the words between [[ and ]]; the rest of each sentence is context and may contain other errors that must be ignored. '
const C_EQUIV = "a direct translation with the same meaning, e.g. 'house' -> 'Haus', 'three years' -> '三年'"
const C_PART = "related but not the same: the translation is more general, more specific, weaker, stronger, or drops or adds a nuance, e.g. 'sprinted' -> 'went', 'sibling' -> 'brother', 'excellent' -> 'good'"
const C_PARA = "the same meaning in a different wording or construction (idiom, changed word class or voice), e.g. 'kicked the bucket' -> 'died', 'on arrival' -> 'when he arrived'"
const C_MIS = "these words themselves mean something else: wrong sense, opposite, wrong number, date, name or tense, e.g. 'bank' (money) -> 'riverbank', 'rose' -> 'fell', '1989' -> '1998'"
const C_FUNC = "grammar only on both sides, no content of their own: articles, particles, auxiliaries, prepositions, conjunctions, punctuation, e.g. 'the' -> 'der', 'of' -> '的'"

export interface ClefQuestion {
  type: 'choice' | 'noul'
  instructions: string
  criteria?: Record<string, string>
}

export function clefQuestions(srcLang: string): Record<string, ClefQuestion> {
  return {
    rel: {
      type: 'choice',
      instructions: ONLY + 'How do the marked translation words relate to the marked source words?',
      criteria: { equivalent: C_EQUIV, partial: C_PART, paraphrase: C_PARA, mistranslated: C_MIS, function: C_FUNC },
    },
    back: {
      type: 'noul',
      instructions: `Translate the marked translation words literally back into ${LANG_NAME[srcLang] ?? srcLang}. Would the result mean the same as the marked source words?`,
    },
  }
}

/** Contiguous runs of ascending word indices. */
function runs(idx: readonly number[]): number[][] {
  const out: number[][] = []
  idx.forEach((k, n) => (n && k === idx[n - 1]! + 1 ? out.at(-1)!.push(k) : out.push([k])))
  return out
}

/** `text[from, to)` with each run of `idx` wrapped in [[ ]] (word offsets are absolute). */
function marked(text: string, words: readonly Span[], idx: readonly number[], from: number, to: number): string {
  let out = '', pos = from
  for (const r of runs(idx)) {
    const s = words[r[0]!]![0], e = words[r.at(-1)!]![1]
    out += text.slice(pos, s) + '[[' + text.slice(s, e) + ']]'
    pos = e
  }
  return out + text.slice(pos, to)
}

const phrase = (text: string, words: readonly Span[], idx: readonly number[]) =>
  runs(idx).map((r) => text.slice(words[r[0]!]![0], words[r.at(-1)!]![1])).join(' … ')

const SENTENCE_FINAL = new Set(['。', '！', '？', '!', '?', '.', '；', ';'])

/** Char range of the sentence(s) of `words` that contain the indices `idx` (whole text when idx is empty). */
export function sentenceRange(text: string, words: readonly Span[], idx: readonly number[]): [number, number] {
  if (!idx.length || !words.length) return [0, text.length]
  const tok = (k: number) => text.slice(words[k]![0], words[k]![1])
  let a = idx[0]!, b = idx.at(-1)!
  while (a > 0 && !SENTENCE_FINAL.has(tok(a - 1))) a--
  while (b < words.length - 1 && !SENTENCE_FINAL.has(tok(b))) b++
  // include leading text (quotes, spaces) back to the previous word's end, and trailing closing quotes
  const start = a > 0 ? words[a - 1]![1] : 0
  const end = b < words.length - 1 ? words[b]![1] : text.length
  return [start, end]
}

/** The clef `state` for an aligned group: the sentence pair with the group marked, plus the marked words on their own lines. */
export function clefState(
  srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[],
  g: { src: readonly number[]; tgt: readonly number[] }, srcLang: string, tgtLang: string, context: 'sentence' | 'all' = 'sentence',
): string {
  const [s0, s1] = context === 'all' ? [0, srcText.length] : sentenceRange(srcText, srcWords, g.src)
  const [t0, t1] = context === 'all' ? [0, tgtText.length] : sentenceRange(tgtText, tgtWords, g.tgt)
  const src = marked(srcText, srcWords, g.src, s0, s1).trim()
  const tgt = marked(tgtText, tgtWords, g.tgt, t0, t1).trim()
  return `Source (${LANG_NAME[srcLang]}): ${src}\nTranslation (${LANG_NAME[tgtLang]}): ${tgt}` +
    `\nMarked source words: "${phrase(srcText, srcWords, g.src)}"\nMarked translation words: "${phrase(tgtText, tgtWords, g.tgt)}"`
}

/** clef answers as numbers: choice -> probability per option, noul -> probability of yes. */
export type ClefAnswers = Record<string, Record<string, number> | number>

/** Accepts the Workers AI response's `answers` ({rel: {type, probabilities, ...}, back: {type, noul}}) or plain numbers. */
export function simplifyAnswers(raw: Record<string, unknown>): ClefAnswers {
  const out: ClefAnswers = {}
  for (const [q, a] of Object.entries(raw)) {
    if (typeof a === 'number') out[q] = a
    else if (a && typeof a === 'object') {
      const o = a as { type?: string; probabilities?: Record<string, number>; noul?: number }
      if (o.probabilities) out[q] = o.probabilities
      else if (typeof o.noul === 'number') out[q] = o.noul
      else out[q] = a as Record<string, number>
    }
  }
  return out
}

const logit = (p: number, eps: number) => {
  const q = Math.min(Math.max(p, eps), 1 - eps)
  return Math.log(q / (1 - q))
}

/** Calibrated type probabilities for an aligned group from clef's answers. */
export function readout(ans: ClefAnswers, hasSrc = true, hasTgt = true): { type: GroupType; p: number; pShift: number; probs: Record<string, number> } {
  const flat: Record<string, number> = {}
  for (const [q, a] of Object.entries(ans)) {
    if (typeof a === 'number') flat[q] = a
    else for (const [o, p] of Object.entries(a)) flat[`${q}.${o}`] = p
  }
  const x = calibrator.features.map((f) =>
    f === 'has_src' ? Number(hasSrc) : f === 'has_tgt' ? Number(hasTgt) : f in flat ? logit(flat[f]!, calibrator.logit_eps) : 0)
  const z = x.map((v, k) => (v - calibrator.mean[k]!) / calibrator.scale[k]!)
  const scores = calibrator.coef.map((w, c) => w.reduce((s, wk, k) => s + wk * z[k]!, calibrator.intercept[c]!))
  const mx = Math.max(...scores)
  const ex = scores.map((s) => Math.exp(s - mx))
  const sum = ex.reduce((a, b) => a + b, 0)
  const probs = Object.fromEntries(calibrator.classes.map((c, k) => [c, ex[k]! / sum]))
  const best = calibrator.classes[scores.indexOf(mx)] as GroupType
  return { type: best, p: probs[best]!, pShift: probs.shifted ?? 0, probs }
}
