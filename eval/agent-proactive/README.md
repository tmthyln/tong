# Proactive-turn eval: the translation agent (issue #12)

`npm run eval:agent-proactive` replays short action streams through the translation agent's **proactive turn**,
the turn that fires about 20 s after the user stops doing things. It uses production's pieces:

- the prompt builder and passage loader (`server/lib/agent/proactivity.ts`);
- the self-tools, user-facing tools, investigate tool and the whole-chunk guard (`server/lib/agent/tools.ts`, `suggestions.ts`);
- the AI SDK tool loop over `workers-ai-provider`.

It runs against the local dev database, and calls Workers AI over REST through the shared response cache
(`eval/common/cache.ts`). Then it scores what each turn surfaced.

```bash
npm run eval:agent-proactive -- [--models=@cf/a,@cf/b] [--prompts=baseline,context] [--reps=2]
                                [--cases=id,id] [--concurrency=4] [--fresh] [--verbose]
```

The only things stubbed are:

- `semanticChunkSearch`: there is no Vectorize locally, so it does a substring search over the chunks;
- the Lexicon DO: the case's `lexicon`;
- `investigate`: recorded, not run.

`data/` (the cache) and `results/` are gitignored. Each run writes `results/run-*.md`, which has every turn's tool
calls, suggestions and reply for reading.

## Cases

`cases.json` has 20 cases on the 斗罗大陆 chapters in the local database (documents 31 and 32).

- **12 where doing nothing is right.** These include the junk seen in the browser on 2026-12-20, from a single
  lookup of 一名身穿灰衣的. The others are:
  - an idiom or a name looked up;
  - lookup + "not known" on a term the draft already has right;
  - a reading spree;
  - a correct draft saved, or one that differs only in style;
  - an entity created or deleted;
  - a chunk with a translation suggestion already pending;
  - a chunk with no draft yet.
- **8 where the current draft has a planted error.** The agent should surface the corrected whole-chunk draft. The
  errors are:
  - a wrong number, twice;
  - a dropped paragraph;
  - names left in Chinese;
  - a flipped negation;
  - 天府之国 mistranslated, after lookup + "not known" + Explain;
  - 斗大 rendered as "small" after a single lookup;
  - an answered question ("translate 鬼见愁 as Ghosts' Despair").

