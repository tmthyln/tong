# Knowledge-graph-backed wiki, prototype design

**Date:** 2026-12-14
**Builds on:** extraction (`server/lib/extraction/*`), within-document coreference
(`server/lib/coreference.ts`), cross-document resolution / scope promotion
(`server/lib/scope-promotion.ts`), knowledge scopes (`knowledge_scope`).

A per-knowledge-scope wiki generated from the knowledge graph and the source
text. Analogies: Wikipedia articles from Wikidata, or a fandom wiki written
from the novels. For now pages are not hand-edited: they are generated, steered
by instructions, and regenerated with feedback.

## 1. Principles

1. **The wiki format is the attribution system.** A wikilink is a graph edge
   (or at least a graph node), a footnote is a pointer into a source passage, a
   section is a unit of dependency. Everything on a page goes back to the
   graph or the text.
2. **Every claim is sourceable.** Sentences cite numbered evidence passages
   (chunk id + highlighted spans). The citations are stored as metadata next to
   the revision, not only as markers in the text. Sentences with no citation, or
   whose citations don't support them, are flagged in the UI.
3. **The graph drives maintenance.** Each section records the facts
   (relationships, entity attributes, source passages) it was written from, as
   content-addressed keys. When the graph changes, a cheap SQL recompute shows
   which sections of which pages depend on facts that changed or disappeared.
   Those sections are flagged stale and can be regenerated one at a time.
4. **Feedback is a source too.** A user correction that the text does not
   support can still go on the page, but cited as an editor note (`[U1]`), never
   presented as if it came from the source.

## 2. What the graph looks like (constraints that shape the design)

- Three entity scopes linked by `parent_id`: chunk mention → document entity
  (coreference) → scope entity (scope promotion, only when ≥ 2 documents
  agree). Document entities that never matched across documents stay
  `parent_id IS NULL`, and they are still part of the scope's knowledge.
- **Entity ids are not stable.** Re-running coreference deletes and recreates a
  document's entities. Scope promotion clears parents and mints new scope
  entities. So a page can't be keyed by entity id alone: it stores the id
  it was generated for plus the entity's label, type and aliases, and when the
  id disappears it re-binds to the entity that shares the most aliases (the
  same exact-alias rule scope promotion uses). See `resolvePageEntity`.
- **Provenance lives at chunk level.** Scope and document relationships carry
  no chunk pointer. Chunk relationships do: endpoints are mentions with
  `source_chunk_id` + offsets, and `explanation` is a near-verbatim evidence
  quote. So the wiki graph is built by **lifting chunk relationships** through
  the parent chain (mention → document entity → scope entity) and aggregating
  by `(from, edge_type, to)` while keeping every evidence row. This is more
  complete than the stored scope relationships (which need both endpoints
  promoted) and keeps provenance.
- Chunks are short (douluo: mean 212 chars, max 390), so the **chunk is the
  citation unit**. Highlights inside the chunk come from mention offsets and
  the located `explanation` quote.

The "wiki entity" universe of a scope = scope entities ∪ unpromoted document
entities of the scope's own documents (descendant scopes are not merged:
promotion is per scope, so merging them would duplicate entities).

## 3. Components

### 3.1 Scope graph (`server/lib/wiki/graph.ts`)

`loadScopeGraph(db, scopeId)` → wiki entities (id, label, type, preferred
translation, aliases with counts, mentions with chunk/offsets, documents) and
lifted relations with evidence (`chunkId`, `documentId`, explanation, from/to
mention spans). Done in a handful of SQL queries plus aggregation in TS. A
prototype limit: it loads the whole scope. Fine for a few hundred chapters,
but a 100k-mention scope would need neighbourhood queries.

### 3.2 Page selection (`server/lib/wiki/selection.ts`)

Which entities get a page:

- eligible types (default: everything except `STATE`, `TIME.*`, configurable
  per wiki);
- salience = `ln(1+mentions) + 0.6·docs + 0.5·ln(1+degree)`, where degree
  counts distinct neighbours over lifted relations;
- threshold: ≥ 3 mentions and (≥ 2 documents, ≥ 8 mentions, or degree ≥ 2);
- the top N (default 40) are listed as *suggested pages*. Any entity can still
  get a page on demand (a red link → "create page").

Extraction noise (e.g. `失望` as `STATE`, `唐门` mistyped `TIME.ABSOLUTE`) is
mostly filtered out by the type list and thresholds. What remains shows up
as low-salience suggestions the user simply doesn't generate.

### 3.3 Context assembly (`server/lib/wiki/context.ts`)

