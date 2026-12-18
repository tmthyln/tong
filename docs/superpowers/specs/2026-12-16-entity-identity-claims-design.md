# Entity identity: user decisions and IDENTITY now, claims later

**Date:** 2026-12-16, revised 2026-12-17 after two adversarial reviews (semantics; feasibility)
**Builds on:**
- within-document coreference (`server/lib/coreference.ts`, `server/lib/extraction/resolve.ts`)
- the coreference merge guard (fa908c4)
- scope promotion (`server/lib/scope-promotion.ts`)
- relationship extraction and anchoring
- the knowledge wiki (`2026-12-14-knowledge-wiki-design.md`)

**Absorbs:** issue #29 (extract IDENTITY relationships).

The spec has two parts:

- **Part 1 (build now)** delivers what the observed problems need:
  - user decisions about identity that persist and are honoured by every rerun;
  - preferred translations that survive reruns;
  - #29.

  It adds no second id system and no new writer of entity structure. Coreference
  and scope promotion stay the only writers, and they now take decisions as
  input. Part 1's decision rows are designed to be Part 2's user-claim layer,
  unchanged.
- **Part 2 (deferred, gated)** is the full claims model: machine claims with
  provenance, a materializer, stable entity ids and narrative refutation. It is
  rewritten with the reviewers' fixes. Build it only when one of the triggers in
  §10 shows up in real use.

## 1. Problem

What production showed on 2026-12-16, after reimporting 斗罗大陆 ch. 0–10 into scope 1:

- **Wrong merges.** Coreference put 118 of the 338 mentions of 大师 under the
  wrong person (64 under 唐三 in ch. 9, 54 under 老杰克 in ch. 4–5). It also put
  12 mentions of 唐门 under 唐三 in ch. 1. Re-running the model repeated every one
  of these. fa908c4 added a veto: a type check plus a scope check.
- **No way to correct anything.** Fixing those merges took SQL and a local
  script. Nothing records a correction, so the next rerun can undo it.
- **Work lost on reruns.** `preferred_translation` lives on entity rows, which
  coreference deletes and recreates.