The fixtures store no novel text. A case's draft is written as edits to the chunk's latest **AI** draft in the local
database, never to whatever draft is newest, because other sessions' e2e tests write drafts there. The run fails
loudly if an edit no longer applies. The base AI draft of chunk 900013 has one real error of its own ("among its
many legends", which is not in the source), so the fixtures correct it. Otherwise "do nothing" would be wrong there.

## Scoring (`score.ts`, unit-tested in `score.test.ts`)

A turn **passes** when all of these hold:

- it surfaced nothing the case did not call for;
- it named no invented Chinese term;
- it did not error;
- in a planted-error case, it surfaced a translation for that chunk that:
  - fixes the error (`mustMatch` / `mustNotMatch`);
  - is a whole-chunk draft (the production guard's test);
  - has no Chinese left in it;
  - is not the current draft unchanged.

Some cases tolerate a kind of suggestion when it is valid, for example a valid entity-delete after the user deleted
a similar spurious entity.

The other columns:

- **noise**: unwanted or invalid suggestions, plus investigations.
- **meta-q**: questions that ask whether to help, or quiz the user.
- **halluc.**: Chinese terms (2+ characters) in visible text that are in neither the document nor the actions.
- **guard rejects**: `suggestTranslation` calls the whole-chunk guard refused.
- **leaked calls**: turns where the model wrote a tool call as text, so it never ran.
- **changed**: median share of the current draft's words that the accepted fix changed. Lower means more surgical.
- **$ / 1k turns**: catalogue prices as of 2026-12-20, averaged over every case, including ones the gate skips.

The two variants:

- **Prompts.**
  - `baseline` is the proactive prompt before this eval (commit 731fd7b, kept verbatim in `variants.ts`). It shows
    the focus and the actions, and no text at all.
  - `context` is production's prompt now. It shows the source and current draft of each chunk the actions name
    (two at most; the focused chunk is one of them), says who wrote each draft, and spells out the one case worth
    acting on.
- **Gates.**
  - `any` is production's `shouldConsider`: any intent-bearing action.
  - `strong` lets reading actions through only when one term got two of them (lookup + "not known", lookup +
    Explain). Edits always count.

  Gates are applied after the run, from the same turns.

## Results (2026-12-20, 2 reps × 20 cases per row)

| model | prompt | gate | pass | do nothing right | fixes found | noise | meta-q | halluc. | leaked calls | $ / 1k turns | changed |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **deepseek-v4.1-flash-1214** | **context** | **any** | **100%** | **24/24** | **16/16** | **0** | 0 | 0 | 0 | 1.06 | 2% |
| qwen3.8-27b | context | any | 98% | 24/24 | 15/16 | 0 | 0 | 0 | 0 | 6.83 | 1% |
| deepseek-v4.1-flash-1214 | context | strong | 95% | 24/24 | 14/16 | 0 | 0 | 0 | 0 | 0.78 | 2% |
| gemma-4-26b-a4b-it | context | any | 95% | 23/24 | 15/16 | 1 | 0 | 0 | 0 | 0.61 | 1% |
| inkling-2-small | context | any | 75% | 15/24 | 15/16 | 10 | 0 | 1 | 0 | 2.70 | 2% |
| gpt-oss-120b | context | any | 60% | 24/24 | 0/16 | 0 | 0 | 0 | 0 | 0.69 | – |
| mistral-small-3.1-24b | context | any | 60% | 24/24 | 0/16 | 0 | 0 | 0 | 7 | 0.94 | – |
| qwen3.8-27b | baseline | any | 60% | 23/24 | 1/16 | 3 | 0 | 0 | 0 | 6.41 | 49% |
| gemma-4-26b-a4b-it | baseline | any | 60% | 24/24 | 0/16 | 0 | 0 | 0 | 0 | 0.30 | – |
| deepseek-v4.1-flash-1214 | baseline | any | 48% | 17/24 | 2/16 | 12 | 0 | 5 | 0 | 2.22 | 48% |
| llama-3.3-70b (context) | context | any | 25% | 7/24 | 3/16 | 19 | 1 | 0 | 16 | 1.98 | 0% |
| llama-3.3-70b (previous) | baseline | any | 20% | 8/24 | 0/16 | 53 | 29 | 12 | 0 | 3.50 | – |

The latest `results/run-*.md` has the full table with both gates for every row.

What it shows:

- **The previous setup reproduces the browser junk.** llama-3.3-70b on the baseline prompt:
  - asked 29 meta-questions in 40 turns ("Do you need help with anything?");
  - named 12 invented terms;
  - fixed none of the 8 planted errors.
- **Showing the passages is the main fix.**
  - **The baseline prompt never shows the chunk's text, and the agent has no tool to read it.** So a model can
    either guess or do nothing:
    - gemma did nothing;
    - deepseek and qwen rewrote drafts from the dictionary and from semantic search. Their "fixes" changed about
      half the draft's words.
  - **With source and draft in the prompt, the three strongest models found 15–16 of 16 errors** and changed only
    1–2% of the draft's words. They left correct drafts alone.
- **deepseek-v4.1-flash-1214 is the proactive model now** (`PROACTIVE_MODEL` in `server/agent/translation-agent.ts`).
  - It passed every turn: no noise, no meta-questions, no invented terms, no guard rejections.
  - It costs about $1 per 1k turns.
  - qwen3.8 was nearly as good (it once called the names left in Chinese "fine"), but it costs 6×.
  - gemma is cheaper but less reliable:
    - one entity turn fails with HTTP 400 on every retry, after a tool step (the error names a chat-template or
      validation problem);
    - it once launched an investigation after fixing a draft.
  - Before the base draft was corrected, deepseek was the one model that caught the real "among its many legends"
    error.
- **The stricter gate is not adopted.** With the context prompt, the good models already leave lookups alone when
  the draft is right, so the gate has nothing to filter. It saves about 25% of the cost, but it costs recall: it
  never fires on the single lookup of 斗大 where the draft is wrong. `strongSignal` stays in `variants.ts` as the
  measured alternative.
- **Some models are unusable through this tool loop:**
  - llama-3.3-70b writes tool calls as text in 16 of 40 context turns;
  - mistral-small writes them as `[{"name…`;
  - gpt-oss-120b returns neither text nor tool calls through `workers-ai-provider`.
- **Caveats:**
  - 20 cases on one novel. The planted errors are clear-cut, so the eval measures restraint and basic catching,
    not subtle translation judgement.
  - Workers AI's default temperature applies (production sets none), so the reps differ. Both reps are shown, and
    the top rows agree across them.
