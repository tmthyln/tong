# Translation eval (zh → en)

Local harness for choosing the translation model(s) behind the app's drafts and
the translation agent (#12): which Workers AI model translates Chinese best when
given only the source text, and whether context (same-document sentences, or a
retrieved document) measurably helps. Same shape as `eval/extraction` and
`eval/resolution`: a per-call response cache, replicates, bootstrap intervals
and paired comparisons.

```bash
npm run eval:translation -- build                     # datasets → data/ (once)
npm run eval:translation -- run wmt23 basic @cf/google/gemma-4-26b-a4b-it
npm run eval:translation -- sweep                     # the grid, resumable; summary.json
npm run eval:translation -- score                     # COMET-22 + sacrebleu (Python, GPU if present)
npm run eval:translation -- table                     # chrF++ / COMET / BLEU / cost per cell
npm run eval:translation -- compare wmt23 contextual@<model> basic@<model>
```

`run … --limit=3` is a smoke test (no run file); `--reps=N` runs replicates;
`--force` recomputes from the cache; `--fresh` makes real calls (timing).
Datasets and results are gitignored.

## Datasets

All zh → en with human references; samples are seeded and fixed in size.

| name | source | unit | n | context |
|---|---|---|---|---|
| `wmt23` | WMT23 zh-en test set (sacrebleu `-t wmt23`) | sentence | 200 | 3 preceding + 2 following sentences of the same document |
| `flores` | FLORES-200 passages, zho_Hans → eng_Latn, as packaged in Belebele (HF cache) | paragraph (~150 zh chars) | 150 | none |
| `ragtrans` | RAGtrans en2zh test split, inverted: the human zh translation is the source, the English original the reference | paragraph | 100 | the record's English document (≤ 6,000 chars) |

`wmt23` carries a coarse genre (`news` outlets, `tech` documents — the GB 18030
standard, the GCC manual, Xiaomi product pages — and Amazon product `reviews`).
`flores` is the closest to the app's chunks in length and register. `ragtrans`
is secondary: its source is translationese, and the earlier pilot in
`~/dev/contextual-translation-dataset/experiment` found the document effect to
be almost entirely lexical (entity renderings).

Sources: `wmt23` via the Python in `EVAL_TRANSLATION_PYTHON` (default: the
sibling `contextual-translation-dataset/.venv`, which has sacrebleu and
unbabel-comet); `flores` from `~/.cache/huggingface/hub/datasets--facebook--belebele`;
`ragtrans` from `RAGTRANS_DIR` (default `~/dev/contextual-translation-dataset/ragtrans_data`).

## Strategies

- `basic` — source alone, neutral translator prompt. The capability question.
- `contextual` — the same prompt plus the example's context, marked "for context
  only". The does-context-help question (wmt23, ragtrans).
- `app-initial` — production's own initial-draft prompt and layout
  (`buildInitialDraftMessages` in `server/lib/translation.ts`: literary-translator
  system prompt that keeps names in pinyin, preceding/following context, no
  similar passages). Run on a few models on wmt23 only: it measures the prompt.
- `mt` — `@cf/meta/m2m100-1.2b`, the app's MT baseline (draft −1). No usage is
  reported for it, so its cost shows as 0.

Temperature 0, 1,024 completion tokens, thinking off (as in the other evals).
Outputs are cleaned of thinking blocks, code fences, a leading "Translation:"
label and wrapping quotes before scoring; the raw text is kept in the run file.

## Metrics

- **chrF++** (sacrebleu's `CHRF(word_order=2)`, reimplemented in `metrics.ts`
  over per-example statistics and checked against sacrebleu 2.6 in
  `metrics.test.ts`). The headline reference-based metric; pooled over examples,
  with a 95% bootstrap interval over examples.
- **COMET-22** (`Unbabel/wmt22-comet-da`, reference-based, per segment, mean) via
  `score.py`. The metric that tracks human judgement best; chrF++ rewards surface
  overlap with one reference.
- **BLEU** (sacrebleu, 13a) for comparability with published numbers only.
- **cost** in billed neurons ($0.011 / 1,000) per million source characters, and
  mean per-call latency (only meaningful on runs with no cache hits).

`compare` reports a paired bootstrap of the chrF++ and COMET deltas between two
cells on the same examples (replicates pooled), which cancels per-sentence
difficulty and is far tighter than two separate intervals. Treat a delta whose
interval spans 0 as a tie.

## Noise

Workers AI is not deterministic at temperature 0, but translation is far more
stable than extraction: 3 replicates of `flores basic` give chrF++ sd 0.08–0.13
and COMET sd ≤ 0.0005 for gemma, kimi, llama-3.3, glm-5.3-flash and deepseek.
Passage sampling dominates instead (single-cell 95% intervals are ±1 chrF++ on
FLORES, ±2.7 on WMT23), which is why `compare` (paired on the same examples)
is the tool for reading differences of 1–2 chrF++ or 0.002–0.005 COMET. Use
`--reps=N` anyway before acting on a small difference; the table and
`summary.json` carry the replicate spread on the base row. Rate-limited calls
(429 on the 20 rpm models) fail rather than cache, and a cell with failures
scores low: re-run it with `--force` and `EVAL_EXAMPLE_CONCURRENCY=1`, delete
its `.scores.json`, and `score` again.

## Findings (2026-11-19)

Single runs of the grid (replicate spread for the leaders is in the Noise
note below). COMET-22 is the metric to read; chrF++ follows it loosely.

**Basic translation (source only).** The top group is tight: on WMT23
sentences deepseek-v4.1-flash, glm-5.3-flash and gemma-4-26b all score
COMET 0.818–0.819, with gpt-oss-120b, nemotron-3, glm-4.7-flash, kimi-k2.6
and qwen3.8-27b at 0.815–0.817; on FLORES paragraphs kimi, glm-5.3-flash
and deepseek lead (0.857–0.858), nemotron and gemma follow (0.855–0.856).
Paired comparisons with 3 replicates on FLORES: glm-5.3-flash, kimi and
deepseek beat gemma by +0.002–0.003 COMET and +2 chrF++ (intervals clear of
0) and tie each other (glm-5.3-flash edges deepseek by 0.001); on WMT23
(single run) they all tie gemma. gpt-oss and mistral trail by 0.003–0.01
COMET. The previous production model, llama-3.3-70b, is mid-pack (0.8135 / 0.853): −0.004
COMET to gemma on WMT23 (borderline) and −0.001 on FLORES (3 reps, clear
of 0), though +1.3 chrF++ there.

| model (basic) | WMT23 COMET / chrF++ | FLORES COMET / chrF++ | $ / 1M src chars | mean s / call |
|---|---|---|---|---|
| deepseek-v4.1-flash | 0.819 / 51.7 | 0.857 / 62.1 | 1.0–1.4 | 14–24 (20 rpm) |
| glm-5.3-flash | 0.818 / 50.6 | 0.858 / 62.5 | 0.45–0.7 | 7–8 (20 rpm) |
| gemma-4-26b | 0.818 / 50.9 | 0.855 / 60.1 | 0.3–0.45 | 1–3.5 |
| kimi-k2.6 | 0.815 / 50.1 | 0.858 / 62.0 | 3.2–4.5 | 1–2 (20 rpm) |
| nemotron-3-120b | 0.817 / 49.2 | 0.856 / 60.7 | 1.5–2.2 | 1–4 |
| glm-4.7-flash | 0.816 / 49.6 | 0.852 / 59.3 | 0.3–0.4 | 3–4 |
| qwen3.8-27b | 0.815 / 50.1 | 0.854 / 59.0 | 2.4–3.4 | 3–5 |
| llama-3.3-70b (production until 2026-11-20) | 0.8135 / 51.0 | 0.853 / 61.4 | 1.75–2.5 | 1–2 |
| qwen3-30b-a3b | 0.810 / 49.4 | 0.853 / 59.3 | 0.26–0.35 | 0.4–0.8 |
| gpt-oss-120b | 0.817 / 48.9 | 0.849 / 58.6 | 1.0–2.0 | 2–4 |
| mistral-small-3.1 | 0.806 / 49.5 | 0.854 / 59.7 | 0.75–1.1 | 1.3–2.6 |
| m2m100 (MT baseline) | 0.772 / 45.4 | 0.818 / 53.6 | — | 4–5 |

**The MT baseline is far behind.** Every LLM beats m2m100 by 0.035–0.046
COMET and 5–7 chrF++ (paired intervals nowhere near 0). Draft −1 is not
a useful starting point for the LLM drafts.

**Context does not register on WMT23.** With 3 preceding + 2 following
same-document sentences, no model moves by more than noise on COMET
(all paired intervals span 0; glm-5.3-flash drops −0.005). chrF++ moves
at most +1.3 (qwen3-30b). Sentence-level news/review text is not where
context pays.

**RAGtrans is not informative, as suspected.** The retrieved document gives
+1 to +2 chrF++ and +0.001–0.005 COMET for most models — the lexical
(entity-rendering) effect the earlier pilot found, nothing more. Worse, its
references are English Wikipedia sentences that models have seen:
nemotron-3 reproduces the reference verbatim in 5 of 100 cases and
near-verbatim (>90% 8-gram overlap) in 15, which is why it "wins" there
(chrF++ 80.9 vs ≤77 for everyone else) while being ordinary on WMT23 and
FLORES. Treat the ragtrans column as contaminated.

**Production's prompt is fine.** `app-initial` (literary-translator system
prompt, pinyin names, preceding/following context) ties `basic` on every
model tested except glm-5.3-flash (−0.0065 COMET). The prompt is not what
limits draft quality.

**Recommendation.** For drafts and the agent's `translate` role, gemma-4-26b
is the efficient choice: statistically tied with the leaders on WMT23,
−0.003 COMET behind them on FLORES, 2–10× cheaper than every other
top-group model, on the free-tier rate limit, and 1–3 s per call. If quality
per call matters more than throughput (e.g. a user-requested retranslation),
glm-5.3-flash is the best of the 20-rpm models at a similar price;
deepseek-v4.1-flash matches it at 3× the cost and 14–24 s per call, kimi
at 8× the cost. Switching production drafts from llama-3.3-70b to gemma-4-26b
(done 2026-11-20, `TRANSLATION_MODEL` in `server/lib/translation.ts`) cuts cost ~6×
with no measurable loss (WMT23 Δ COMET +0.004, FLORES +0.002 in gemma's
favour).

**Not covered here.** Literary / web-novel prose (the app's actual content)
has no public zh→en reference set in this harness; FLORES paragraphs are
the closest proxy. A judge-based or human pairwise comparison on the app's
own chunks is the natural next step before changing the production model.