Every strategy produces the same `WikiContext`:

- `subject`: entity card (label, type, aliases, preferred translation,
  documents, mention count);
- `facts`: lifted relations touching the subject (and, for 2-hop, among its
  neighbours), each with a stable fact key and the ids of the passages that
  evidence it;
- `entities`: link targets (subject, neighbours) with label + type + preferred
  translation, so the model can write `[[label|display]]` links;
- `passages`: numbered `E1…En`: chunk id, document id/title, chunk order,
  text, highlight spans, and the fact keys each passage supports;
- `budget`: character budget for passages (default 9,000 CJK chars ≈ 6–7k
  tokens).

Strategies (benchmarked, §5):

| id | idea |
|----|------|
| `mentions` | No graph. Chunks that mention the subject, spread evenly across documents, in reading order. A "read every appearance" baseline. |
| `semantic` | No graph. Top-k chunks by embedding similarity to "label + aliases + type" (RAG baseline). |
| `kg-1hop` | The proposed approach. Subject + 1-hop lifted relations. Passages are each relation's evidence chunks (most-evidenced relations first), then subject mention chunks to fill the budget. |
| `kg-2hop` | `kg-1hop` plus relations among the subject's neighbours (with their evidence), for "relationships" and "affiliations" context. |
| `kg-cover` | Greedy weighted set cover: each candidate chunk scores by how many *uncovered* units it covers (subject mention, each 1-hop fact, each document the subject appears in), weighted by fact evidence count. It gets the most facts and the widest document coverage per budgeted character, and dense passages naturally win. |

Considered and not built for the prototype: **map-reduce** (per-document
entity notes, then a page from the notes, with citations inherited). It is the
way to scale to scopes where one entity has thousands of mentions. Its cost is
one call per document per entity. It belongs with incremental updates
(re-summarise only documents that changed).

### 3.4 Generation (`server/lib/wiki/generate.ts`)

One call writes Markdown in a constrained dialect:

```
<lead paragraph, no heading> … sentence. [E3][E7]
## Section heading
… [[唐三|Tang San]] joined [[唐门|the Tang Sect]] [E2] …
```

- Citations `[En]` refer to passages and `[Un]` to editor notes. Wikilinks are
  `[[label]]` or `[[label|display]]`, where the label must be a context entity
  label or alias. Parsing resolves link labels to entity ids. Unknown labels
  become plain text.
- The **infobox is deterministic**, built from the graph rather than by the
  LLM (Wikidata → Wikipedia): type, aliases, preferred translation,
  first appearance, and per-edge-type rows (e.g. *Member of*, *Abilities*),
  each value linked and backed by evidence chips.
- Output language defaults to English (the reader is learning Chinese, and the
  source names stay visible in links and the infobox). It can be configured
  per wiki (`en` / `zh`).
- Steering = wiki-level instructions + page-level instructions + one-off
  instructions for a regeneration. They are all placed in a delimited
  "editorial instructions" block that ranks *below* the sourcing rules.

Parsing (`server/lib/wiki/parse.ts`) splits the page into sections
(lead + `##`), each section into sentences (CJK and Latin terminators) with
their citation numbers and wikilinks. It stores per section the fact keys
whose evidence passages it cites, and the entity ids it links to.

### 3.5 Verification

After generation, one judge call per page labels every cited sentence
`supported` / `partial` / `unsupported` against its cited passages, and
uncited sentences are marked `uncited`. The verdicts are stored per sentence
and shown in the UI (wavy underline = unsupported, dotted = uncited). The same
judge prompt is the benchmark's citation metric, so the product and the eval
measure groundedness the same way.

### 3.6 Staleness and cascade (`server/lib/wiki/staleness.ts`)

Fact keys are content-addressed and independent of ids:

| key | fingerprint covers |
|-----|--------------------|
| `ent:<type>:<label>` | label, type, preferred translation, alias set |
| `rel:<from label>|<edge>|<to label>` | evidence chunk ids |
| `chunk:<id>` | chunk content hash |

At generation each section stores `(fact key, fingerprint)` pairs for the
facts it relied on. `checkStaleness(scope)` rebuilds the scope's fact table
once (SQL only, no LLM) and compares:

- a key that is gone (relationship deleted, entity merged or renamed, chunk
  removed) → section **stale**, with the reason;
- a fingerprint that changed (new evidence, preferred translation changed,
  chunk re-split) → section **stale** (soft);
- new subject facts not in the revision's context → page-level "N new facts
  since this revision".

