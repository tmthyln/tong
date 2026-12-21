# Alignment gate eval

`npm run eval:alignment-gate` runs production's judge pass (`judgeClassification`, `shared/alignment/judgement.ts`) and the
agent's fix prompt (`server/lib/agent/alignment-followup.ts`) offline. It answers: of what the aligner claims about a draft,
how much of what reaches the user is real, and does the agent repair it?

```bash
npm run eval:alignment-gate -- [gate] [firstlook] [recover] [pairs] [tong] [fix] [--judge=glide|clef] [--no-first-look] [--models=@cf/a,@cf/b] [--n=24] [--verbose]
```

- `gate`: the 100 benchmark sentences (`shared/alignment/fixtures/classify-bench.json`) and 40 paragraphs
  (`fixtures/para-bench.json`, the research repo's `zhen_para_llm`) with the aligner's **own** links. An issue is right when it
  touches a gold mistranslation, omission or addition. Shown with and without the second pass.
- `firstlook`: the grouped first look at linked pairs (`shared/alignment/first-look.ts`) against the full question asked of every
  pair: flags it would lose, cost. Also on 110 German-English gold texts (`fixtures/deen-bench.json`) and on wrong words planted
  in the local chapters. `--no-first-look` runs the other parts without it.
- `recover`: the second pass (`shared/alignment/counterparts.ts`) on the same texts: gold links the aligner missed that it brings
  back, wrong ones it adds. *Grammar only* = gold calls the gap's words function words (片, 已), so the link hides no error.
  *Unlinked by hand* = one correct content pair per text has its links removed.
- `pairs`: the pairing question. Gold mistranslations must survive it; correct translations linked to the wrong words must not
  become mistranslations.
- `tong`: the stored alignments of the local chapters. How much is shown, and whether planted errors (a swapped word, a
  dropped phrase, a phrase left in Chinese) are confirmed. The dropped phrases' links are removed by hand, not re-aligned.
- `fix`: a planted, confirmed error goes through the agent's prompt. Fixed = the wrong word is gone or the dropped one is back
  in some form; the other words changed are counted.

Responses are cached in `data/` (gitignored).

## Results (2026-12-20)

| shown / precision / recall | sentences (53 gold errors) | paragraphs (27) |
|---|---|---|
| before the gate: rule-made gaps and checks | 155 / .25 | 214 / .12 |
| GLiDE, first pass only | 40 / .88 / .66 | 25 / .72 / .56 |
| GLiDE, both passes | 38 / .89 / .64 | 25 / .72 / .56 |
| clef (fallback), first pass only | 46 / .83 / .70 | 24 / .79 / .63 |
| clef, both passes | 45 / .82 / .68 | 23 / .83 / .63 |

### First look: all linked pairs of a passage in one request (2026-12-21)

Fastino counts a request's text once, then each question's own words (measured: 12 yes/no questions on a 1,800-token text = 2,535
tokens). So the passage and the definitions are sent once with one short 5-way question per pair; pairs with p(mistranslated)
≥ 0.05 go on to the full question, which alone can raise an issue. GLiDE only: not measured on clef.

| | linked pairs | asked again | flags of the full question, lost | tokens per pair |
|---|---|---|---|---|
| benchmark sentences | 795 | 3% | 9, 0 | 542 → 169 |
| benchmark paragraphs | 1160 | 1% | 5, 0 | 534 → 139 |
| German-English gold pairs (held out) | 2275 | 2% | 25, 0 | 546 → 141 |
| local chapters (74 passages; half unseen) | 6374 | 2% | 13, 0 | 552 → 126 |
| planted wrong words (held out) | 4342 | 6% | 107, 0 | |
| planted wrong phrases (held out) | 6373 | 10% | 352, 0 | |

End to end (`gate`, `recover`, `pairs`, `tong`) the results are the same with and without it: the same marks, precision and
recall; $0.00234 → $0.00087 per passage; 203 instead of 206 joined links. The *partial* type (blue, off by default) of a cleared
pair is the first look's own, uncalibrated: P/R .50/.42 against .45/.39 on the sentences, .23/.40 against .26/.44 on the
paragraphs, .61/.26 against .57/.39 on German.

Tried on the first pilot: a yes/no “same meaning when translated back?” question per pair sends 50% on at the same cutoff; both
questions per pair, 30%. Numbering the pairs inside the text changed nothing.

### Second pass: counterparts of unlinked words

| | GLiDE sentences | GLiDE paragraphs | clef sentences | clef paragraphs |
|---|---|---|---|---|
| pairs added: right / grammar only / wrong | 40 / 4 / 1 | 51 / 9 / 3 | 24 / 2 / 1 | 26 / 4 / 1 |
| unlinked spans with a gold counterpart, linked | 42/88 | 59/129 | 27/88 | 29/129 |
| content groups missed on both sides, linked | 6/9 | 8/9 | 6/9 | 6/9 |
| unlinked by hand, linked again | 98/99 | 40/40 | 92/99 | 35/40 |
| word links F1, before → after | .816 → .829 | .752 → .763 | .815 → .823 | .752 → .757 |

On the local chapters (43 passages, GLiDE) it links 80 pairs that were unlinked on both sides (天府 / Abundance, 说完 / With that)
and joins 115 spans to a linked neighbour; marks 24 → 22; $0.0021 → $0.0023 per passage. No gold there.

How it was chosen, on the sentences:

- One multiple-choice question per gap beats one question per candidate pair: ~200 tokens per gap against 450 (own pair question)
  and 1,100 (the research prompt), and more precise. At p ≥ 0.6, pairs with a linked neighbour were right 52% of the time with
  the own pair question and 70% with the research prompt.
- Naming the neighbour a linked candidate translates finds more of those; offering unlinked function words too (这件事 / it)
  finds more loose pairs. The 0.6 threshold is the other questions' and was not tuned.
- The paragraphs were held out for the question and threshold, but not for one rule. Raising every recovered pair judged a
  mistranslation took their precision from .72 to .64 (他 / Old Zhou, them / 幻灯片), so such a pair is now shown only in place of
  an omission or addition that would have been shown anyway.

### The rest

| pairs | shown as a mistranslation | kicked back | not flagged |
|---|---|---|---|
| gold mistranslations (23), GLiDE / clef | 19 / 19 | 0 / 1 | 4 / 3 |
| mis-linked correct words (100), GLiDE / clef | 0 / 0 | 75 / 57 | 25 / 43 |

Local chapters (43 passages, GLiDE, before the first look): 588 marks before, 22 now, 3 links kicked back, $0.0023 per passage. Planted errors
confirmed: swapped word 35/36, left in Chinese 42/43, dropped phrase 23/43 (24 without the second pass; many of the
missed ones can be read off the context, e.g. 解释道, 也就是说).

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
- The second pass can hide a real omission inside a longer gap: “quietly closed” is linked to 合上, so the missing “quietly” is no
  longer shown (1 of the 80 gold errors, 1 of 43 planted omissions). The judge calls the pair *partial*, as it does correct ones.
- About half of the unlinked spans with a gold counterpart stay unlinked (two thirds or more with clef).