- **Identity squeezed into other edge types (#29).** With no edge type for it,
  the extractor wrote identity statements as other relationships:
  - `小三 PART_OF 唐三` (from 「小三啊！…杰克爷爷再来接你」)
  - `唐三 MEMBER_OF 小三` (twice)
  - `诺丁学院 PART_OF 诺丁初级魂师学院`

Structural causes:

- Resolution stores only its conclusion (`parent_id`): no source, evidence or
  alternatives.
- Merges are one-way.
- Decisions are made per surface form.
- Entity ids churn.

Part 1 fixes the parts that hurt today. Part 2 fixes the rest if needed.

---

# Part 1: user decisions, stable preferences, IDENTITY

## 2. Principles

1. **Users decide, machines propose.** A user decision beats every machine
   output. A machine output that contradicts a decision is suppressed, and it is
   flagged only if it brings evidence the user hasn't seen.
2. **Decisions are keyed by meaning, not row ids.** That means scope + surface
   text + type, and for a single mention a text quote. Decisions then survive
   rerunning coreference, re-extraction, re-chunking and reimporting a document,
   as was done on 2026-12-16.
3. **Rejecting is not denying.** "Don't suggest this again" and "these are
   different" are different records.
4. **Applying a decision makes no model call.** Each coreference run stores the
   model's raw groups. Applying decisions replays those groups through the
   guard and the decisions, deterministically.
5. **Additive storage only.** New tables and `ADD COLUMN`; no table rebuilds (a
   rebuild in D1 cascade-deletes the table's children).

## 3. Schema

```sql
-- A user's decision about identity. Text-keyed, so it survives reruns and reimports.
CREATE TABLE entity_decision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  document_id INTEGER REFERENCES document (id) ON DELETE CASCADE,
    -- exactly one of the two: scope for documents in a scope; document for scope-less documents
  kind TEXT NOT NULL,        -- same | distinct | not_entity | mention_is
  text_a TEXT NOT NULL,
  type_a TEXT,               -- NULL = any type
  text_b TEXT,               -- NULL for not_entity
  type_b TEXT,
  quote_json TEXT,           -- mention_is only: {"prefix","exact","suffix"} (±20 chars), like a TextQuoteSelector
  effect TEXT,               -- same only: 'merge' (Part 1); 'link' reserved for Part 2
  signature TEXT NOT NULL,   -- see §3.1
  decided_on_json TEXT,      -- evidence the user saw when deciding (§4.3)
  user_id TEXT NOT NULL,
  superseded_by INTEGER REFERENCES entity_decision (id) ON DELETE SET NULL,
  retracted_at TEXT,         -- undo
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_entity_decision_scope ON entity_decision (knowledge_scope_id, signature);
CREATE INDEX idx_entity_decision_doc ON entity_decision (document_id, signature);

-- Machine proposals (agent, IDENTITY across scope entities) and the user's verdict on them.
CREATE TABLE entity_proposal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  document_id INTEGER REFERENCES document (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,        -- same | distinct | not_entity
  text_a TEXT NOT NULL, type_a TEXT, text_b TEXT, type_b TEXT,
  signature TEXT NOT NULL,
  source TEXT NOT NULL,      -- agent:translation | text:identity | rule:…
  evidence_json TEXT NOT NULL,   -- [{documentId, chunkId, quote}]
  evidence_hash TEXT NOT NULL,   -- hash of the normalised evidence set
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | rejected | moot
  decided_by TEXT, decided_at TEXT,
  decision_id INTEGER REFERENCES entity_decision (id) ON DELETE SET NULL,  -- set when accepted
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_entity_proposal_scope ON entity_proposal (knowledge_scope_id, status);
CREATE INDEX idx_entity_proposal_sig ON entity_proposal (signature, status);

-- Preferred translations keyed by meaning, not by entity row.
CREATE TABLE entity_preference (
  knowledge_scope_id INTEGER REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  document_id INTEGER REFERENCES document (id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  label TEXT NOT NULL,
  preferred_translation TEXT NOT NULL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  UNIQUE (knowledge_scope_id, document_id, entity_type, label)
);

-- The coreference model's raw output, so decisions can be applied without calling the model again.
ALTER TABLE document_enrichment_run ADD COLUMN output_json TEXT;
  -- coreference runs: {"forms":[{text,type,count}], "groups":[{texts:[…], label}]}  (texts, not row ids)

-- Per-scope writer lease (§9): taken with INSERT … ON CONFLICT DO UPDATE … WHERE expires_at < now,
-- checking changes() = 1; released by deleting the row; expires so a crashed holder can't block forever.
CREATE TABLE scope_lease (
  knowledge_scope_id INTEGER PRIMARY KEY REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
```

Every step that writes these tables is idempotent under workflow retries
(`LLM_STEP_RETRIES`): decisions and proposals are looked up by signature (and
evidence hash) before inserting, and a supersede and its insert go in one
`DB.batch`.

Constraints and lifecycle:

- **Scope or document, exactly one.** Checked in code, since D1 can't add a
  CHECK by `ALTER`.
- **Moving a scope-less document into a scope** (`library.ts` scope assignment)
  re-homes its document-keyed decisions and preferences to the scope, unless the
  scope already has a decision with the same signature. In that case the scope's
  decision wins and the document's is marked superseded.
- **Deleting a scope deletes its decisions,** which is intended. Detaching a
  document from a scope keeps the scope's decisions.

### 3.1 Signatures, supersession and disagreement

- **Signature:**
  - `same` and `distinct`: `pair:` + the two `(text, type)` keys, sorted.
    They share a signature on purpose, so a later `distinct` supersedes an
    earlier `same` between the same names.
  - `not_entity`: `ent:` + the `(text, type)` key.
  - `mention_is`: `mention:` + the quote hash.
- **Within one user,** writing a decision supersedes that user's earlier active
  decision with the same signature. A user who says same, then distinct, then
  same again ends with "same". (Under the first draft the stale "distinct"
  would have won forever.)
- **Between users** (alice and bob both exist), the most recent active decision
  for a signature applies. The other stays active but overridden. The decisions
  list (§5) shows the disagreement, and it is never resolved silently.
- **Undo** sets `retracted_at`. The decision it superseded, if that one is not
  retracted, applies again. This is a stack per user.

### 3.2 Which decisions apply to a document

- For a document in scope S: S's active decisions, plus any document-keyed
  decisions left over from before it joined S (§3).
- A `(text, type NULL)` key matches the text under any type.
- `mention_is` applies where its quote is found in the document's chunks. The
  match is exact on `exact`. When `exact` occurs more than once in the
  document, the first occurrence whose prefix and suffix match wins. A quote
  matching nowhere is reported as orphaned in the decisions list, never
  dropped.

## 4. Applying decisions

### 4.1 Coreference (`resolveDocumentCoreference`, `resolveCoreference`)

The model call is unchanged, and its groups are stored as texts in
`output_json`. Post-processing becomes a pure function, `applyCoref(forms,
modelGroups, guard, decisions)`:

1. **`not_entity`.** Matching forms are excluded from coreference. Their mentions
   are deleted after extraction, as entity deletion does today. Future
   extraction runs drop them in the persist-entities step, so the decision stays
   in force.
2. **Cannot-link.**
   - `distinct` decisions join `typeConflict` and `scopeConflict` in the hook
     (`combineConflicts`) that splits a model group.
   - **Order matters:** a user `same` between two forms disables the guard's
     veto for that pair. A user's `same` beats the guard, and a user's
     `distinct` beats the model.
3. **Must-link post-pass.** After the split, forms joined by `same` decisions are
   unioned. Their label is the label of the larger part.
4. **`mention_is`.** The matched mention is moved to the document entity that
   holds the target text. If no such entity exists in this document, one is
   created with the target as its label.
5. **Vetoes and overrides** are counted in the run's `result_summary_json`, as
   the guard's are today.

Applying a new decision to existing documents means that, for each affected
document, the stored `output_json` is replayed through `applyCoref`. The
document entities and the document-level relationship copies are rewritten
the way the `recoreference` route does today (`rebuildDocumentScopeRelationships`),
and promotion follows. That costs no model call. A document whose run predates
`output_json` falls back to `recoreference` (one model call) the first time.

Affected documents: those with a mention of either text, for `same`,
`distinct` and `not_entity`; those with a quote match, for `mention_is`.

### 4.2 Scope promotion

- **Filter.** `exactAliasMatch` drops any knowledge-base candidate that a
  `distinct` decision separates from the query. Each pair is checked across
  their whole alias sets.
- **Forced link.** A `same` decision between a query alias and a candidate's
  alias links them even when the match is ambiguous (several hits) or the types
  differ. Duplicate scope entities joined by a decision are merged by the
  existing `mergeDuplicateScopeEntities` path.
- **No pairwise transitivity.** Linking stays the current set-level rule, which
  links only on an unambiguous match against the whole knowledge base, plus
  decisions. Pairwise alias edges with transitive closure, which would merge
  王允 and 王朗 through the shared 王, are not introduced.

### 4.3 Contested decisions: new evidence vs evidence already seen

`decided_on_json` records what the UI showed when the user decided:
- the coreference groups and scope entities involving the two texts, as
  `(text, type, entity label, mention count)` tuples;
- the evidence hashes of any IDENTITY relationships or proposals on screen.

A machine output that contradicts an active decision never overrides it.
Examples: the model groups two forms the user said are distinct, or an IDENTITY
relationship joins them. It is **contested** only when its evidence hash is
not in `decided_on_json`. A contested decision shows a marker and the new
evidence. The user can confirm the decision, which adds the hash so the marker
clears, or change it. Evidence the user already saw never reopens a question.

### 4.4 Proposals

- **Who creates them:**
  - the translation agent (`suggestSameAs` / `suggestDistinct` /
    `suggestNotEntity`, siblings of today's entity suggestions);
  - IDENTITY across scope entities (§6.3).
- **Before creating one,** the creator looks up the signature:
  - An active decision with the same signature: the proposal is not created if
    it agrees, and it is created only as contesting evidence (§4.3) if it
    disagrees.
  - A rejected proposal with the same signature **and the same
    `evidence_hash`**: not created.
  - The same signature with a new evidence hash comes back as a new proposal.
    Rejecting means "not on this evidence".
- **Accept** writes an `entity_decision` and links it from `decision_id`.
- **Reject** records the verdict and adds no decision and no constraint.
- **Moot:** a proposal whose signature gets a decision some other way.

## 5. UI

- **Entity actions:**
  - *Places:* the reader's entity popup, the knowledge graph node panel, and the
    "Also called" chips on a wiki infobox.
  - *Not the same as X:* on an alias chip → `distinct` between the alias and
    the label.
  - *Same as…:* opens an entity search → `same`.
  - *This mention is…:* on a mention in reader mode → `mention_is` with the
    mention's quote.
  - *Not an entity* replaces *Delete* → `not_entity`. The current delete
    behaviour remains, as its effect.
  - Each action shows what will change ("moves 64 mentions in 1 document"),
    computed by a dry-run of `applyCoref`.
- **Decisions list per scope** (Settings → knowledge scope, linked from the wiki
  index):
  - every active decision with who and when, undo, contested markers with the
    new evidence, disagreements between users, and orphaned quotes;
  - pending proposals with accept and reject.
- **The translation agent** routes proposals through its suggestion inbox. The
  inbox's resolve action calls accept or reject.

## 6. IDENTITY relationships (issue #29)

### 6.1 Taxonomy

- Insert into `edge_type` (versioned since migration 0017; names are immutable
  across versions): `name = 'IDENTITY'`, `reverse_name = 'IDENTITY'`
  (symmetric), `version = 1`, `is_current = 1`.
- **Definition:** "The text states, or strongly implies, that the two names refer
  to the same real-world entity. Examples: a courtesy name (字) or nickname
  introduced, 「人称…」, 「X 就是 Y」, a revealed disguise. Not kinship, titles
  held, roles, membership or similarity."
- **`examples_json`:** 此人姓劉名備，字玄德; 人称小三; 原来他就是….
- **Reserved:** Settings may edit its definition (as a new version) and turn it
  off for extraction, but may not delete or rename it. Code routes by the
  name, which is safe because names never change.

### 6.2 Extraction and (a): shown, not used

- IDENTITY is extracted in the same relationship pass and stored as an ordinary
  `extracted_relationship`.
- Its `explanation` is the model's evidence quote (`relationEvidence`).
  Extraction produces **no confidence score**, so nothing below claims to use
  one.
- The knowledge graph draws IDENTITY edges dashed, labelled "same as".
- (a) ships first and works without (b) or (c).

### 6.3 (b) within a document and (c) across documents

**(b) Within a document: an identity merge pass.**

Coreference runs before relationship extraction, so the merge has to be a
separate pass. A new step, `identity-merge`, runs after `persist-relationships`.
It merges two document entities joined by an IDENTITY relationship in the same
document when all of these hold:
- **(i)** both names occur in the evidence quote;
- **(ii)** the gate chosen by the evaluation in §7 passes, e.g. the quote
  matches identity patterns (字, 号, 人称, 又名, 本名, 化名, 就是, 便是, 乃是,
  原来…是) or no pattern is needed;
- **(iii)** no user `distinct` decision separates them;
- **(iv)** the guard's type check doesn't object.

The merge re-points mentions, as `mergeDuplicateScopeEntities` does, then
rebuilds the document-level relationship copies. Merges are counted in the run
summary.

(b) is **turned on only if the measured precision of gated IDENTITY reaches
0.9.** Until then the step runs in report-only mode and logs what it would have
merged.

**(c) Across documents: a proposal.**

An IDENTITY relationship always sits inside one document. The cross-document
case arises when the two names resolve to **different scope entities**. For
example, 小三 has its own scope entity from chapters where 唐三 never appears.
That yields an `entity_proposal` (`same`, source `text:identity`, evidence = the
quote), which goes to the translation agent's inbox and the decisions list.
Accepting it writes a `same` decision. Promotion then merges the scope entities.

**Relationship self-loops** like `小三 PART_OF 唐三` are not used as evidence.
Both reviewers showed they are too noisy (relationship-extraction sd ≈ 0.05).
With IDENTITY available, they should mostly disappear.

## 7. Evaluation (Part 1)

- **Unit tests,** node:sqlite with real SQL:
  - `applyCoref` rules: `distinct` beats the model, `same` beats the guard,
    `not_entity`, `mention_is`;
  - replay determinism: stored groups plus the same decisions give the same
    entities;
  - signature supersession, disagreement between users, undo;
  - proposal suppression by evidence hash;
  - contested-only-on-new-evidence;
  - the promotion filter and forced link;
  - re-homing a scope-less document;
  - the 2026-12-16 production cases (ch. 1, 4, 5, 9) and the 小三 must-merge, as
    fixtures.
- **Resolution e2e (`eval/resolution`):** F1 must not change with zero decisions.
  The fa908c4 baseline is douluo 0.989; sanguo 0.890, and 0.891 ± 0.002 over 3
  runs.
- **IDENTITY gold, built first.**
  - `eval/extraction` has douluo-silver (12 windows) and `lit`, and no 三國演義
    gold. Annotate IDENTITY for 斗罗大陆 ch. 0–10 and 三國演義 ch. 1–8: courtesy
    names introduced in the text, sobriquets, and the 小三 and 诺丁学院 cases.
  - Positives will number in the tens, so precision is reported with a
    bootstrap interval and `--reps` (relationship-extraction sd ≈ 0.05).
  - (b) goes live only when the lower bound reaches 0.85 and the point estimate
    0.9, with and without the pattern gate. Otherwise (b) stays report-only and
    the spec records it as deferred, which #29 explicitly allows.
- **Under (b),** resolution F1 must not drop.

## 8. Phases (Part 1)

Each phase is tested, verified and committed separately. Production rollout per
phase:
- read every pending migration (all are additive);
- take a time-travel bookmark;
- deploy from a clean worktree.

1. **Preferred translations by meaning.**
   - `entity_preference`; a migration copying the existing non-null values
     keyed by the entity's scope or document, type and label.
   - Writes go through `PATCH /entity/:id/preferred-translation` (`knowledge.ts`).
   - Readers use the table, falling back to the row: `knowledge.ts`,
     `library.ts` reader annotations, `alignment-store.ts`, the wiki
     `graph.ts` and `lib/agent/entities.ts`.
   - Removes the copy-preferences-on-merge code in `mergeDuplicateScopeEntities`.
2. **Decisions engine, API only.**
   - `entity_decision`, `output_json`, `applyCoref`, the promotion filter and
     forced link, and replay.
   - Routes: `POST/GET /api/knowledge-scope/:id/decisions`,
     `POST /api/entity-decision/:id/undo`, and a dry-run.
   - Entity creation and deletion in `lib/agent/entities.ts` and the routes
     write `not_entity` or apply directly.
3. **Decisions UI.** Entity actions and the decisions list (§5).
4. **IDENTITY (a) and the gold set.** Taxonomy migration, extraction, dashed
   edges, gold annotation and the precision report.
5. **Proposals, (c) and (b).** `entity_proposal`, agent suggestions, the
   cross-document IDENTITY proposal, and the `identity-merge` step (report-only
   until §7 passes).

## 9. Known limits of Part 1

- **Two different entities with the same name** (two people called 王) can't be
  told apart. Text-keyed decisions can't express it, and the wiki's
  `loadScopeGraph` unions same-type, same-label entities anyway. `mention_is`
  can move a single mention to a differently labelled entity. A real fix needs
  Part 2's entity identity.
- **Refutation means a user correction plus a rerun.** A reasonable machine
  conclusion that new evidence refutes simply changes on the next run, because
  machine output isn't stored as claims. The exception is a user decision,
  which persists, is contested only by new evidence (§4.3), and is never
  silently overridden. A story revealing something (mistaken identity, a
  disguise, a character lying) has no representation beyond a user decision.
  That is Part 2.
- **The machine side still feeds on itself.** The guard's `scopeConflict` and
  promotion's exact-alias match read the current resolution, so a wrong machine
  merge can still lock itself in until a user decides. Decisions break the loop
  for the pair they name. Part 2 removes it (§11.1).
- **No per-mention title resolver.** The first draft's second model call, which
  resolves title-like forms (大师, 老师, 院长) per mention with context, is
  dropped from Part 1. The guard caught all four production cases, and
  `mention_is` fixes individual mentions. Revisit if title errors recur after
  fa908c4, measured on a per-mention gold set for 大师 and 老师 in douluo ch.
  0–10.
- **Entity ids still churn.** The wiki keeps re-binding by alias, and the
  stub-page URLs (`/wiki/:scopeId/entity/:entityId`) can go stale. The stub
  falls back to label and type today.
- **Concurrent writers.** Applying decisions runs the same writes as
  `recoreference` and `run-promotion`. It inherits their race with ingests
  running at the same time in the same scope; production saw missed scope
  relationships from concurrent ingests. Part 1 adds a per-scope lease: a
  conditional insert into `scope_lease (knowledge_scope_id PK, holder,
  expires_at)`, taken by run-promotion, decision application and the ingest
  workflow's promotion step. A writer that can't get the lease retries the step.
- **Delete cascades.** Scope entities record the document that triggered them
  (`source_document_id`). Together with the `parent_id` cascade, deleting a
  scope or a document wipes other documents' mentions. That is being fixed
  separately (task "Stop entity FK cascades crossing documents") and is a
  precondition for phase 2.

---

# Part 2: the claims model (deferred)

## 10. When to build it

Start Part 2 when any of these shows up in real use:
- same-name-different-entity cases matter (§9);
- a corpus needs disguise or reveal semantics, or a spoiler-safe "as of my
  chapter" view;
- an audit trail of machine decisions is needed, e.g. to compare models or
  prompts on live data;
- entity-id churn keeps breaking the wiki, the agent or the reader.

## 11. The model, with the reviewers' fixes

The core idea of the first draft is kept: observations (mentions), claims
(statements with source, evidence and status), and conclusions (entities and
assignments) computed from claims by an explicit, deterministic policy. What
changed, item by item:

1. **Store only base evidence; never derive from the resolution.**
   - Stored claims come from models, extraction (types, IDENTITY), text and
     users.
   - Rules that read the current resolution are computed **inside the
     materializer** on each pass and never stored: the exact-alias match and
     `scopeConflict`'s "mostly under its own entity".
   - Otherwise a wrong merge produces alias evidence that locks it in, which is
     what happened with the 大师 aliases. A refuted claim's consequences vanish on
     the next pass without dependency tracking.
2. **A total, revisable order.**
   - Order: precedence, then confidence, then claim id. Ties never depend on the
     order SQL returns rows.
   - Precedence is looked up from the source at materialization time, not
     frozen into the row, so revising the table changes resolution, never data.
   - A conflict between equal-precedence edges marks both contested instead of
     letting the first one win.
3. **Precedence, starting point:** user 100 > gold 90 (eval only) > gated text
   identity 70 > type rule 60 > model coreference 40 > model linker 30. The
   relationship-self-loop rule is dropped. Agent proposals are inert (Part 1's
   proposals).
4. **Keys.**
   - User claims are Part 1's `entity_decision` rows, migrated 1:1: scope + text
     + type, quotes for mentions.
   - Machine claims are keyed by form: document + text + type. Being per run,
     they are allowed to churn.
   - No claim embeds a row id.
5. **Set-level linking.** A cross-document `refers_to` is emitted only when
   exactly one component carries the alias. No pairwise alias `same_as` with
   transitive closure (the 王允 / 王 / 王朗 chain).
6. **Two tiers.**
   - Pass 1 builds per-document components from in-document claims.
   - Pass 2 unions whole document entities across documents.
   - A path through another document can never merge two entities that
     coreference kept apart within one document.
7. **Specificity vs precedence.** Precedence decides first. Mention-level beats
   form-level only at equal precedence.
8. **Stable ids.**
   - Match by retained overlap, |old ∩ new| / |old|, over content keys, not row
     ids, from a snapshot taken before any re-extraction.
   - Deterministic tie-break.
   - Tombstoned entities are match candidates, and reviving one clears
     `merged_into`, so undoing a merge restores the old id and its attached
     data.
   - On a split, attached data (wiki page, preferences) follows the part holding
     the label form or a user pin, not the bigger part.
9. **Refutation.**
   - A claim can target a claim: `refutes`, with a mode.
     - **Rebut:** the conclusion is wrong.
     - **Undercut:** the evidence is wrong, e.g. a misread sentence or a
       character speaking rather than the narrator.
     - **Narrative:** true until the refuting claim's anchor, defeated after.
   - Claims carry `anchor_from` and `anchor_until`, in reading order, and a
     `voice`: narrator / character speech / belief.
   - Status `refuted` with a reason (`misread` | `in_story`). Refuted claims are
     kept, like Wikidata's deprecated rank with a reason.
   - Downstream effects (wiki sections, preferences, decisions whose
     `decided_on` included the refuted evidence) are flagged through the wiki
     change sweep and Part 1's contested mechanism.
10. **`link` implies keep-apart.** A `link` identity (disguise, reveal) also acts
    as a cannot-link at its precedence. Otherwise model coreference in the
    reveal chapter could merge what the link keeps separate. The link table is
    keyed by its claim, not by the entity pair, so one pair can carry several
    link claims (e.g. stated in two chapters, one later refuted).
11. **The wiki moves to entity ids.** `loadScopeGraph` keys by `kg_entity` id and
    drops the same-label union. Stored section facts (`ent:` / `appear:` /
    `rel:` label keys) are re-keyed by id in a one-off migration. The first
    draft's "fact keys don't need to change" was wrong: label keys re-merge
    split entities and churn on a rename.
12. **The knowledge graph view lifts chunk relationships** the way
    `loadScopeGraph` does. The document- and scope-level relationship copies
    stop being written.
13. **No new writer of `parent_id`.**
    - Readers move to `kg_mention_entity` first.
    - `parent_id` is then frozen and later dropped.
    - Document- and scope-level `extracted_entity` rows are tombstoned, not
      deleted, which avoids the self-referential cascade and the orphan
      trigger (migration 0011).
    - Every new foreign key states its ON DELETE action (`kg_entity.merged_into`,
      `kg_mention_entity.entity_id` and `superseded_by` lacked one).
14. **Concurrency.** `resolveScope` is serialized per scope through a Durable
    Object, and recomputes only the affected components, not the whole scope (a
    120-chapter book is about 40k mentions).

## 12. Readers and writers Part 2 must migrate

From the feasibility review, checked against the code on 2026-12-17.

**Writers** of entity structure:
- `coreference.ts`;
- `scope-promotion.ts`: linking, `mergeDuplicateScopeEntities` (also moves
  relationships and preferences), memberless cleanup;
- `ingest-document.ts` `persist-relationships` (~585–617): promotes a chunk
  mention to a new document entity;
- `lib/agent/entities.ts`: `rebuildDocumentScopeRelationships` mints document
  entities per mention, plus create and delete;
- `knowledge.ts` preferred translation (`parent_id ?? id`), until Part 1 phase 1
  moves it.

**Readers holding entity ids:**
- `knowledge.ts` (KG view from document- and scope-level copies);
- `library.ts` reader annotations;
- `alignment-store.ts`, `useAlignmentView.ts` (`parentId`);
- `wiki_page.entity_id`, `wiki_review` deltas (`newEntities[].entityId`), and
  the stub URLs;
- translation-agent suggestion payloads (`entityId`) and the `entity_deleted`
  action log in Durable Object state;
- `eval/resolution`'s d1-shim, the sqlite-d1 test fixtures, `dev-eval.ts`.

## 13. Part 2 phases (sketch)

1. Shadow materializer. Acceptance is a **re-derivation** test, not a
   round-trip of `parent_id`: from the stored coreference outputs, rules and
   decisions, the materializer must reproduce today's resolution up to the
   documented differences (set-level linking, two tiers).
2. Readers onto `kg_mention_entity` and `kg_entity` (§12), and the wiki re-keyed.
3. Stop writing `parent_id`; tombstones; per-scope Durable Object serialization.
4. Refutation, anchors, voice and `link`; then, optionally, the reading-horizon
   view.
