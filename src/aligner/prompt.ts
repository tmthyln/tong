/**
 * GLiNER2 prompt layout for one entity schema (`gliner2/processor.py`, `_transform_schema` + `_format_input_with_mapping`):
 *
 *   ( [P] entities ( [E] label1 [E] label2 … ) ) [SEP_TEXT] word1 word2 …
 *
 * Every element is tokenized on its own (`tokenizer.tokenize(element)`, no CLS/SEP); text words come from GLiNER's
 * whitespace splitter, lowercased. Query states are the [E] markers, text states each word's first subword.
 */
import { glinerSplit, type Word } from './words'

export interface Prompt {
  ids: number[]        // original-vocabulary ids (remapped to the pruned vocabulary before the encoder)
  wordIdx: number[]    // first-subword position of each text word
  queryIdx: number[]   // position of each [E] marker (one per label)
  textWords: Word[]    // the model's text words, offsets into `text`
  text: string
}

export type TokenizeFn = (s: string) => number[]

export function buildPrompt(labels: readonly string[], docText: string, tokenize: TokenizeFn): Prompt {
  // GLiNER2's collator: "Ensure text ends with punctuation" (no space; a trailing 。 still gets one). Spans on the added
  // "." fall outside every caller word, so they are dropped when mapped back.
  const text = !docText ? '.' : /[.!?]$/.test(docText) ? docText : docText + '.'
  const textWords = glinerSplit(text, true)
  const schema = ['(', '[P]', 'entities', '(']
  for (const l of labels) schema.push('[E]', l)
  schema.push(')', ')')
  // [P] (index 1) and the [E] markers (4, 6, …, len-4) are the routed marker slots; [P] is not a query.
  const markers = new Set<number>()
  for (let i = 4; i < schema.length - 2; i += 2) markers.add(i)

  const ids: number[] = []
  const queryIdx: number[] = []
  schema.forEach((el, i) => {
    if (markers.has(i)) queryIdx.push(ids.length)
    ids.push(...tokenize(el))
  })
  ids.push(...tokenize('[SEP_TEXT]'))
  const wordIdx: number[] = []
  for (const w of textWords) {
    // A word with no subwords keeps a row at the current position (as in GLiNER2), so words stay 1:1 with states.
    wordIdx.push(ids.length)
    ids.push(...tokenize(w.text))
  }
  return { ids, wordIdx, queryIdx, textWords, text }
}
