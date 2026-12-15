# Wiki generation benchmark

`npm run eval:wiki` scores generated wiki pages (server/lib/wiki, design in
`docs/superpowers/specs/2026-12-14-knowledge-wiki-design.md`). The app's own
graph loader, context strategies, prompt, parser and verifier run against a
read-only snapshot of the local D1. Nothing is reimplemented.

```bash
npm run eval:wiki -- snapshot                       # copy .wrangler's local D1 → eval/wiki/data/d1.sqlite
npm run eval:wiki -- run --subjects=10 --reps=2 --name=strategies
npm run eval:wiki -- run --strategies=kg-cover,mentions --models=@cf/google/gemma-4-26b-a4b-it,@cf/deepseek-ai/deepseek-v4.1-flash-1017 --name=models
npm run eval:wiki -- table eval/wiki/results/strategies.json
```

Data and results are gitignored, because they contain novel text. Calls go through the
shared response cache (`eval/common/cache.ts`), so re-scoring is free and
`--reps` replicates are independent cached samples.

## Metrics (per page, then mean over pages)

- **support**: an ALCE-style citation-recall judgement. Each cited sentence is labelled
  supported (1), partial (½) or unsupported (0) against *its own* cited
  passages, by `verifyArticle`, the same prompt the product uses for its marks.
  Judge: `@cf/zai-org/glm-5.3`, a family none of the generators belong to. A page the judge
  could not answer reports NaN and is listed as *unjudged*, not 0.
- **unsup**: the share of judged sentences that are unsupported.
- **uncited**: the share of sentences (≥ 12 chars) with no citation.
- **cite-prec**: the share of citation markers the judge found relevant to their sentence.
- **fact-cov**: the share of the subject's well-evidenced graph facts (≥ 2 evidence
  rows) whose other endpoint the page links or names. **This is biased toward the graph
  strategies.** Read it as "uses what the graph knows", not as quality.
- words, links, prompt tokens, $ (neurons × $0.011/1k), seconds per generation call.

## Corpus

鬥羅大陸, chapters 引子–5 (scope 7 in local D1): 6 documents, 176 chunks, 265 wiki
entities, 280 lifted relations. Subjects are the top 10 by salience: 唐三, 唐昊, 素云涛, 圣魂村,
老杰克, 蓝银草, 铁锤, 诺丁城, 大师, 玄天功. That makes 20 pages per cell (`--reps=2`),
9,000-char context budget.

## Results (2026-12-15)

Context strategies, gemma-4-26b:

| strategy | support (95% CI) | unsup | uncited | cite-prec | fact-cov | words | links | prompt tok | $/100 pages | s/page |
|---|---|---|---|---|---|---|---|---|---|---|
| semantic | 0.97 (0.96–0.98) | 0.00 | 0.06 | 0.99 | 0.83 | 413 | 17 | 8,371 | 0.11 | 16.7 |
| mentions | 0.97 (0.96–0.98) | 0.01 | 0.04 | 0.99 | 0.79 | 381 | 15 | 5,817 | 0.08 | 15.0 |
| kg-1hop | 0.96 (0.95–0.98) | 0.01 | 0.03 | 0.97 | 0.89 | 359 | 18 | 7,041 | 0.10 | 23.3 |
| **kg-cover** | 0.95 (0.94–0.97) | 0.01 | 0.04 | 0.97 | **0.90** | 367 | **20** | 6,854 | 0.10 | 22.6 |
| map-reduce | 0.95 (0.93–0.97) | 0.02 | **0.01** | 0.94 | 0.85 | 343 | 15 | 9,835 | 0.15 | 16.8 |
| kg-2hop | 0.95 (0.93–0.97) | 0.03 | 0.05 | 0.95 | 0.89 | 361 | 18 | 7,535 | 0.10 | 20.3 |

Generators (kg-cover and mentions, 10 pages per cell):

