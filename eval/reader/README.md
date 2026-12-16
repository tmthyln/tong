# Reader eval: Define and Explain

`npm run eval:reader` runs the reader's selection popup as production does: Define
(`server/lib/dictionary/define.ts`) and Explain (`server/lib/agent/explain.ts`, with
the request built by `shared/dictionary/explain-request.ts`, as `DefinePopup.vue`
builds it). It uses the local dev database and Workers AI over REST, through the
shared response cache (`eval/common/cache.ts`). Nothing is reimplemented.

```bash
npm run eval:reader -- define  [--models=@cf/a,@cf/b] [--fresh]   # default: DEFINE_MODEL and its fallback
npm run eval:reader -- explain [--models=…] [--judges=…] [--fresh] [--limit=N]
```

`gold/cases.json` holds 34 selections. Each one is located by an `anchor`: a snippet
found in the local 斗罗大陆 chapters, or in the case's own `text` (news, colloquial,
slang, classical). `define` scores 23 of them against the expected word, reading and
sense, a split, or a gloss. `explain` uses the 21 cases that have reference notes
(`key`, `pitfalls`). Each case is resolved once by Define, then every candidate writes
the explanation from the production prompt. `data/` (cache) and `results/` are
gitignored. `results/explain-*.md` puts every explanation side by side for reading.

## Explain metrics

There are two judges from different families: `glm-5.3` and `gpt-oss-120b`. Both
are candidates too, so check the per-judge columns for self-preference. Each judge
scores an explanation 1–5 against the case's reference notes:

- **accuracy**: every claim about meaning, grammar and the text is right. A wrong
  meaning scores at most 2.
- **insight**: it goes beyond the gloss: which sense applies and why, the
  structure, the nuance.
- **clarity**: it is direct and compact (2–3 sentences), with no filler.

**overall** is the mean of the three. **wrong** counts the cases where either judge
gave accuracy ≤ 2. Cost uses catalogue prices (2026-12-15). Latencies are from
the first, live run, while other evals shared the account's rate limits, so
treat them as rough.

## Results (2026-12-16)

### Explain: 21 cases, 12 models

| model | overall | accuracy | insight | clarity | glm-5.3 | gpt-oss-120b | wrong | words | median s | $ / 1k |
|---|---|---|---|---|---|---|---|---|---|---|
| **deepseek-v4.1-flash-1214** | **4.71** | 4.71 | 4.79 | 4.62 | 4.62 | 4.79 | **0** | 66 | 3.4 | 0.33 |
| glm-5.3 | 4.66 | 4.74 | 4.83 | 4.40 | 4.52 | 4.79 | 1 | 83 | 1.7 | 1.60 |
| qwen3.8-27b | 4.64 | 4.71 | 4.55 | 4.67 | 4.35 | 4.94 | 1 | 56 | 2.1 | 0.57 |
| gemma-4-26b-a4b-it | 4.59 | 4.71 | 4.55 | 4.50 | 4.37 | 4.81 | 1 | 62 | 2.6 | 0.11 |
| inkling-2-small | 4.52 | 4.52 | 4.71 | 4.31 | 4.41 | 4.62 | 2 | 75 | 3.5 | 0.65 |
| gemma-sea-lion-v4-27b-it | 4.37 | 4.45 | 4.14 | 4.50 | 4.03 | 4.70 | 1 | 52 | 1.4 | 0.33 |
| mistral-small-3.1-24b | 4.34 | 4.55 | 4.00 | 4.48 | 4.02 | 4.67 | 1 | 55 | 1.8 | 0.38 |
| gpt-oss-120b | 4.14 | 4.05 | 4.24 | 4.07 | 3.77 | 4.46 | 5 | 71 | 2.5 | 0.42 |
| llama-4-scout-17b | 4.13 | 4.26 | 3.88 | 4.24 | 3.92 | 4.33 | 3 | 55 | 4.0 | 0.28 |
| llama-3.3-70b (previous) | 3.98 | 4.07 | 3.81 | 4.07 | 3.76 | 4.21 | 4 | 66 | 2.7 | 0.47 |
| gpt-oss-20b | 3.94 | 3.90 | 3.95 | 3.98 | 3.54 | 4.35 | 2 | 72 | 0.9 | 0.23 |
| glm-4.7-flash | 3.38 | 3.54 | 2.88 | 3.73 | 3.23 | 3.52 | 7 | 46 | 1.0 | 0.08 |

- **deepseek-v4.1-flash is the Explain model now**, with gemma-4-26b as the fallback.
  It scored best on the hard cases:
  - classical 说 = 悦 in 不亦说乎;
  - 斗大 "as big as a dipper";
  - 穷得叮当响 with the complement 的 = 得;
  - the 把 construction and why it is used here.

  Its first run lost two cases to 429s (the account's 20 rpm, shared with the other
  evals running at the time). In production, gemma answers when that happens.
- The top four are within 0.12. With 21 cases that is close to noise, so the choice
  also weighed the wrong answers (deepseek had none) and cost:
  - glm-5.3 costs 5× as much and writes the longest answers;
  - qwen3.8 costs 2× as much;
  - gemma is a third of the price, but it opens with filler that the system prompt
    forbids ("In this context, …").
- **llama-3.3-70b, the previous model, was clearly worse.** Examples:
  - 说 explained as "to say";
  - 两世为人 attributed to the wrong character;
  - 斗 called a measure word counting the character.

### Define: 23 cases, LLM step forced onto one model

| model | correct |
|---|---|
| deepseek-v4.1-flash-1017 | 22/23 |
| **deepseek-v4.1-flash-1214** | **22/23** |
| gemma-4-26b-a4b-it (fallback) | 18/23 |

Both deepseek snapshots miss only 市长 in 南京市长江大桥 (the classic segmentation
trap). Since the prompt started showing the segmenter's reading, both get 和尚 in
我和尚未见面 right. Gemma's misses:
- it doesn't believe two of the splits;
- it reads classical 说 as shuō;
- it picks 行 háng over 银行;
- it glosses 老大 instead of picking its entry.
