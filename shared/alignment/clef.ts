/**
 * The mistranslation judge's prompt and readout (pure; the Worker makes the call, server/lib/alignment-judge.ts).
 *
 * Prompt = the research repo's `single_gloss_back` variant (xla.clef_prompts, selected for clef in
 * docs/clef_refinement_distillation.md): the sentence pair with the group's words in [[ ]], the marked words repeated on
 * their own lines (the main gain: the judge answers for the span, not the sentence), one 5-way question and a literal
 * back-translation yes/no. Both judges below are SystemOne decision models and take this exact request. Readout =
 * `cal-transfer`: logistic regression on the answer logits, fitted per judge on the benchmark's tuning half.
 *
 * Judges, on the benchmark's aligned content groups (what Tong judges; 2026-12-17, cross-lingual-alignment caches):
 * - `glide` (default): Fastino GLiDE 27B over Fastino's API, $0.04 / M input tokens. Mistranslation issues (type shifted,
 *   p >= 0.6) grouped 5-fold CV P .97 / R .82, held-out half P 1.00 / R .71; content-type macro-F1 0.73.
 *   glide-calibrator.json from scripts/web/export_tong_judge.py.
 * - `clef`: @cf/cloudflare/clef 27B on Workers AI, $0.24 / M. Same issue rule: CV P .97 / R .74, held-out .85 / .81;
 *   macro-F1 0.64. clef-calibrator.json from scripts/web/export_tong_classify.py. Used when FASTINO_API_KEY is not set.
 * The issue-recall difference is within noise (39 benchmark mistranslations); GLiDE is ~6x cheaper and better on the
 * partial / paraphrase marks.
 */
import clefCalibrator from './clef-calibrator.json'
import glideCalibrator from './glide-calibrator.json'
import type { GroupType, Span } from './types'

export interface Calibrator {
  features: string[]
  logit_eps: number
  mean: number[]
  scale: number[]
  classes: string[]
  coef: number[][]
  intercept: number[]
}

export type JudgeName = 'glide' | 'clef'

export interface JudgeSpec {
  name: JudgeName
  /** Model id as the provider names it (stored as the run's / classification's model). */
  model: string
  label: string
  pricePerM: number // USD per 1M input tokens (output is free for both)
  tokensPerGroup: number // of the full question; for (upper) estimates and the spend margin; actual spend is metered from reported usage
  calibrator: Calibrator
  /** Linked pairs get a grouped first look before the full question (first-look.ts); measured on this judge. */
  firstLook: boolean
}

export const JUDGES: Record<JudgeName, JudgeSpec> = {
  // benchmark mean 550 tokens per content group (clef 608); scaled like clef's benchmark -> Tong fiction ratio
  glide: { name: 'glide', model: 'fastino/GLiDE', label: 'GLiDE 27B (Fastino)', pricePerM: 0.04, tokensPerGroup: 580, calibrator: glideCalibrator, firstLook: true },
  // research mean 543 on the benchmark; ~625 on Tong's fiction (production, 2026-12-03)
  clef: { name: 'clef', model: '@cf/cloudflare/clef', label: 'Clef 27B (Workers AI)', pricePerM: 0.24, tokensPerGroup: 620, calibrator: clefCalibrator, firstLook: false },
}

/** The judge a run uses when its provider key is configured (the server falls back to clef without FASTINO_API_KEY). */
export const DEFAULT_JUDGE: JudgeName = 'glide'


export const CLEF_MODEL = JUDGES.clef.model

/**
 * A judged `shifted` group becomes an issue (shown as one, followed up by the agent) only at this calibrated
 * p(mistranslation). Clef, benchmark held-out half: argmax alone P .72 / R .78; p >= 0.6 P .95 / R .78 (true positives
 * all >= 0.68, false positives mostly 0.38-0.56). Grouped CV over all pairs: 0.6 is on the plateau for both judges
 * (0.5-0.6 give the same flags; 0.7+ loses recall). Below it nothing is shown.
 */
export const MISTRANSLATION_MIN_P = 0.6

export const LANG_NAME: Record<string, string> = { en: 'English', zh: 'Chinese', de: 'German', fr: 'French', ro: 'Romanian' }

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

/**
 * Tong's own questions, for claims the research prompt above does not cover (production only: the research prompt, its
 * calibrators and the parity tests are untouched). Raw probabilities, thresholds from eval/alignment-gate.
 */

