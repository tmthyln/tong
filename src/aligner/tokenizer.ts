import { Tokenizer } from '@huggingface/tokenizers'
import type { TokenizeFn } from './prompt'

/** `tokenizer.tokenize(s)` + `convert_tokens_to_ids` of the checkpoint's HF fast tokenizer, memoized per string. */
export function loadTokenizer(tokenizerJson: string, tokenizerConfigJson: string): TokenizeFn {
  const tok = new Tokenizer(JSON.parse(tokenizerJson), JSON.parse(tokenizerConfigJson))
  const cache = new Map<string, number[]>()
  return (s: string) => {
    let ids = cache.get(s)
    if (!ids) {
      ids = tok.encode(s, { add_special_tokens: false }).ids
      if (cache.size > 50_000) cache.clear()
      cache.set(s, ids)
    }
    return ids
  }
}
