# Search-by-meaning eval (issue #17)

Measures the Dictionary's **Meaning** mode (`server/lib/dictionary/meaning.ts`) on the production code path: the local dev database (CEDICT, frequencies, `dictionary_entry_vector`), Workers AI over REST, and the real `tong-dictionary` Vectorize index over the Vectorize REST API. The design and the probe that chose the method are in `docs/superpowers/specs/2026-12-15-semantic-dictionary-search-design.md`.

```bash
npm run eval:dictionary-meaning -- run                       # all gold sets
npm run eval:dictionary-meaning -- run --set=backgen --verbose
npm run eval:dictionary-meaning -- run --fresh               # real calls (timing)
npm run eval:dictionary-meaning -- backgen --n=60 --force    # rebuild gold/backgen.json
```

The run needs the meaning index built for the local database: use Settings → Dictionary → "Meaning search index" in `npm run dev`. LLM and embedding calls are cached under `data/cache`, so reruns are free; use `--fresh` when you need real latency. Each run writes `results/<timestamp>.json` with every query's top 10 per system.

## Systems

| System | What it is |
|---|---|
| `lexical` | Today's Basic English group (FTS over definitions). English queries only |
| `vectors` | `DICT_VECTORS` neighbours alone (`meaningSearch` with the LLM switched off: the degraded path) |
| `llm` | `MEANING_MODEL`'s proposals that exist in CEDICT, in its order |
| `meaning` | The merged list the Meaning tab shows: LLM proposals, then up to 10 vector neighbours |

## Metrics

A hit means a gold entry appears in the top 10 (`hit@10`). `MRR@10` is the mean reciprocal rank of the first gold entry. In "similar to" queries (a Chinese headword) the query's own entry doesn't count.

## Gold sets (`gold/*.json`)

| Set | What | Caveat |
|---|---|---|
| `probe` | The 32 hand-labelled queries from the design probe: single English words, descriptions, and Chinese words for near-synonyms | Written by an LLM session, so it favours LLM-proposed answers. Keep it as a regression set |
| `backgen` | About 60 CEDICT entries sampled by kind and frequency (words with freq ≥ 50, idioms ≥ 3, characters ≥ 200). `gemma-4-26b`, a different family from the deepseek `MEANING_MODEL`, describes each one *without the words of its own definition* | Strict gold: only the sampled entry counts, so a fair synonym is a miss. Compare systems with each other, not with 100% |
| `user` | Real lookups: what you wanted a word for while reading, and the word | Empty to start; the most valuable set. Add `{"q": "...", "kind": "desc", "gold": ["..."]}` lines |

Re-run after changing `MEANING_MODEL`, the prompts (`MEANING_PROMPT_VERSION`), `entryDocument()` (`DICT_VECTORS_VERSION`), or `RELATED_CAP`.