/** Is an unlinked span really missing from the other side, or did the aligner miss its counterpart? */
export const GAP_QUESTION: Record<string, ClefQuestion> = {
  info: { type: 'noul', instructions: 'Do the marked words carry information that is expressed nowhere in the other text?' },
}

/** Asked of pairs judged a mistranslation: is it the translator's error, or the aligner's? */
export const PAIR_QUESTION: Record<string, ClefQuestion> = {
  pair: {
    type: 'choice',
    instructions: 'The marked words were paired automatically. Which describes the pair?',
    criteria: {
      error: 'the translator put the marked translation words in the place of the marked source words, but they mean something else (a translation error)',
      mispaired: 'the pairing is wrong: the marked translation words translate other source words, or the marked source words are translated elsewhere in the translation',
      fine: 'the pair is a correct or acceptable translation',
    },
  },
}

/** Chinese in the draft: left behind, or quoted on purpose? (The research prompt calls 西湖 -> 西湖 "equivalent".) */
export const UNTRANSLATED_QUESTION: Record<string, ClefQuestion> = {
  left: {
    type: 'choice',
    instructions: 'The marked words are Chinese text inside the English translation. Why are they there?',
    criteria: {
      untranslated: 'they were left untranslated: the English around them does not give their meaning',
      gloss: 'the original term is quoted beside its English translation or romanisation, or is discussed as a word',
    },
  },
}

/**
 * Which words of the other text are an unlinked span's counterpart? One option per candidate (`w1`…), shown with a few
 * words around it, plus `none`. `via` = the marked words' neighbour that the candidate already translates.
 */
export function counterpartQuestion(options: ReadonlyArray<{ words: string; context: string; via?: string }>): Record<string, ClefQuestion> {
  return {
    which: {
      type: 'choice',
      instructions: 'Which words of the other text are the counterpart of the marked words, i.e. translate them or are translated by them, alone or together with neighbouring words?',
      criteria: {
        ...Object.fromEntries(options.map((o, k) => [`w${k + 1}`, `“${o.words}” (in “${o.context}”)`
          + (o.via ? `, which translates the neighbouring “${o.via}”: the marked words are part of that same expression` : '')])),
        none: 'no words of the other text correspond to the marked words',
      },
    },
  }
}

/** An unlinked span is an omission / addition from this p(expressed nowhere). */
export const GAP_MIN_P = 0.6
/** A pair judged a mistranslation is kicked back as an alignment error from this p(mispaired). */
export const MISPAIRED_MIN_P = 0.6
/** Chinese in the draft is an issue from this p(left untranslated). */
export const UNTRANSLATED_MIN_P = 0.8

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

export const phrase = (text: string, words: readonly Span[], idx: readonly number[]) =>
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

/**
 * State for a span on one side only (the other side's list is empty): the sentence holding it, marked, against the whole
 * other text — "expressed nowhere" can only be answered from all of it — or its char range `within`.
 */
export function oneSidedState(
  srcText: string, tgtText: string, srcWords: readonly Span[], tgtWords: readonly Span[],
  g: { src: readonly number[]; tgt: readonly number[] }, srcLang: string, tgtLang: string, within?: readonly [number, number],
): string {
  const onSrc = g.src.length > 0
  const [text, words, idx] = onSrc ? [srcText, srcWords, g.src] as const : [tgtText, tgtWords, g.tgt] as const
  const [a, b] = sentenceRange(text, words, idx)
  const own = marked(text, words, idx, a, b).trim()
  const src = `Source (${LANG_NAME[srcLang]}): ${onSrc ? own : srcText.slice(...(within ?? [0])).trim()}`
  const tgt = `Translation (${LANG_NAME[tgtLang]}): ${onSrc ? tgtText.slice(...(within ?? [0])).trim() : own}`
  const side = onSrc ? ['source', 'translation'] : ['translation', 'source']
  return `${src}\n${tgt}\nMarked ${side[0]} words: "${phrase(text, words, idx)}"\nMarked ${side[1]} words: (none)`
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

/** Calibrated type probabilities for an aligned group from a judge's answers, through that judge's calibrator. */
export function readout(ans: ClefAnswers, judge: JudgeName, hasSrc = true, hasTgt = true): { type: GroupType; p: number; pShift: number; probs: Record<string, number> } {
  const calibrator = JUDGES[judge].calibrator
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
