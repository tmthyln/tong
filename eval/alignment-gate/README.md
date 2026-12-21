# Alignment gate eval

`npm run eval:alignment-gate` runs production's judge pass (`judgeClassification`, `shared/alignment/judgement.ts`) and the
agent's fix prompt (`server/lib/agent/alignment-followup.ts`) offline. It answers: of what the aligner claims about a draft,
how much of what reaches the user is real, and does the agent repair it?

```bash
npm run eval:alignment-gate -- [gate] [pairs] [tong] [fix] [--judge=glide|clef] [--models=@cf/a,@cf/b] [--n=24] [--verbose]
```

- `gate`: the 100 benchmark pairs (`shared/alignment/fixtures/classify-bench.json`) with the aligner's **own** links. An issue is
  right when it touches a gold mistranslation, omission or addition.
- `pairs`: the pairing question. Gold mistranslations must survive it; correct translations linked to the wrong words must not
  become mistranslations.
- `tong`: the stored alignments of the local chapters. How much is shown, and whether planted errors (a swapped word, a
  dropped phrase, a phrase left in Chinese) are confirmed. The dropped phrases' links are removed by hand, not re-aligned.
- `fix`: a planted, confirmed error goes through the agent's prompt. Fixed = the wrong word is gone or the dropped one is back
  in some form; the other words changed are counted.

Responses are cached in `data/` (gitignored).

## Results (2026-12-20)

| | shown | precision | recall (53 gold errors) |
|---|---|---|---|
| before the gate: rule-made gaps and checks | 155 | .25 | |
| GLiDE | 40 | .88 | .66 |
| clef (fallback) | 46 | .83 | .70 |

| pairs | shown as a mistranslation | kicked back | not flagged |
|---|---|---|---|
| gold mistranslations (23), GLiDE / clef | 19 / 19 | 0 / 1 | 4 / 3 |
| mis-linked correct words (100), GLiDE / clef | 0 / 0 | 75 / 57 | 25 / 43 |

Local chapters (43 passages, GLiDE): 588 marks before, 24 now, 3 links kicked back, $0.0021 per passage. Planted errors
confirmed: swapped word 35/36, left in Chinese 42/43, dropped phrase 24/43 (many of the missed ones can be read off the
context, e.g. 解释道, 也就是说).

| fix model | output limit | usable reply | fixed | other words changed (max) |
|---|---|---|---|---|
| deepseek-v4.1-flash-1214 (used) | 3000 | 24/24 | 24/24 | 3 |
| llama-3.3-70b | 3000 | 24/24 | 24/24 | 81 |
| gemma-4-26b | 3000 | 18/24 | 18/24 | 3 |
| llama-3.3-70b, as it was | default (256) | 7/24 | 7/24 | 81 |

Known limits:

- Thresholds (`GAP_MIN_P`, `MISPAIRED_MIN_P` 0.6, `UNTRANSLATED_MIN_P` 0.8) were chosen on this data: benchmark gaps, 43 passages
  of one novel. The gap result holds on both benchmark halves; the other two have no held-out set.
- The judge sees no preferred translations, so a name rendered differently but correctly is not confirmed; a name replaced by a
  pronoun was called an error in about 12 of 20 constructed cases.
- A gap on both sides that is really one missed link (天府之 / of Abundance) is suppressed when each side's meaning is found in
  the other text, but the words are not linked to each other.
