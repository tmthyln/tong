/**
 * The judge's first look at a passage's linked pairs: one request for all of them, one short question each. Nearly every
 * pair is a correct translation; the pairs this look clears get their verdict from it, and only the others are asked the
 * full question (`clefQuestions`), which alone can call a pair a mistranslation.
 *
 * Why: Fastino bills a request's text once and then only each question's own words, while the full question repeats the
 * sentence and ~300 tokens of definitions for every pair. Here the definitions are part of the shared text.
 *
 * Only for judges it was measured on (`JudgeSpec.firstLook`): `npm run eval:alignment-gate -- firstlook`.
 */
import { LANG_NAME, phrase, type ClefAnswers, type ClefQuestion } from './clef'
import type { AlignmentGroup, ClassifyInput, GroupType } from './types'

/** A pair with at least this p(mistranslated) in the first look is asked the full question. */
export const FIRST_LOOK_MIN_P = 0.05
/** Fewer pairs than this (a small edit) are asked the full question directly: sending the whole passage would cost more. */
export const FIRST_LOOK_MIN_PAIRS = 4
/** Questions per request; a longer passage takes several. */
const MAX_QUESTIONS = 100

const DEFINITIONS = `A translation is checked pair by pair. How the translation words of a pair relate to its source words:
- equivalent: a direct translation with the same meaning
- partial: related but not the same: more general, more specific, weaker, stronger, or drops or adds a nuance
- paraphrase: the same meaning in a different wording or construction
- mistranslated: these words themselves mean something else: wrong sense, opposite, wrong number, date, name or tense
- function: grammar only on both sides, no content of their own
Judge only the words of the pair; the rest of the text is context and may contain other errors that must be ignored.`

const CRITERIA = {
  equivalent: 'same meaning', partial: 'related, not the same', paraphrase: 'same meaning, reworded',
  mistranslated: 'means something else', function: 'grammar only',
}

export interface FirstLookRequest {
  state: string
  questions: Record<string, ClefQuestion>
  /** Question -> the groups it is about: the same words paired twice are one question. */
  groups: Record<string, number[]>
  /** Upper estimate, for the spend cap. */
  tokens: number
}

/** The requests covering `which` (indices into `groups`, aligned on both sides). */
export function firstLookRequests(inp: ClassifyInput, groups: readonly AlignmentGroup[], which: readonly number[]): FirstLookRequest[] {
  const state = `${DEFINITIONS}\n\nSource (${LANG_NAME[inp.srcLang]}): ${inp.srcText}\nTranslation (${LANG_NAME[inp.tgtLang]}): ${inp.tgtText}`
  const pairs = new Map<string, number[]>()
  for (const k of which) {
    const g = groups[k]!
    const pair = `"${phrase(inp.srcText, inp.srcWords, g.src)}" -> "${phrase(inp.tgtText, inp.tgtWords, g.tgt)}"`
    pairs.set(pair, [...(pairs.get(pair) ?? []), k])
  }
  const all = [...pairs]
  return Array.from({ length: Math.ceil(all.length / MAX_QUESTIONS) }, (_, r) => {
    const part = all.slice(r * MAX_QUESTIONS, (r + 1) * MAX_QUESTIONS)
    return {
      state,
      questions: Object.fromEntries(part.map(([pair], k) => [`r${k}`, {
        type: 'choice' as const, criteria: CRITERIA, instructions: `Pair ${k + 1}: ${pair}. How do its translation words relate to its source words?`,
      }])),
      groups: Object.fromEntries(part.map(([, ks], k) => [`r${k}`, ks])),
      tokens: state.length + 150 * part.length,
    }
  })
}

/** What the first look says of a pair, or null when it has to be asked the full question. */
export function firstLookVerdict(answer: ClefAnswers[string] | undefined): { type: GroupType; p: number; pShift: number } | null {
  if (!answer || typeof answer === 'number' || typeof answer.mistranslated !== 'number' || answer.mistranslated >= FIRST_LOOK_MIN_P) return null
  const [type, p] = Object.entries(answer).reduce((a, b) => (b[1] > a[1] ? b : a))
  return type === 'mistranslated' ? null : { type: type as GroupType, p, pShift: answer.mistranslated }
}