| strategy | model | support (95% CI) | uncited | cite-prec | fact-cov | words | links | $/100 pages | s/page |
|---|---|---|---|---|---|---|---|---|---|
| kg-cover | **deepseek-v4.1-flash** | **0.99** (0.98–0.99) | 0.04 | 1.00 | 0.87 | **906** | 20 | 0.34 | 13.4 |
| mentions | deepseek-v4.1-flash | 0.98 (0.97–0.99) | 0.03 | 1.00 | 0.87 | 736 | 17 | 0.31 | 12.7 |
| mentions | gemma-4-26b | 0.97 (0.95–0.99) | 0.06 | 1.00 | 0.79 | 387 | 15 | 0.08 | 15.0 |
| kg-cover | gemma-4-26b | 0.95 (0.93–0.98) | 0.05 | 0.98 | 0.90 | 364 | 19 | 0.10 | 26.1 |
| kg-cover | qwen3.8-27b | 0.95 (0.93–0.97) | 0.08 | 0.96 | 0.74 | 554 | 11 | 0.60 | 30.4 |
| mentions | qwen3.8-27b | 0.94 (0.91–0.97) | 0.07 | 0.97 | 0.73 | 650 | 9 | 0.59 | 40.7 |

### Findings

- **Groundedness doesn't separate the strategies.** Every strategy's support is 0.95–0.97 with
  overlapping CIs. Once every passage is numbered and the prompt demands a citation per
  sentence, the model mostly writes what its passages say, whatever passages it was
  given. The strategies differ in *what* gets written.
- **Graph context makes pages use more of what the graph knows.** kg-1hop, kg-cover and kg-2hop reach
  fact coverage 0.89–0.90 against 0.79 (mentions) and 0.83 (semantic), and link more
  entities, at a slightly higher unsupported share. kg-cover ties kg-1hop with the most
  links, so it stays the default. kg-2hop adds neighbour-to-neighbour facts and has the
  highest unsupported share (0.03): extra facts tempt claims the passages don't
  quite make.
