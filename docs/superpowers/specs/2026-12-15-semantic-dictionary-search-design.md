# Semantic dictionary search (issue #17): design

Status: proposal, 2026-12-15. Builds on the three-mode dictionary search (#18; `shared/dictionary/*`, `server/lib/dictionary/*`).

## Goal

Find dictionary entries by **meaning**, not by spelling or the exact wording of a definition:

| Query | Want | Today |
|---|---|---|
| `fridge` | 冰箱 | nothing (the gloss says "refrigerator") |
| `cheerful`, `stingy` | 高兴 开心 愉快 …, 小气 吝啬 抠门 … | partly (FTS finds glosses containing the word) |
| `someone who is afraid of his wife` | 妻管严 惧内 怕老婆 | nothing (FTS ANDs every word) |
| `worrying about things that will never happen` | 杞人忧天 | nothing |
| `高兴` (as "words like this") | 开心 快乐 愉快 欢喜 | n/a: Basic looks up 高兴 itself |

## What the probe measured

The script is in the session scratchpad (not committed). The pool was the 18.5k most frequent CEDICT entries plus the gold entries. There were 32 queries in three groups: 12 single English words, 14 descriptions and 6 Chinese words to find synonyms for. A query counts as a hit when any gold entry appears in the top 10.

| System | Words: hit@10 / MRR | Descriptions | Chinese → synonyms | Latency | Cost |
|---|---|---|---|---|---|
| Lexical, today's Basic English group (FTS) | 9/12 / .41 | **1/14** / .07 | n/a | ~10 ms | 0 |
| Embedding, gloss only | 12/12 / .72 | 6/14 / .26 | 5/6 / .83 (neighbours) | ~0.1 s | ≈0 |
| Embedding, headword + gloss, 1 vector per entry | 11/12 / .67 | 7/14 / .28 | 6/6 / .69 (neighbours) | ~0.1 s | ≈0 |
| Embedding, one vector per sense, max over senses | 11/12 / .49 | 7/14 / .38 | 6/6 / .59 | | |
| + frequency prior (β·log10 freq) | worse everywhere | | | | |
| **LLM proposes words → checked against CEDICT** (deepseek-v4.1-flash) | 11/12 / .88 | **14/14 / .96** | | ~0.9 s | ~7 neurons ≈ $0.0001 |
| same, gemma-4-26b | 11/12 / .92 | 14/14 / .93 | | ~1.4 s | ~2 neurons |
| LLM proposes + LLM reranks (proposals ∪ embedding top 30) | 12/12 / .82 | 14/14 / .96 | | ~1.8 s | ~4× |

Findings:

1. **Embeddings (EmbeddingGemma, the model the app already uses) are the right tool for neighbours, not for descriptions.**
   - Their scores are compressed: relevant hits score about 0.75–0.80, while junk such as 比不上, 麽, 代码 and rare characters (勯, 佸) scores about 0.73. A fixed threshold cannot separate the two.
   - On descriptions they match the surface words ("afraid" → 惧, 恐) rather than the composed idea.
   - Entry-to-entry neighbours ("words like 高兴") work well, at the cost of some noise from shared characters (高兴 → 高举, 高涨).
2. **An LLM that proposes words, checked against the dictionary, wins on descriptions:** 14/14 hits against 7/14 for embeddings.
   - The dictionary check removes hallucinations: only real CEDICT entries are shown, with CEDICT's own definitions.
   - A second LLM pass that reranks the candidates adds latency and no quality, so drop it.
3. A frequency prior hurts: it promotes common junk. Use frequency only to break ties, and demote only extremely rare single characters.
4. **Caveat:** I wrote the gold sets (another LLM), which favours LLM-proposed answers. The implementation's eval needs an independent gold set (see Evaluation).

## UX decision: a 4th mode, **Meaning**, plus bridges from the other modes

I recommend a separate mode rather than folding semantic search into Basic:

- **Different input.** Meaning queries are descriptions ("a person who will not spend money") or "words like 高兴". Basic queries are keys (Chinese, pinyin, an English word).
  - Basic's parser would misread descriptions: *a, an, he, she, men* are pinyin syllables, so users would have to know to type `en:`. Meaning needs no syntax at all.
- **Different cost and latency.** The method that works costs about one second and an LLM call. Basic searches on every keystroke after a 250 ms pause, and must stay instant and deterministic.
- **Different results.** Basic has tiers (exact → starts with → contains) that users can predict. Meaning results are ranked by fit with no exact/contains notion, and mixing the two in one list makes both harder to read.
- **Discoverability is solved by bridges, not by merging.** The modes link to each other (below), the same way Basic's no-match state already points to Advanced.

### Meaning mode

- Tab: **Basic · Advanced · Structure · Meaning** (`mode=meaning&q=…`). It is a new tab appended at the end, so existing habits and tab positions don't move.
- Input: free text in English or Chinese. Placeholder: *Describe a meaning: "afraid of his wife", "cheerful", or a Chinese word to find similar words*.
  - Search runs on Enter or after a 600 ms pause once the input has at least 2 characters.
  - A query that is a single CEDICT headword (`高兴`) becomes **similar to 高兴**: that entry is pinned first, followed by its near-synonyms.
  - Any other Chinese text is treated as a description (形容很小气的人).
- Results: a single ranked list of `DictEntryCard`s.
  - The LLM's checked proposals come first, in the LLM's order.
  - Then embedding candidates the LLM did not propose, under a small "Related" divider, capped at about 10.
  - A footnote says suggestions are AI-generated and checked against CC-CEDICT.
- Filter chips: **All · Characters · Words · Idioms**.
  - "Idioms" means a 4-character entry with "(idiom)" in its gloss.
  - A "names & variants" toggle is off by default. It hides entries whose pinyin starts with a capital letter, and pure cross-references.
  - The filters are applied to the candidates and also passed to the LLM ("prefer idioms").
- Nothing to learn: there is no syntax. The "Understood as" chips are replaced by the filter chips.

### Bridges and integrations

| Where | What | How |
|---|---|---|
| **Entry cards, all modes** | **Similar words** expander on each card: about 8 neighbours | `queryById` on the entry's own vector. No LLM, about 50 ms, fetched when the expander opens |
| **Basic** | A **Search by meaning →** chip beside the English group. It is prominent when the English group is empty or has fewer than 3 results | It carries the query over to Meaning |
| **Basic** | Fallback group **Similar meaning** (at most 8) when the English reading found nothing (`fridge` → 冰箱 电冰箱) | Embedding only; shown only when the English group is empty, so the junk tail never sits next to real lexical hits |
| **Advanced** | `[english]` slots become hybrid: FTS candidates as today, plus embedding candidates with a penalty | Embedding-only candidates score below every lexical tier, so they only win when nothing lexical fits (`我的[fridge]`) |
| **Advanced** | Description slots (3 or more words, e.g. `他是[afraid of his wife]`) | Use the Meaning service (LLM + check). It shares the cache, and the extra latency only applies to slots that need it |
| Agent `dictionarySearch` tool (later) | `meaning: true` option | Reuses `meaningSearch` |

No new query syntax is needed. `[x]` already means "a word meaning x", and the change only makes it work better.

## Architecture

### Index: `DICT_VECTORS` (Vectorize)

- **Index:** a new `tong-dictionary` index, 768-d cosine, `remote = true` (like `CHUNK_VECTORS`), using EmbeddingGemma through `server/lib/embedding.ts`, which already owns the model.
  - It has one vector per entry: about 124k vectors, with cross-reference-only entries skipped.
- **Text per entry** (probe variant B): `title: <simplified> | text: <senses joined "; ">`.
  - Drop `CL:` senses, variant/surname/"see X" senses, and `[pin1 yin1]` brackets.
  - Collapse `繁|简` pairs to the simplified form.
  - Use the headword as the title: it helped Chinese→synonym queries (6/6) at no cost to English queries.
- **Ids:** the `CHUNK_VECTORS` index is shared between local dev and production, and local D1 entry ids do not match remote ones. So the vector id is a **stable key**, `sha1(traditional|simplified|pinyin)` (40 hex characters, under Vectorize's 64-byte limit), not the D1 id.
  - Each environment maps keys back to its own ids through a D1 table, so dev and production can share the index.
- **Metadata:** `{ len: <chars>, kind: 'char'|'word'|'idiom'|'name' }`, with metadata indexes on both fields. Filtering happens inside Vectorize before top-K (the limit is 100 with no metadata returned).
- **Migration** (next free number, currently `0027`; check the pending list first, because other sessions share this checkout):
  ```sql
  CREATE TABLE dictionary_entry_vector (
    vector_key TEXT PRIMARY KEY,         -- sha1(traditional|simplified|pinyin)
    entry_id   INTEGER NOT NULL REFERENCES dictionary_entry(id) ON DELETE CASCADE,
    text_hash  TEXT NOT NULL,            -- sha1(embedded text + DICT_VECTORS_VERSION)
    embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_dictionary_entry_vector_entry ON dictionary_entry_vector(entry_id);
  ```
- **Workflow:** `RefreshDictionaryVectorsWorkflow`, triggered from Settings next to the char-data card and re-run after a CEDICT refresh. CEDICT refreshes keep entry ids, because they update changed entries in place.
  - It embeds every entry whose `text_hash` changed: about 1.4k batches of 90, 8 at a time with retries (the `workers-ai-bridge` pattern for error 3040).
  - It upserts the vectors, deletes the vectors of removed entries, and writes `dictionary_entry_vector`.
  - Work is split into steps of about 50 batches. The first run takes about 5 minutes and later runs are incremental.
- **Cost:** about 3M tokens to embed once. In Vectorize that is about 96M stored dimensions, a few cents a month, and queries are well within the included 50M queried dimensions plus about $0.01 per million.

### Server

- `server/lib/dictionary/vectors.ts`: `entryEmbeddingText`, `vectorKey`, `DICT_VECTORS_VERSION`, `vectorCandidates(env, text | key, { topK, filter })` (returns entries with cosine scores, mapped back through `dictionary_entry_vector`), and `similarEntries(env, entryId)`.
- `server/lib/dictionary/meaning.ts`: `meaningSearch(env, q, { kind, includeNames, limit })`.
  1. Normalise the query. If it is exactly one headword, switch to "similar to" mode.
  2. In parallel: (a) the LLM proposes up to 12 words; (b) the embedding top 50, with the kind filter applied in Vectorize.
     - The LLM call uses `MEANING_MODEL = deepseek-v4.1-flash`, defined once like the other model constants, at temperature 0, with a JSON `{"words": [...]}` reply.
  3. Check the proposals against `dictionary_entry` by simplified or traditional headword in one statement (`json_each`). Unknown words are dropped. Apply the filters.
  4. Merge: the checked proposals in the LLM's order, then embedding-only candidates by cosine (frequency only breaks ties; rare single characters with frequency 0 are demoted). Mark each result `source: 'ai' | 'related'`.
  5. Cache the result in the Cache API, keyed by the normalised query, filters, `MEANING_MODEL` and the prompt version, for 30 days. Repeat queries are then free and instant, and the results are deterministic in practice.
  6. If the LLM fails or takes more than 4 s, return the embedding results alone with `degraded: true`. The UI shows "AI suggestions unavailable".
- Routes (thin wrappers, like the other dictionary routes):
  - `GET /api/dictionary/meaning?q=&kind=&names=&limit=`
  - `GET /api/dictionary/entry/:id/similar`
  - `POST /api/dictionary/vectors/refresh` and `GET /api/dictionary/vectors/refresh/:jobId`
  - Optionally a `semantic=1` fallback inside `/search`. Or the Basic fallback group lives in `basicSearch` itself, gated on an empty English group.
- `sequence.ts`: `glossCandidates` becomes FTS ∪ `vectorCandidates`. All slot texts are embedded in one batched AI call per request, then one Vectorize query per slot.
  - Penalty for embedding-only candidates: about `-6 - 20·(topCos - cos)`, tuned in the eval.
  - Slots of 3 or more words call `meaningSearch` instead.

### Client

- `DictionaryView.vue`: a `meaning` mode with its own fetch path, a 600 ms debounce and Enter-to-search. The URL and history are kept in sync as for the other modes.
- `MeaningResults.vue`: filter chips, the result list, the "Related" divider and the AI footnote.
- `DictEntryCard.vue`: the "Similar words" expander (lazy fetch; clicking a word opens it in Basic).
- `BasicResults.vue`: the "Search by meaning →" chip and the "Similar meaning" fallback group (`kind: 'meaning'`).
- `SyntaxHelp.vue`: a short Meaning section with examples.

## Evaluation and testing

- `eval/dictionary-meaning/` follows the existing eval harnesses (cached Workers AI REST client, `npm run eval:dictionary-meaning`). It reports hit@10, MRR and latency per system (lexical, embedding, LLM, merged) and per query kind, and is used to tune the penalties and the cap on "Related" results.
- **Gold set, from independent sources:**
  - (a) About 30 real lookups the user remembers wanting while reading. This is the most valuable source.
  - (b) Back-generation from CEDICT: sample entries stratified by frequency and length. A different model family describes each meaning *without using any word of the gloss*, and the entry is the gold answer. This rewards models that recover the dictionary's own entries, not their own favourite words.
  - (c) The 32 probe queries, kept as a regression set.
- **Unit tests (vitest):** the text builder (CL:/variant stripping, `繁|简` collapse), `vectorKey`, the merge order, filters, cache keys and the degraded path. These use a fake Vectorize (in-memory cosine over fixture vectors) and a fake AI.
  - The real SQL runs on node:sqlite (`sqlite-d1.ts`), with `DICT_E2E=1` for the local DB.
- **Playwright:** the Meaning tab with a stubbed `/api/dictionary/meaning`, the "Similar words" expander, and Basic → Meaning carrying the query over.
- **Dogfood and cross-validation with subagents,** as for #18: one subagent attacks the API, another uses the UI for real reading tasks.

## Phases (each tested, verified and committed separately)

1. **Index + Similar words.** Migration, `vectors.ts`, workflow, Settings card, `/entry/:id/similar`, the card expander. This validates the index end to end with no LLM involved.
2. **Meaning mode.** `meaning.ts`, the route, cache and degraded path, the tab, results and filters, and the eval harness with the gold set.
3. **Bridges.** Basic's chip and fallback group, Advanced's hybrid and description slots, help text, CLAUDE.md.
4. **Dogfood and cross-validate,** then fix what comes up.

Deployment, when the user chooses: create the `tong-dictionary` index and its metadata indexes, apply the migration remotely, run the vectors workflow remotely, then deploy.

## Outcome (implemented 2026-12-15)

Phases 1 to 3 shipped as designed. Changes that came from the eval, and from Phase 4's three independent reviews (API, UX, code):

- **Model.** deepseek-v4.1-flash stays primary: on the independent back-generated set it scores 34/59 against gemma's 29/59. Its 20 requests/minute account limit (shared with the wiki) proved the real constraint, so gemma-4-26b is a fallback on any error. Only the primary's answers are cached, and cache writes ride on `waitUntil`.
- **Proposals.** The prompt now asks for established dictionary headwords. An unknown compound stands for its longest 3+ character headword covering at least 60% of it (术后并发症 → 并发症). Headword detection for "similar" mode is exact only (不怕老婆 is a description).
- **The score floor turned out usable after all.** Within one query, scores can't be thresholded, but the *best* query→entry score separates real queries (≥ 0.50) from gibberish (≤ 0.455). `QUERY_FLOOR` (0.47) plus a window below the best match now gate Basic's fallback, Related, and Advanced slot neighbours.
- **Quality fixes.**
  - Of a proposed word's readings, keep only those the index puts near the query (乐 le4, not yue4).
  - Short English queries also get CEDICT's own close definition matches (henpecked → 气管炎, 耙耳朵).
  - In similar mode, neighbours that merely share a character are demoted (小气 → no 渺小/矮小), and rare single characters are dropped.
  - Idioms are any 3+ character "(idiom)" entry.
  - The UI says when names were hidden.
  - Related is collapsed when the main list has 3+ entries.
- **Advanced.**
  - Meaning candidates are shifted, not clamped, below the best *strong* definition match, so they no longer tie (`[really like]`).
  - Strong definition matches that the index also puts near the slot get a bonus (`[stingy]` no longer picks 咸 "salted"; `[spicy]` → 辣).
  - An exact parenthetical counts as a sense item (辣 "hot (spicy)").
- **Shared index.** A database's index update only forgets its own key mappings; vectors are never deleted, since another environment may still map them. Planning streams chunks to R2 so the first build stays well under Worker memory.

## Risks and open questions

- **Model retirement:** Workers AI retired models on 2026-11-20. Keep `MEANING_MODEL` as a single constant and re-run the eval whenever it changes; cached results are keyed by model, so they invalidate themselves.
- **LLM blind spots:** the LLM favours common words and set phrases, and rarely proposes obscure CEDICT entries. The "Related" embedding tail covers those.
- **Shared dev/prod index:** if the local and remote CEDICT versions differ, the last writer wins for a key's vector. The impact is negligible: the definitions differ slightly and the key and mapping stay correct. Vectors no database maps any more accumulate (they are never deleted). They're harmless, being ignored at query time, and could be swept by a script that compares both databases' keys.
- **Known limits:** `[like]` resolves to 同 ("like; same"), not 喜欢; the slot has no context to tell the senses apart. A bookish single character can win a slot when its definition is exactly the word (`[stingy]` → 啬).
- **Open:** should Basic's "Similar meaning" fallback also appear when the English group has 1–2 results? The eval should decide. My starting assumption is no; the chip covers it.