Cascade: because keys are shared, one graph change (e.g. deleting a wrong
`MEMBER_OF` edge, or setting a preferred translation) flags every section of
every page that used it, including pages where the entity is only a
neighbour. The check is lazy (run when the index or a page loads, cheap) and
can also be triggered explicitly. *Regenerate stale sections* rewrites only the
flagged sections, with the rest of the page as fixed context.

A preferred-translation change is deliberately *not* patched into the prose
(link display text is part of a sentence's grammar). It flags every
section that links the entity, and *Rewrite stale sections* updates them.
The infobox, built live from the graph, shows the new name at once.

### 3.7 Feedback and regeneration

- A feedback item is anchored to a page + revision and optionally a section and
  a quoted text span. Kinds: `correction`, `suggestion`, `question`.
  Status: `open` → `applied` (with the revision id) or `dismissed`.
- **Regenerate with feedback** re-assembles the context, adds the previous
  revision's Markdown, the open feedback items as `U1…Un`, and passages that
  contain CJK terms quoted in the feedback (a cheap targeted lookup, ≤ 5 chunks),
  and asks for a revision. The rules: address every item; prefer evidence; a
  correction the text doesn't support may be added only with a `[Un]` citation;
  if evidence contradicts the feedback, keep the evidence-supported statement
  and say why in the response's `notes` field.
- Revisions are immutable. The page view shows history and a diff between any
  two revisions (`diff` is already a dependency).

### 3.8 Storage (migration `0025_wiki.sql`)

- `wiki_config` (per scope): language, strategy, model, steering, eligible
  types.
- `wiki_page`: scope, bound entity id + label/type/aliases (for re-binding),
  title, page steering, status, current revision, error.
- `wiki_revision`: page, number, Markdown, infobox JSON, context snapshot
  (passages + facts, so citations stay inspectable after the graph changes),
  strategy, model, steering snapshot, applied feedback ids, usage, created by.
- `wiki_section`: revision, ordinal, heading, Markdown, sentence JSON
  (text, citations, verdict), fact dependencies JSON `[{key, fp}]`.
- `wiki_feedback`.

Context snapshots matter. A citation must still open the passage it was
written from even after re-ingestion deletes the chunk, and the staleness
check is exactly what tells the user the source moved.

### 3.9 Execution

`GenerateWikiWorkflow` (binding `GENERATE_WIKI_WORKFLOW`), params
`{ scopeId, pageIds, mode: 'full' | 'feedback' | 'stale-sections', userId }`.
Per page: context → generate → parse + store → verify, each a retried step.
LLM generation runs well past the 30 s `waitUntil` window, so this
can't be fire-and-forget from a request.

Model: chosen by the benchmark (§5), from gemma-4-26b (cheap, fast, no rate
limit) and deepseek-v4.1-flash / qwen3.8-27b. Thinking is off, as in every
other eval in this repo.

### 3.10 UI

- `/wiki`: scope picker, page index (status, stale and open-feedback badges),
  suggested pages with salience, bulk generate, wiki settings (steering,
  language, strategy, model, types).
- `/wiki/:scopeId/:pageId`: the article.
  - Infobox floated right. Superscript citations renumbered per page in
    first-use order, Wikipedia style. Blue links to existing pages, red links
    to entities with no page yet (click → generate).
  - **Evidence inspector** (right panel). Click a citation, or click a sentence
    to see all its citations: each passage shows document title and position,
    chunk text with the subject and neighbour mentions highlighted, the
    graph facts it evidences (`唐三 —MEMBER_OF→ 唐门` with the extracted
    quote), the verifier's verdict for this sentence, and *Open in document*
    (`/document/:id?chunk=<id>`). Hovering a passage highlights the sentences
    that cite it.
  - References list at the bottom (`^ a b` backlinks).
  - Stale-section banners with the reason and *Regenerate section*.
  - Feedback: select text → *Comment*, or the section feedback button. A
    feedback drawer lists open items. *Regenerate with feedback* takes an
    optional one-off instruction.
  - Revision history with diff.

## 4. Phases

1. Schema + scope graph + selection + context strategies (pure libs, sqlite-D1
   tests).
2. Generation, parsing, verification, workflow, routes.
3. Wiki UI with the evidence inspector; document deep link to a chunk.
4. Feedback regeneration, staleness check + stale-section regeneration.
5. Benchmark (`eval/wiki`) over context strategies × models; pick defaults.

## 5. Benchmark (`eval/wiki`)

- **Corpus:** a snapshot of a local knowledge scope (douluo, 6 chapters,
  1,748 mentions), read through `createSqliteD1`-style access to a copy of the
  local D1 file. App code runs unmodified. The data stays gitignored (novel
  text).
- **Subjects:** top-k salient entities from `selectPages`.
- **Metrics per page:**
  - *citation support* (ALCE-style citation recall): share of cited
    sentences the judge rates `supported` (partial counts ½);
  - *uncited rate*: share of factual sentences with no citation;
  - *citation precision*: share of citation markers whose passage the judge
    rates relevant to the sentence;
  - *fact coverage*: share of the subject's graph facts with ≥ 2 evidence
    rows that the page mentions (neighbour linked or named). Biased toward
    graph strategies, so it is reported, not optimised;
  - length, sections, links; prompt/completion tokens, neurons, latency.
- Noise: `--reps`, mean ± sd, as in the other harnesses. Judge: a different
  model family from the generator.

## 6. v2 (2026-12-15): propagation, review, versioning, ambitious strategies

### 6.1 References: cited vs consulted

*Sources* lists only the passages the article actually cites. Passages the writer
was given but didn't cite are kept in the revision's context snapshot and shown
collapsed as **Consulted, not cited**. They matter in two ways: as a check for
omissions (a fact in a consulted passage that the page leaves out), and as the
benchmark's **context utilisation** (cited ÷ provided). Staleness depends only on
cited passages. Change review (6.3) looks at the subject's whole neighbourhood, so a
change in an unused passage can still trigger a revision when it matters.

### 6.2 Change detection: scope snapshots

Changes are detected, not hooked. Ingest, coreference re-runs, entity edits,
manual deletes and promotion re-runs each change the graph in their own code path,
and hooking each one would be fragile. Instead `wiki_scope_state` keeps the
fact map (key → fingerprint, §3.6) of every relation and entity in a scope as of
its last review. A sweep diffs the current graph against it:

- **added** facts (new relations, new entities, a subject seen in a new document);
- **removed** facts;
- **changed** facts (new evidence, preferred translation, aliases).

The sweep runs on the existing 10-minute cron, from *Review changes* on the wiki
index, and lazily when the index loads. A scope whose fact map is still moving
(an ingest in progress) waits until two consecutive sweeps agree. That is the
debounce.

### 6.3 Review: none / revise / rewrite

Every page the delta touches gets a review. A page is touched when the delta
includes facts on its subject, facts cited in its sections, entities it links,
or new documents its subject appears in. The review is one cheap LLM call. It
sees the page's sections and the delta, with evidence passages for added facts,
and returns `{decision: none | revise | rewrite, sections, rationale}`:

- **none**: nothing worth changing, for example trivia or a fact the page already states.
  Recorded, and the snapshot advances.
- **revise**: a new revision in mode `update`. The previous text plus the new
  passages, with an instruction to integrate the listed changes, fix what they
  contradict and leave the rest alone. Citation ids stay stable.
- **rewrite**: a full regeneration. Used when the subject's picture changed
  materially (many new facts, a new document centred on it, a merge).

Every review is stored in `wiki_review` (trigger, delta summary, decision,
rationale, resulting revision). The wiki setting `review_policy` controls what
happens next:

- `auto` (default) applies decisions;
- `revise-only` applies revisions and queues rewrites for approval;
- `manual` queues everything.

Newly eligible entities (salience crossing the threshold) are listed as new
suggested pages. They are never created automatically.

### 6.4 Versioning and tracked changes

Revisions were already immutable. Each one now records *why* it exists: mode,
review id and trigger. The article view can show **changes since the previous
revision** inline (added sentences marked, removed ones listed per section), and
history shows each revision's reason.

### 6.5 Strategies

- `kg-crawl`, a **semantic graph crawl**. Best-first expansion from the subject over
  lifted relations. A node's priority is its semantic similarity to the subject
  (cosine of mean mention-chunk embeddings) × path strength (product of edge
  weights `1 − e^(−evidence/2)`) × depth decay. So the crawl goes deep along
  directions that stay on topic and stops early in ones that drift. Facts are
  the relations among visited nodes; passages are their evidence ranked by node
  priority, plus subject mentions.
- `agentic`, a **research-then-write** loop. The writer starts from a small kg-cover
  context and may request more, up to 4 rounds:
  - `search_text(term)`: substring search over the scope's chunks;
  - `search_semantic(query)`: embedding search;
  - `crawl(entity, edge?)`: an entity's relations and their evidence;
  - `entity(label)`: aliases, mentions, documents.

  Each answer appends passages under new E-ids. The research trail is kept in the
  revision and shown on the page.
- **Page boundaries.** Entities that have their own page are marked in the prompt,
  and the writer may give them at most two sentences plus a link. The crawl
  treats them as leaves: it includes them but doesn't expand past them unless
  they are very similar to the subject. So pages may overlap at their edges
  without retelling each other.

## 7. Talk pages (2026-12-15)

Every wiki page gets a talk page: the place where critiques land, people and agents
comment, and concrete changes are proposed, accepted and folded into the page over
time. The page itself stays generated and not hand-editable: the talk page is how
human judgement gets in.

### 7.1 Model

- **Thread** (`wiki_talk_thread`): one topic on one page, optionally anchored to a
  section and a quote of the revision it was raised against. Kind: `critique`
  (something is wrong or missing), `question`, `proposal` (starts from a draft), or
  `discussion`. Status: `open` → `accepted` (a proposal approved) → `incorporated`
  (in revision N), or `declined`, `resolved` (settled without a change) or
  `outdated` (the text it was about is gone). Author: a user id or `agent:<role>`.
  Agent threads carry a `fingerprint` so the same issue is not raised twice.
- **Post** (`wiki_talk_post`): a comment in a thread. Agents' posts carry a `stance`
  (agree / disagree / unsure) when they answer a critique. A post can carry a
  **proposal**: replacement Markdown for one or more sections, in the article
  dialect (`[E#]` citations, `[[label|display]]` links), plus the base revision,
  each section's fingerprint at drafting time, any new passages it cites, and its
  verification (each cited sentence judged like the page itself).
- Existing feedback becomes threads: `0028` copies `wiki_feedback` rows in, and
  `POST /page/:id/feedback` is kept as a wrapper that opens a critique thread.
  Selecting text in the article now starts a thread.

### 7.2 Who posts

| author | when | what |
|---|---|---|
| people | any time | threads, replies, accept / decline / resolve |
| `agent:verifier` | after every revision, no LLM call | one critique per *unsupported* sentence (partial ones are marked on the page already); auto-resolved when a later revision no longer has the sentence |
| `agent:critic` | on demand (*Ask the critic*) | reads the article against its passages and graph facts; up to 6 critiques (missing / unsupported / contradiction / overreach / unclear / structure), each with section, quote, evidence ids and severity; told the open topics so it does not repeat them |
| `agent:editor` | on demand per thread (*Ask the editor*) | reads the thread, the section and its sources (plus passages the thread points at); replies with a stance, and when a change is warranted, a proposal |
| `agent:reviewer` | graph changes (§6.3) | reviews are listed in the talk page as threads (not copied) |

### 7.3 Incorporation

Two ways to turn talk into a revision, both kept:

- **Splice** (`talk` mode): accepted proposals replace their sections verbatim. No
  generation call, so what was approved is exactly what lands; citation ids stay
  stable (new passages are merged into the context); section facts are recomputed
  and the proposal's verdicts kept. A proposal whose section changed since it was
  drafted (fingerprint mismatch) is refused as outdated and can be redrafted.
- **Regenerate** (`feedback` mode, as before): open threads become `[U#]` editor
  notes and the page is regenerated around them. For critiques nobody drafted.

The benchmark (§7.5) made splice the default: it fixes what regeneration fixes, with
almost no collateral change, and the editor's evidence check keeps false alarms out.

### 7.4 Execution

Critic, editor and incorporation run in `GenerateWikiWorkflow` (they take 10–60 s), as
`talk` actions next to generation. Verifier threads are synced in `saveDraft`.

### 7.5 Experiment (`npm run eval:wiki -- talk`)

On the benchmark subjects (deepseek, kg-cover pages):

1. **Critic recall on planted defects.** Each page gets two defects: a *swap* (an
   entity link in a sentence replaced by another entity of the same type from the
   context: a plausible but false claim with a real citation) and an *omission* (the
   sentences carrying the subject's best-evidenced relation deleted). The judge
   decides which critique, if any, addresses each defect. Also counted: critiques on
   the clean page, judged valid or not against the passages.
2. **Incorporation.** For each defect, a human-style critique naming it is given to
   (a) editor proposal + splice and (b) regeneration with a note. Measured: fixed
   (judge), collateral change (share of sentences outside the target section that
   changed), whole-page support, cost.

Results (eval/wiki/README.md, "Talk pages"):
- The critic with hints found 9/9 swaps and 6/7 omissions (3/7 without the hints), but only
  about half of its critiques of clean pages were valid, so critiques stay threads to triage.
- Splice and regenerate both fixed every swap. Splice changed 0–2% of other sentences;
  regeneration changed 4–12%, and 12% even for false alarms. The editor disagreed with all
  9 false alarms.