- **Map-reduce has the fewest uncited sentences but no other gain here.** Its notes carry citations into the
  article, which drives uncited sentences down to 0.01. But citation precision drops (0.94: a
  note's ids cover more than the sentence that reuses them) and it costs 1.5× as much. With
  six chapters, kg-cover already fits most of a subject's evidence in 9k chars. Map-reduce
  is for scopes where a subject has thousands of mentions. Re-test it on a full book.
- **deepseek-v4.1-flash is the best generator.** It had the best support (0.99), every citation was relevant, and
  pages were 2.5× longer at a similar link count. It also had the fastest calls. It costs 3.5× gemma
  ($0.0034 per page) and is limited to 20 rpm, which is fine for a sequential workflow. It is now
  `WIKI_MODEL`, and gemma-4-26b stays the cheap option in the wiki settings. qwen3.8-27b was the
  slowest and most expensive, with the fewest links.
- **The pipeline needed two robustness fixes**, both found by this harness:
  - The judge's answer overran its token cap on pages citing many passages per sentence, which
    zeroed those pages. Now a truncated answer is salvaged and retried with more room.
  - gemma once looped on `[[OBJECT|…]]` until the token cap (玄天功). Now a looping
    generation gets one warmer retry.

### Caveats

- One judge, no human calibration. Support is near the ceiling, so the judge's leniency
  matters more than differences between strategies. Next step: hand-label ~100 sentences and
  measure the agreement of glm-5.3 and the product's verifier (qwen3.8-27b) with them.
- One corpus of 6 chapters. The 三國演義 chapters used by eval/resolution would add a second
  genre once they are ingested into a scope.
- Fact coverage is lexical (link or name), and biased as noted above.
- The *s/page* figure for map-reduce counts only the final writing call.

## v2 results (2026-12-15, after the scope-promotion fix aab0f13)

The snapshot was re-taken after duplicate entities were merged (scope 7: 263 entities,
280 relations), so every cell was re-run. Compare within this section, not with the
table above. New columns: **used** = distinct passages cited ÷ passages provided.
`kg-crawl` uses real embeddinggemma chunk vectors (in-memory) for similarity.

gemma-4-26b, 20 pages per cell (10 subjects × 2 runs):

| strategy | support (95% CI) | unsup | uncited | cite-prec | fact-cov | used | words | links | prompt tok | $/100 pages |
|---|---|---|---|---|---|---|---|---|---|---|
| mentions | 0.96 (0.94–0.98) | 0.00 | 0.04 | 0.99 | 0.80 | 0.52 | 395 | 17 | 6,007 | 0.08 |
| agentic | 0.96 (0.95–0.97) | 0.01 | 0.03 | 0.96 | 0.91 | 0.58 | 405 | 20 | 15,731 | 0.19 |
| kg-1hop | 0.95 (0.94–0.97) | 0.01 | 0.02 | 0.95 | 0.93 | 0.59 | 382 | 18 | 6,724 | 0.09 |
| kg-2hop | 0.95 (0.93–0.97) | 0.02 | 0.03 | 0.98 | 0.94 | 0.41 | 375 | 17 | 8,362 | 0.11 |
| semantic | 0.95 (0.93–0.96) | 0.02 | 0.05 | 0.98 | 0.82 | 0.38 | 402 | 17 | 8,430 | 0.11 |
| map-reduce | 0.95 (0.93–0.96) | 0.02 | 0.03 | 0.90 | 0.90 | 0.69 | 382 | 16 | 10,126 | 0.15 |
| kg-cover | 0.95 (0.92–0.96) | 0.03 | 0.03 | 0.95 | 0.93 | 0.58 | 382 | 19 | 7,534 | 0.11 |
| kg-crawl | 0.94 (0.92–0.96) | 0.02 | 0.03 | 0.96 | 0.83 | 0.32 | 332 | 14 | 9,824 | 0.12 |

(One agentic page, 玄天功, failed: gemma looped twice and the retry gave up.)

deepseek-v4.1-flash, 10 pages per cell:

| strategy | support (95% CI) | uncited | cite-prec | fact-cov | used | words | links | research requests | $/100 pages |
|---|---|---|---|---|---|---|---|---|---|
| **agentic** | **0.99** (0.98–1.00) | 0.02 | 0.99 | **0.92** | 0.51 | 786 | 19 | 12.0 | 0.80 |
| kg-cover | 0.98 (0.97–0.99) | 0.04 | 0.99 | 0.84 | 0.78 | 839 | 14 | — | 0.34 |
| kg-crawl | 0.98 (0.96–0.99) | 0.04 | 1.00 | 0.83 | 0.45 | 654 | 13 | — | 0.38 |

Page boundaries (`--boundaries`: all 10 subjects marked as having their own page), gemma,
10 pages: kg-cover went from 382 to 362 words, 19 to 18 links and fact coverage 0.93 to 0.87;
kg-crawl went from 332 to 319 words. Expected direction (other subjects get a sentence and a link,
not a retelling), small effect.

### v2 findings

- **Agentic research is the strongest strategy with a capable model.** With deepseek it
  ties for the best support (0.99) and has the best fact coverage (0.92 vs 0.84 for
  kg-cover). It made 12 requests per page over 3 rounds, at 2.3× kg-cover's cost
  (still under $0.01 a page). Its requests are sensible: in a live run on 唐昊 it
  set out to check whether 玄天功 was really 唐昊's ability, because it "seems more
  likely 唐三's". gemma makes fewer requests (5.5) and gains less. Recommended for major
  pages, but not yet the default: it is n=10 with one run, and it makes 4–5 calls per
  page against deepseek's 20 rpm limit.
- **The semantic graph crawl does not pay off here.** It brings in more distant facts
  that the writer mostly ignores: the lowest utilisation (0.32), fewer links and
  fewer words. The direct-fact coverage metric also can't credit neighbourhood
  context. Six chapters give a small, dense graph, and the crawl should matter more
  on a whole book, where 1-hop context can't hold everything. It stays available.
- **Unused context is common.** Writers cite 32–78% of what they are given. Graph
  strategies that pick passages by fact coverage are used about as much as
  mentions. The crawl and 2-hop contexts carry the most dead weight.
- The earlier findings hold: support doesn't separate strategies; graph context raises
  fact coverage (kg-1hop/2hop/cover 0.93–0.94 vs 0.80–0.82 for the graph-free ones).
