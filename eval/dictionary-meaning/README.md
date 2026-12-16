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

## Results (2026-12-15)

Hit@10 / MRR@10; `--model` forces every call (fallback included) onto one model.

| Set | lexical | vectors | llm | **meaning** |
|---|---|---|---|---|
| backgen, deepseek-v4.1-flash | 0/59 | 13/59 .08 | 32/59 .38 | **34/59 .39** |
| backgen, gemma-4-26b (the fallback; before the relevance filters) | 0/59 | 17/59 .10 | 25/59 .25 | 29/59 .26 |
| probe, deepseek-v4.1-flash | 10/26 .23 | 18/32 .31 | 32/32 .97 | **32/32 .97** |

**2026-12-16, deepseek snapshots** (1017 is retired on 2026-12-28; both rerun on the same code; the vectors column fell from 13 to 7 after the 3+ character idiom re-embedding):

| Set | vectors | llm | **meaning** |
|---|---|---|---|
| backgen, deepseek-v4.1-flash-1017 | 7/59 .07 | 32/59 .38 | 33/59 .39 |
| backgen, deepseek-v4.1-flash-1214 | 7/59 .07 | 32/59 .40 | 32/59 .40 |
| probe, deepseek-v4.1-flash-1017 | 15/32 .27 | 32/32 .97 | 32/32 .97 |
| probe, deepseek-v4.1-flash-1214 | 15/32 .27 | 32/32 .96 | 32/32 .96 |

The two snapshots are equal within noise; `MEANING_MODEL` is now 1214.

- **deepseek is clearly better** on the independent set, so it is `MEANING_MODEL`. Its 20 requests/minute account limit (shared with the wiki) is why gemma is the fallback; in production-mode runs, many calls fall back when the limit is busy.
- **The merged list beats either half everywhere**: neighbours recover entries the LLM misses.
- **Without the LLM** (`vectors`), results are weak on descriptions. The relevance floor and window (`QUERY_FLOOR`, `RELEVANCE_WINDOW` in `vectors.ts`) trade a few hits (17 → 13 on backgen) for showing nothing on gibberish.
- **Two changes after the first runs fixed undercounting.** The eval used to keep production's 6 s LLM timeout, which fired under eval load. And unknown compounds (术后并发症) were dropped; they are now salvaged to their longest 3+ character headword.

**Score scale** (best query→entry cosine, measured by embedding queries and querying the index directly): real queries top out at ≥ 0.50 (fridge .52, henpecked .55, a description .50); gibberish at ≤ 0.455 (blorftangle .43, asdfqwer .45). Re-measure `QUERY_FLOOR` (0.47) if the embedding model changes.

Re-run after changing `MEANING_MODEL`, the prompts (`MEANING_PROMPT_VERSION`), `entryDocument()` (`DICT_VECTORS_VERSION`), or `RELATED_CAP`.
