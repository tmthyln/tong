# Entity identity as claims (incl. issue #29, IDENTITY relationships)

**Date:** 2026-12-16
**Builds on:** within-document coreference (`server/lib/coreference.ts`,
`server/lib/extraction/resolve.ts`), the coreference merge guard (fa908c4), scope
promotion (`server/lib/scope-promotion.ts`), relationship anchoring
(`server/lib/relationship-anchoring.ts`), the knowledge wiki
(`2026-12-14-knowledge-wiki-design.md`).
**Absorbs:** issue #29 (extract IDENTITY relationships). It answers that issue's
open choice between (a), (b) and (c) with "all three, each as a policy rule"
(§8).

Entity resolution today stores only its conclusion: `extracted_entity.parent_id`.
This design stores the *statements* that lead to a conclusion: who said that two
names are, or are not, the same thing, with what evidence and how confidently.
It then derives the resolved graph from those statements under an explicit
policy. Identity becomes something the system can explain, contest, correct and
recompute without losing anything.

## 1. Problem

What production showed on 2026-12-16, after reimporting 斗罗大陆 ch. 0–10 into scope 1:

- **Wrong merges.** Coreference put 118 of the 338 mentions of 大师 under the wrong
  person: all 64 in ch. 9 under 唐三, and 54 in ch. 4–5 under 老杰克. It also put
  12 mentions of 唐门 under 唐三 in ch. 1. 唐三's infobox said "Also called 大师,
  唐门". Re-running the model repeated every one of these. fa908c4 added a merge
  guard (type and scope checks) and the data was repaired. But the guard is a
  hand-coded veto, and nothing records it except a log line and a
  `merges_vetoed` count.
- **Disagreements nobody notices.** Relationship extraction said `唐三 MEMBER_OF
  唐门` four times while coreference said they were one entity. Lifted into the
  graph, that became a relationship from 唐三 to himself.
- **Identity squeezed into other edge types (#29).** With no edge type for it, the
  extractor wrote identity statements as other relationships: `小三 PART_OF 唐三`
  (from 「小三啊！…杰克爷爷再来接你」), `唐三 MEMBER_OF 小三` (twice), and
  `诺丁学院 PART_OF 诺丁初级魂师学院`. Here coreference was right and the
  relationships were noise. With an IDENTITY type they would have been
  evidence.

The structural causes:

1. **No record of how a decision was made.** `parent_id` is the whole record. It
   holds no source, model or prompt, no confidence, no evidence, no
   alternatives.
2. **Unstable identity.** Re-running coreference deletes and recreates document
   entities, and scope promotion re-mints scope entities. Anything attached to
   an entity id churns with it. The wiki re-binds pages by alias overlap
   (`wiki_page.entity_aliases_json`). A `preferred_translation` set on a
   document entity is lost on the next coreference run.
3. **Decisions per surface form, all at once.** Identical strings merge before
   the model sees them, and groups are made of forms. One wrong group therefore
   moves every mention of a form. Titles and roles (大师, 老师, 院长) are exactly
   the forms whose referent varies by mention.
4. **One-way merges.** Clusters are hard partitions, and nothing can say
   "these are *not* the same" so that a later run respects it. The user cannot
   correct anything without SQL.
5. **No place for evidence of identity stated in the text** (#29), for a
   nickname in one chapter and the full name in another, or for identities the
   story reveals later.

## 2. Principles

1. **Observations, claims and conclusions are separate.** Mentions (spans in
   chunks) are observations. Identity statements are claims. Entities and
   mention→entity assignments are conclusions computed from the claims.
2. **Every claim has a source and evidence.** Source means model, rule, user,
   agent, text or gold. Evidence means chunk ids and spans, or the rule's
   inputs.
3. **Claims are never deleted by a rerun, only superseded.** A new coreference
   run adds its claims and supersedes the previous run's claims from the same
   source. User claims are never superseded by machine runs.
4. **Negative claims are first-class.** "X is distinct from Y" is as storable as
   "X is Y". It constrains every later resolution.
5. **Entity ids are stable.** Re-resolution maps new clusters onto existing
   entities. Entities are tombstoned and forwarded, never silently recreated.
6. **The policy is simple and explicit:** ordered precedence plus constraints. No
   probabilistic inference engine. Anyone should be able to tell from the claims
   why two mentions ended up together.
7. **Suggestions, not silent edits, for anything the system is unsure of.** The
   same approve-a-suggestion pattern as the translation agent.

## 3. The model

```
mention     an extracted span in a chunk            (today's scope = 'chunk' rows)
form        (document, surface text)                the unit coreference reasons over
entity      a stable id in a registry               (kg_entity)
claim       a statement about mentions/forms/entities, with source + evidence
resolution  mention → entity, computed from claims by the policy (stored)
```

**Subjects and objects of claims** can be at three levels:

- `mention`, keyed by content: `chunk_id:start:end`, not the row id, because
  re-extraction recreates mention rows.
- `form`, keyed by `document_id|text`. This is the default level. One claim
  covers every mention of the form in that document.
- `entity`, a `kg_entity.id`.

A mention-level claim overrides a form-level claim for that one mention. This
lets 大师 be one teacher in general and somebody else in one sentence, without
moving all 64 mentions.

### 3.1 Claim kinds

| kind | meaning | typical sources |
|---|---|---|
| `same_as` | subject and object are the same entity | coreference model, exact-alias rule, IDENTITY extraction, user |
| `distinct_from` | subject and object are different entities | merge-guard rules, user, self-relationship evidence |
| `refers_to` | a mention or form refers to a given entity | user ("this mention is X"), linker |
| `has_label` | the entity's canonical name | coreference label, user |
| `has_type` | the entity's type | extraction majority, user |
| `is_entity` (polarity −1) | the form or mention names no entity (a false extraction) | user deleting an entity, translation agent's delete suggestion |

Two attributes change what a positive identity claim *does*:

- **`effect`: `merge` | `link`.**
  - `merge`: the subject and object are one referent. Their mentions go to one
    entity.
  - `link`: two entities the story treats as distinct are known to be the same
    (disguise, alias, revealed identity). Both entities stay, and a link
    between them is recorded and shown. This is #29's "merging would rewrite
    the earlier chapters" case.
- **`anchor`: where in the scope's reading order the claim becomes true.** This
  is a `(document sort position, chunk order)` pair, or null for "always". It is
  needed for reveals. It also enables a spoiler-safe view: the wiki and graph
  can ignore claims anchored after the chapter the reader has reached. That
  view is optional (phase 6), but the column is cheap and costly to add later.

### 3.2 Sources and precedence

| precedence | source | notes |
|---|---|---|
| 100 | `user:<id>` | corrections; never superseded by machine runs |
| 90 | `gold` | eval only; never in production |
| 70 | `text:identity` | IDENTITY extraction (#29), with an evidence span, above a confidence threshold set by measured precision |
| 60 | `rule:type` | the merge guard's `typeConflict`, as `distinct_from` |
| 50 | `rule:scope-separate`, `rule:exact-alias` | the guard's `scopeConflict` (as `distinct_from`); scope promotion's exact alias (as `same_as`) |
| 45 | `rule:self-relation` | a non-identity relationship between two forms (e.g. `MEMBER_OF`), as weak `distinct_from` |
| 40 | `model:<model>@<prompt version>` | coreference groups, as `same_as` |
| 30 | `model:<model>@link-v*` | the optional LLM linker in scope promotion |
| 20 | `agent:<name>` | proposals from the translation agent or wiki critic: inert until a user accepts them (accepting makes a `user` claim) |

Within the same precedence, `distinct_from` beats `same_as`. A
higher-precedence claim overrides a lower one in either direction. A user merge
overrides `rule:type`. An identity stated in the text overrides
`rule:scope-separate`, which removes the lock-in risk fa908c4 noted: a nickname
that stood alone in the first documents can no longer stay vetoed forever.

## 4. Schema

All new tables. `extracted_entity` is **not** rebuilt: rebuilding a parent table
in D1 cascade-deletes its children. `parent_id` stays, and the materializer
writes it.

```sql
-- Stable entity registry. Never deleted by re-resolution: tombstoned and forwarded.
CREATE TABLE kg_entity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  document_id INTEGER REFERENCES document (id) ON DELETE CASCADE, -- set only for entities of a scope-less document
  label TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  preferred_translation TEXT,            -- moved here from extracted_entity (phase 3)
  preferred_translation_by TEXT,
  preferred_translation_date TEXT,
  merged_into INTEGER REFERENCES kg_entity (id),  -- tombstone forward
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE kg_claim (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  document_id INTEGER REFERENCES document (id) ON DELETE CASCADE, -- the document the evidence is in (NULL for user/entity-level claims)
  kind TEXT NOT NULL,          -- same_as | distinct_from | refers_to | has_label | has_type | is_entity
  subj TEXT NOT NULL,          -- 'm:<chunk>:<start>:<end>' | 'f:<doc>|<text>' | 'e:<kg_entity id>'
  obj TEXT,                    -- same encoding; a literal for has_label / has_type
  effect TEXT,                 -- merge | link (positive identity claims only)
  polarity INTEGER NOT NULL DEFAULT 1,
  confidence REAL,
  source TEXT NOT NULL,        -- see §3.2
  precedence INTEGER NOT NULL, -- denormalised from source at write time
  run_id INTEGER REFERENCES document_enrichment_run (id) ON DELETE SET NULL,
  evidence_json TEXT,          -- [{chunkId, start, end}] or rule inputs
  anchor_doc_order INTEGER, anchor_chunk_order INTEGER,
  status TEXT NOT NULL DEFAULT 'active',  -- active | proposed | superseded | retracted | rejected
  superseded_by INTEGER REFERENCES kg_claim (id),
  created_by TEXT,             -- userId for user/agent claims
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_kg_claim_scope ON kg_claim (knowledge_scope_id, status);
CREATE INDEX idx_kg_claim_doc ON kg_claim (document_id, source, status);
CREATE INDEX idx_kg_claim_subj ON kg_claim (subj);
CREATE INDEX idx_kg_claim_obj ON kg_claim (obj);

-- The materialized resolution. One row per mention; read paths join this.
CREATE TABLE kg_mention_entity (
  mention_id INTEGER PRIMARY KEY REFERENCES extracted_entity (id) ON DELETE CASCADE,
  entity_id INTEGER NOT NULL REFERENCES kg_entity (id),
  decided_by INTEGER REFERENCES kg_claim (id) ON DELETE SET NULL, -- the claim that put it there
  contested INTEGER NOT NULL DEFAULT 0  -- a claim of lower precedence disagrees
);
CREATE INDEX idx_kg_mention_entity_entity ON kg_mention_entity (entity_id);

-- Link-effect identities between surviving entities (disguises, reveals).
CREATE TABLE kg_entity_link (
  a INTEGER NOT NULL REFERENCES kg_entity (id) ON DELETE CASCADE,
  b INTEGER NOT NULL REFERENCES kg_entity (id) ON DELETE CASCADE,
  claim_id INTEGER NOT NULL REFERENCES kg_claim (id) ON DELETE CASCADE,
  PRIMARY KEY (a, b)
);

-- Scopes whose claims changed since the last materialization.
CREATE TABLE kg_resolution_state (
  knowledge_scope_id INTEGER PRIMARY KEY REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  dirty_since TEXT,
  last_run_at TEXT,
  stats_json TEXT
);
```

**Why form keys and content keys.** Coreference reasons over forms, so a group of
three forms over 200 mentions costs a handful of claims, not hundreds. That
keeps the table small: production scope 1 (11 documents) has 3,495 mentions over 768 forms.
Mention keys made from `chunk_id:start:end` survive re-extraction as long as the
span is found again. A key whose span disappears just stops matching anything
(it shows as "orphaned" in diagnostics).

**Scope-less documents** get the same treatment, with a document-local resolution
(`kg_entity.document_id` set, `knowledge_scope_id` NULL).

## 5. Resolution policy (the materializer)

`resolveScope(env, scopeId)` is deterministic: it uses no LLM and makes no
random choices. It runs whenever a scope is dirty: after an ingest step, after a
claim is written, and lazily from the wiki sweep.

1. **Nodes.** One node per form in each of the scope's documents. A mention that
   has its own mention-level claim becomes its own node, split off its form.
2. **Edges and constraints.**
   - Active `same_as` claims with `effect = merge` become positive edges, with
     weight `(precedence, confidence)`.
   - `distinct_from` claims become constraints, with the same weight.
   - `refers_to` pins a node to an entity.
   - Claims whose `anchor` lies beyond a requested horizon are ignored. By
     default there is no horizon.
3. **Constrained union-find.** Sort positive edges by precedence, then
   confidence, both descending. Union two components unless a constraint
   between any of their members has precedence at least the edge's. Constraints
   between components are carried as sets, so the check is per component, not
   per pair. A constraint that was overridden by a higher edge, or an edge
   refused by a constraint, is recorded in the run stats. The affected mentions
   are marked `contested`, which feeds the review queue (§9.4).
4. **Two tiers, for compatibility.**
   - Within one document, components are what coreference produces: **document
     entities**.
   - Across documents, unions come only from cross-document claims (exact-alias
     rule, text identity, user). The "≥ 2 documents agree" rule for minting a
     scope entity is kept as a policy setting.
   - The result is written back as today's three-level `parent_id` shape, so
     every existing reader keeps working during the migration.
5. **Stable ids.**
   - Match new clusters to existing `kg_entity` rows by mention overlap: greedy,
     largest overlap first, Jaccard ≥ 0.5.
   - Clusters left unmatched mint a new entity.
   - An old entity left unmatched is tombstoned with `merged_into` set to the
     cluster that absorbed most of its mentions. Wiki pages, preferred
     translations and agent references then follow it.
6. **Labels and types.**
   - The label comes from the highest-precedence `has_label` claim, else the most
     frequent form.
   - The type comes from `has_type`, else the majority of the mentions'
     extracted types.
   - "Also called" lists only the forms joined by claims of precedence ≥ 40 that
     are not contested.
7. **Diff-only writes.**
   - Only changed `kg_mention_entity` and `parent_id` rows are written.
   - Each changed entity is reported, so the wiki sweep sees an identity change
     as a fact change.

**Cost.** Union-find over under 1k nodes with constraint sets takes
milliseconds. The D1 reads are two queries: claims and form/mention membership.
The writes are diff-only.

## 6. Producers

- **Coreference** (`resolveDocumentCoreference`) stops rewriting rows.
  - Each model group becomes `same_as` claims between its forms, with source
    `model:qwen3.8-27b@coref-v<N>`. A star from the labelled form is enough,
    since the policy takes the transitive closure.
  - The label becomes a `has_label` claim.
  - The run supersedes the previous run's `model:*@coref-*` claims for that
    document, then marks the scope dirty.
  - **The merge guard becomes claims instead of a veto.**
    - `typeConflict` and `scopeConflict` produce `distinct_from` claims with
      sources `rule:type` and `rule:scope-separate`. The evidence is the
      counts that `scopeConflict` already computes.
    - The guard's splitting logic (`splitConflicting`) moves into the
      materializer's constrained union-find.
    - `rule:scope-separate` is recomputed on each coreference run from the
      current state. It is never frozen, and a higher claim overrides it.
  - **Title-like forms** get mention-level resolution. Detection is a short list
    (大师, 老师, 院长, 先生, 公子, 大人, …) plus "a form under two or more
    entities in the scope". These forms are resolved per mention, *with
    context*, in a second small call. (Context was turned off for cost, and
    that was the right call for ordinary names; titles are where context pays.)
    The resulting claims are mention-level `refers_to` or `same_as`.
- **Scope promotion.** Exact-alias links become `same_as` claims (source
  `rule:exact-alias`) between document-level forms across documents. The LLM
  linker, when enabled, adds `model:*@link-*` claims. The ≥ 2-documents rule and
  the merging of same-name duplicates become materializer policy, not row
  surgery. `runScopePromotion` becomes "write link claims, then materialize".
- **Relationship evidence.** A non-identity relationship (e.g. `MEMBER_OF`)
  between two forms in the same document adds a weak `distinct_from` (source
  `rule:self-relation`, precedence 45). It is weak because extraction errors
  exist too: `小三 PART_OF 唐三` was an identity squeezed into another edge type.
  Once IDENTITY exists (§8), that case should mostly disappear.
- **IDENTITY extraction** (#29): §8.
- **Users and agents**: §9.

## 7. Consumers

- **Relationships** already attach to chunk mentions (`relationship-anchoring.ts`
  anchors once per chunk where head and tail co-occur). The wiki's
  `loadScopeGraph` already lifts them through mention → entity. With claims,
  lifting goes through `kg_mention_entity`, so re-resolution never rewrites a
  relationship. Document-scope and scope-scope relationship copies (rebuilt by
  coreference and promoted by scope promotion) become derivable. Removing them
  is a follow-up (§12), not part of this design's migration.
- **The knowledge graph view.**
  - Merged identities are invisible, as today.
  - `link` identities and `proposed` claims draw as dashed "same as" edges.
  - Contested assignments get a marker.
- **The wiki.**
  - Pages bind to `kg_entity.id`, following `merged_into` forwards. Alias
    re-binding stays only as a fallback for pages created before phase 3.
  - The infobox's "Also called" uses the confident aliases from §5.6.
  - A resolution change shows up in `changes.ts` as `ent:` and `appear:` changes
    (the mentions moved). Change propagation and reviews handle it as they do
    any other graph change. That is how the 唐三 and 大师 pages were revised
    after the repair on 2026-12-16.
  - Section fact keys don't need to change: they name entities by type and
    label, and lifted relationships use entity labels.
  - The verifier and critic can see contested identities. An agent can raise
    "唐三 also called 大师?" as a talk thread that carries a proposed
    `distinct_from`.
- **Reader annotations and preferred translations.**
  - `preferred_translation` moves to `kg_entity`, so it survives coreference
    reruns.
  - The reader's entity highlighting reads `kg_mention_entity`, or `parent_id`
    while the migration is under way.
- **The translation agent.** `suggestCreateEntity` and `suggestDeleteEntity` gain
  siblings: `suggestSameAs` and `suggestDistinct`. These write
  `proposed` claims, and resolving the suggestion accepts or rejects the claim.

## 8. IDENTITY relationships (issue #29)

1. **Taxonomy.**
   - Add `IDENTITY` to `edge_type` with `reverse_name = 'IDENTITY'` (symmetric)
     and a tight definition: "the text states, or strongly implies, that the two
     names refer to the same real-world entity: a courtesy name (字) or nickname
     introduced, 「人称…」, 「X 就是 Y」, a revealed disguise. Not kinship,
     titles held, roles, membership or similarity."
   - Add examples in `edge_type_example`: 此人姓劉名備，字玄德; 人称小三;
     原来他就是….
   - The migration inserts the row for existing installs, and the type is
     user-configurable in Settings like any other.
2. **Extraction.** IDENTITY is extracted in the same relationship pass, with its
   evidence span. Rows with `edge_type = 'IDENTITY'` are **routed to
   `kg_claim`**, not stored as `extracted_relationship`:
   - kind `same_as`, source `text:identity`, evidence = the chunk and span;
   - `anchor` = the chunk where it is stated;
   - `effect` per (3).
3. **The (a)/(b)/(c) question: all three, as policy rules.**
   - **(a) Shown, not used.** Every IDENTITY claim is drawn in the knowledge
     graph as a dashed "same as" edge, whatever the resolution did with it.
   - **(b) Within one document.** An IDENTITY claim with confidence above the
     measured threshold acts as `effect = merge`, precedence 70: a must-link for
     coreference. Below the threshold it is `proposed`.
   - **(c) Across documents.** An identity stated between entities that resolve
     to different scope entities becomes a `proposed` claim with `effect =
     link`. It is offered as a translation-agent suggestion ("Treat 小三 and 唐三
     as the same person?"). Accepting it writes a user claim, and the user picks
     *merge* (same referent, rewrite everywhere) or *link* (keep both: a
     disguise, or a reveal later in the story).
   - The nickname-across-chapters case usually needs none of this. One
     「人称小三」 inside a single document merges the forms there. The scope's
     exact-alias rule then links 小三 in other documents to the same entity.
4. **The knowledge graph UI** draws IDENTITY claims as dashed edges labelled
   "same as". Proposed ones are muted, with accept and reject actions.

**Done-when mapping for #29:**

| #29 asks | where it lands |
|---|---|
| taxonomy (migration and settings) | phase 4 (§11) |
| extraction with measured precision and recall | phase 4 + §10 |
| the resolution choice, implemented or explicitly deferred | §8.3: (a) and (b) in phase 4; (c) in phase 5, using the suggestion UI |

## 9. Corrections and review

1. **Entity actions** (entity summary popup, knowledge graph, wiki infobox):
   - *Not the same as…*: a `distinct_from` between forms or entities.
   - *Same as…*: `same_as`, with a merge or link choice.
   - *This mention is…*: a mention-level `refers_to`.
   - *Rename* and *retype*: `has_label` and `has_type`.
   - All of these are `user:<id>` claims, written and then materialized at once.
2. **Undo** retracts the claim (`status = 'retracted'`) and rematerializes. The
   history of claims is the audit trail.
3. **Claim inspector** ("Why is 大师 here?"): lists the claims behind an
   assignment, with source, evidence passage and precedence. It works like the
   wiki's evidence panel.
4. **Review queue**: contested assignments and proposed claims, per scope. It
   reuses the wiki review pattern: readable change lines and evidence chunks,
   with accept and reject.

## 10. Evaluation

- **Resolution e2e (`eval/resolution`).** Express the gold data as `gold`
  claims, so the materializer can be tested against it directly.
  - Phase 1 acceptance: materializing legacy claims reproduces today's
    `parent_id` exactly.
  - Phase 2 acceptance: F1 unchanged versus fa908c4: douluo 0.989; sanguo 0.890,
    and 0.891 ± 0.002 over 3 runs.
  - Report precision per claim source. Each source's confidence is then
    measured, not assumed.
- **IDENTITY extraction (`eval/extraction`).** Add IDENTITY gold for 三國演義 ch.
  1–8 (courtesy names introduced in the text, sobriquets) and for 斗罗大陆 ch.
  0–10 (小三, 诺丁学院 = 诺丁初级魂师学院).
  - Measure precision first, with `--reps` (relationship-extraction noise is
    sd ≈ 0.05).
  - The precision measured here sets the threshold for option (b).
  - Under (b), check that resolution F1 goes up, or at least not down.
- **Title-like forms.** A small gold set of per-mention referents for 大师 and 老师
  in douluo ch. 0–10. Compare per-mention resolution with context against
  form-level resolution without it.
- **Regression fixtures.** The four production cases from 2026-12-16 (ch. 1, 4,
  5, 9), plus the 小三 must-merge, as unit tests on the materializer.

## 11. Migration phases

Each phase is shippable on its own, verified with vitest and the evals, and
committed separately.

1. **Claims in shadow mode.**
   - Migration: the tables in §4.
   - Backfill `legacy` claims from the current `parent_id`. Write the
     materializer, with diffing only (no writes).
   - Acceptance: shadow materialization equals `parent_id` on local scope 7 and a
     copy of production scope 1.
   - *No behaviour change.*
2. **Producers write claims; the materializer writes `parent_id`.**
   - Coreference, the merge guard and scope promotion emit claims. The
     materializer becomes the only writer of `parent_id`. Add stable
     `kg_entity` ids and tombstones.
   - `recoreference` and `run-promotion` keep their routes, and their meaning
     becomes "re-emit claims, then materialize".
   - Acceptance: resolution eval unchanged, and the 2026-12-16 fixtures pass.
3. **Consumers move to stable ids.**
   - Wiki pages bind to `kg_entity`. `preferred_translation` moves; copy the
     current values. Reader annotations read `kg_mention_entity`.
   - Alias re-binding stays as a fallback.
4. **IDENTITY (#29).**
   - Taxonomy migration, prompt and routing into claims; (a) and (b).
   - The precision eval sets the threshold.
5. **Corrections, proposals and review.**
   - Entity actions, the claim inspector, the review queue.
   - Agent `suggestSameAs` and `suggestDistinct`; #29 (c).
6. **Optional: reading horizon.**
   - Anchors become a spoiler-safe view: the wiki and graph as of the chapter
     the reader has reached.

Production rollout per phase:
- Read every pending migration (all are additive by design).
- Take a time-travel bookmark.
- Deploy from a clean worktree.
- Run `resolveScope` once per scope. In phase 2 this is followed by a wiki sweep,
  which turns any identity changes into reviews.

## 12. Risks and open questions

- **Read paths during migration.** Until phase 3, `parent_id` is a derived copy.
  Code that writes `parent_id` directly bypasses the claims and is overwritten
  by the next materialization. The writers, which are the phase 2 checklist:
  - `coreference.ts`;
  - `scope-promotion.ts` (linking, duplicate merge, relinking);
  - the ingest workflow's retroactive step (`ingest-document.ts`, which promotes
    a chunk mention to a new document entity);
  - `lib/agent/entities.ts`. Creating an entity becomes a `refers_to` claim to a
    new `kg_entity`. Deleting an entity, which today deletes the root and its
    children, becomes a retraction plus a negative `is_entity` user claim on its forms.
- **Claims about mentions that vanish.** Re-extraction can move or drop spans.
  Orphaned mention-level claims are kept, flagged in diagnostics, and offered
  for re-anchoring only if they are user claims.
- **Precedence is a judgment.** The table in §3.2 is a starting point. Per-source
  precision from §10 should revise it. Revising it only changes resolution,
  never data.
- **Determinism versus model churn.** A coreference rerun with a different model
  supersedes the old model's claims. Rules and user claims are unaffected, so
  user corrections survive model swaps. Workers AI retires models routinely:
  deepseek-v4.1-flash-1017 goes on 2026-12-28.
- **The `link` effect is new for every consumer.** Should a wiki page for a
  disguised identity mention the reveal? Proposed: yes, as its own section
  anchored at the reveal, and hidden in a horizon view (phase 6).
- **Size.** Form-level claims keep this to roughly forms × runs. Superseded
  claims can be compacted after N runs: keep the latest, and every user claim.
- **Follow-up, not in scope:** derive document- and scope-level relationships
  from chunk relationships plus resolution, instead of storing promoted copies.
  The wiki already does this lifting, and the knowledge graph view would follow.
