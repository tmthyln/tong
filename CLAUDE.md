# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Tong is a single-user web-based Chinese (Mandarin) language learning system. Users read Chinese documents with side-by-side translation drafts, look up words in an embedded CEDICT dictionary, track vocabulary in a lexicon, and explore a knowledge graph of named entities and their relationships.

## Commands

```bash
npm run dev       # Vite dev server — full stack (@cloudflare/vite-plugin runs the Worker with local D1/DO; AI/Vectorize hit remote bindings)
npm run preview   # Full-stack preview with Wrangler (build + wrangler dev)
npm run build     # Production build with type-check
npm run deploy    # Build and deploy to Cloudflare
npm run cf-typegen # Generate Cloudflare Worker types
npm run test:e2e  # Playwright e2e tests (e2e/*.spec.ts; boots npm run dev on port 5199)
```

## Architecture

**Frontend**: Vue 3 + Vuetify SPA in `src/`
- Entry: `src/main.ts` → `src/App.vue`
- Views in `src/views/`: Home, Document, Dictionary, Lexicon, KnowledgeGraph, Library, Settings
- Composables in `src/composables/`, shared types in `src/types/`
- Theme persisted to localStorage, defaults to system preference

**Backend**: Hono on Cloudflare Workers in `server/`
- Entry: `server/index.ts` mounts sub-apps from `server/routes/`
- API routes pattern: create Hono sub-app, export default, mount at `/api/<resource>`
- Shared logic in `server/lib/`; long-running pipelines in `server/workflows/`

**Cloudflare bindings**:
| Binding | Type | Purpose |
|---------|------|---------|
| `DB` | D1 Database | All relational data (documents, entities, relationships, dictionary) |
| `DOCUMENTS` | R2 Bucket | Original uploaded files |
| `CHUNK_VECTORS` | Vectorize | Chunk embeddings |
| `AI` | AI | LLM calls |
| `LEXICON` | Durable Object | Per-user vocabulary + preferences |
| `INGEST_DOCUMENT_WORKFLOW` | Workflow | Multi-step document ingestion pipeline |
| `REFRESH_CEDICT_WORKFLOW` | Workflow | CEDICT dictionary refresh |
| `REFRESH_CHAR_DATA_WORKFLOW` | Workflow | Word frequencies, Unihan strokes/radicals, reading shares (dictionary ranking) |
| `TRANSLATION_AGENT` | Durable Object (Agents SDK) | Per-user collaborative translation agent (issue #12) |
| `GENERATE_WIKI_WORKFLOW` | Workflow | Knowledge wiki page generation (draft → verify → save) |

**Durable Objects**: `Lexicon` class in `server/lexicon.ts` — user vocabulary and preferences. Schema uses snake_case columns; `LexiconEntry` interface uses camelCase. Access: `env.LEXICON.idFromName('default').get()`.

**Translation Agent**: `TranslationAgent` (`server/agent/translation-agent.ts`) extends `AIChatAgent` (Cloudflare Agents SDK), keyed per user. A thin orchestration shell; all logic lives in testable `server/lib/agent/*`. The Vue client connects via `AgentClient` in `src/composables/useTranslationAgent.ts` (a singleton). Requires the `agents()` Vite plugin in `vite.config.ts` (transforms `@callable` decorators — without it `npm run dev` fails). See the Translation Agent feature section below.

## Key Features & Components

**Document Reader** (`DocumentView.vue`): The central view. Three modes:
- `reading` — raw Chinese text, click words to look up in dictionary
- `translation` — side-by-side Chinese and translation draft editor with autosave
- `reader` — entity-annotated view showing known entities highlighted

**Selection Toolbar**: Popup toolbar that appears on text selection or entity click. Supports dictionary lookup, explain/disambiguate (LLM), add to lexicon, create entity, set preferred translation.

**Translation Draft System**: Each chunk can have multiple numbered drafts. Draft number increments when the previous translator is AI or MT; user edits overwrite the current draft. Translator field records userId or an `'ai:*'`/`'mt:*'` prefix.

**Entity & Knowledge Graph System**: Named entities are extracted per-chunk by LLM and resolved to document-scoped parent entities via coreference. Relationships between entities are extracted with typed edges. The KnowledgeGraph view visualizes this. Entity types and edge types are fully user-configurable via the Settings view. **Scope promotion** (`server/lib/scope-promotion.ts`) links a document's entities to its knowledge scope by unambiguous exact alias (no LLM) and mints a scope entity once ≥2 documents agree; KB candidates of one type + label count as one (a name left unpromoted in several documents is not ambiguity), same-name duplicate scope entities are merged and memberless ones deleted, so re-running heals drift. `runScopePromotion` (`scope-promotion-run.ts`, with its enrichment runs) is called by ingest, late scope assignment, `POST /api/knowledge-scope/:id/run-promotion`, and `enrichAfterEntityChange` — coreference re-runs recreate the document entities unlinked, so promotion must follow them.

**Translation Agent** (issue #12): A per-user, *non-linear* AI agent that collaborates on translation. Two axes of non-linearity: **temporal** (it observes a stream of user actions — `recordActions`, debounced into proactive turns via `this.schedule`/`considerProactively`) and **investigative** (a context tree where `investigate` spawns durable-fiber branches that share findings on a blackboard and recombine into suggestions). Output is always *suggestions the user approves* (`suggestTranslation`/`askUser`/`suggestCreateEntity`/`suggestDeleteEntity` → synced `state.suggestions`), resolved via `resolveSuggestion`. Self-tools (dictionary/semantic/entity/lexicon search) and Explain/Disambiguate reuse the shared `server/lib/agent/*` libs — the standalone routes remain thin wrappers over the same code. UI: `AgentPanel.vue` (inbox + chat + branch activity) and `InlineSuggestions.vue` (high-priority suggestions inline at the chunk), routed by a `kind → surface` map. It is a research prototype — the HCI layer is intentionally decoupled and retunable.

**Dictionary** (`DictionaryView.vue`, `src/components/dictionary/`): embedded CC-CEDICT with three search modes sharing one query language (`shared/dictionary/query.ts` — Chinese, pinyin with tone digits/marks/none and optional spaces incl. ambiguous runs like `xian` = xian | xi·an, `?`/`*` wildcards, `?3` tone-only, `[english]`, `def:`, `py:`/`en:`; parsed in the browser for the "Understood as" chips and again in the Worker). **Basic** (`server/lib/dictionary/basic.ts`, `GET /api/dictionary/search`): single entries in tiers exact → starts with → contains (Chinese) unless the query has its own `*`; pure-Latin input that is valid pinyin is also searched as English (separate groups); `headwords=1` = exact only (the reader's lookup popup). **Advanced** (`sequence.ts`, `GET /api/dictionary/segment`): ranked sequences of entries covering the whole query — k-best paths over the query tokens scored by unigram log-probability, `[english]` word slots, punctuation kept, uncovered text as gaps. **Structure** (`structure.ts`, `POST /api/dictionary/components/search`): single characters by IDS template (text form `⿰氵?`, `shared/dictionary/ids-pattern.ts`; a component slot matches the component's own root node, so non-atomic parts work), parts anywhere, strokes, Kangxi radical (`shared/dictionary/radicals.ts`; 水 also matches 氵氺). SQL only narrows candidates (indexed virtual `pinyin_plain`/`pinyin_norm` columns, GLOB, FTS5 on definitions, `json_each` for large IN lists); `shared/dictionary/match.ts` decides. Ranking needs the **char-data** workflow (`RefreshCharDataWorkflow`, Settings → Character Structure): jieba word frequencies → `dictionary_word_freq`, Unihan strokes/radicals + char frequency → `char_info`, per-character reading shares → `char_reading` (说's frequency is ~all shuo1; particles get their neutral tone). Re-run it after a CEDICT refresh. Tests run the real SQL on node:sqlite (`server/lib/test/sqlite-d1.ts`; `DICT_E2E=1` uses the local dev DB). Explain/disambiguate (LLM, per document context) live in `server/lib/agent/explain.ts`; `server/lib/agent/dictionary-search.ts` re-exports search for the agent's `dictionarySearch` tool.

**Lexicon**: Durable Object–backed vocabulary tracker with learn/fail counts and tags.

**Library**: Document upload (PDF/DOCX → Markdown → chunks), webpage import by URL, folder organization, collection tree.

**Webpage import** (issue #8): `POST /api/library/document/url` fetches the page server-side with a browser UA (`server/lib/webpage.ts`), stores the raw bytes as the original (R2 `customMetadata.sourceUrl`/`charset`), and the ingest workflow converts `text/html` with Defuddle (kepano's Obsidian Web Clipper extractor) over linkedom, honouring GBK/Big5 charsets. Non-HTML URLs (e.g. PDFs) go through the normal mimetype path; generic `application/octet-stream` downloads are resolved by magic bytes / URL extension (`resolveMimetype`). Known gap: Defuddle pads inline elements with spaces (`有着 [文化](…) 。`), which is wrong for CJK — to be fixed upstream rather than post-processed here. **Gotcha:** the `agents()` Vite plugin stubs `turndown` by default (Defuddle would then return empty Markdown) — `vite.config.ts` passes `stubTurndown: false`; keep it.

**Project Gutenberg import**: `POST /api/library/gutenberg` (`{ url | ebook number, knowledgeScopeId? }`) fetches the book's plain-text edition (`server/lib/gutenberg.ts` — chosen over HTML, which for Chinese books is often headingless `<p>` runs), strips the boilerplate, detects chapters from heading lines (`第N回/章/卷/則…`, `學而第一`, `CHAPTER N`; most frequent family wins, TOC entries dropped), unwraps hard line breaks (no joining space for CJK), and `server/lib/book-import.ts` stores one `text/markdown` document per chapter in a new root-level `book` collection, ordered by `document.sort_index` (the tree sorts by it before title).

**Word alignment** (`src/aligner/`, `useAlignmentView`): in translation mode the link button shows each draft word-aligned to its source chunk — hover a word on either side to highlight its counterparts, or select a stretch of text to highlight all of its counterparts (merged into runs); source words with no counterpart (Chinese function words excluded) get a dotted underline; click a draft to edit it. The aligner is the research repo's GLiNER2.5 boundary model (`../cross-lingual-alignment`, E52b mDeBERTa, q4e encoder + exported span head, `scripts/web/export_{head,tong}.py`) running **in the browser** in a Web Worker on onnxruntime-web (WebGPU when an adapter exists, else multi-threaded WASM). `src/aligner/*` is a line-by-line port of the reference pipeline; `aligner.node.test.ts` checks every prompt token-for-token against the research repo's fixtures (and, with the bundle at `/argon/...` and `ALIGNER_E2E=1`, the whole ORT run). Long chunks are windowed (each label group sees ≤ ~60–90 words of the other side). Results are stored per chunk in `chunk_alignment` (keyed by SHA-256 of the rendered source text and the draft) via `/api/aligner/{document/:id,chunk/:id}`. Model files and ORT's WASM binaries live in R2 under `aligner/` (over the 25 MiB asset limit), served by `/api/aligner/files/*`; upload with `scripts/upload-aligner.sh --local|--remote`, and bump `MODEL_PATH` / `ORT_PATH` in `src/aligner/config.ts` when they change. **Gotchas:** WASM threads need cross-origin isolation (COOP/COEP in `public/_headers` and `vite.config.ts`), and ORT's pthread worker scripts served from `/api/aligner/files` need their own COEP header or session creation hangs silently; the WebGPU ORT build's CPU kernels lack `GatherBlockQuantized` (q4e embeddings), so the WASM path must import `onnxruntime-web/wasm`.

**Alignment classification** (`shared/alignment/`, imported by both the browser and the Worker): every alignment is split into groups (connected components of links + runs of unlinked words) typed by the research repo's structural rules (function / omission / addition / equivalent; stop lists in `lexicon.ts`), plus deterministic checks → issues: number/month/weekday mismatches in an aligned group (`numbers.ts`), entities rendered against their `preferred_translation` or missing, Chinese left in the draft. The browser classifies instantly; `PUT /api/aligner/chunk/:id` (now with the texts) reclassifies server-side with D1 entities and stores it in `chunk_alignment.classification`. New number/entity/untranslated/mistranslation issues (not omissions: precision ~0.3 on the aligner's own groups) go to the user's translation agent once each (`followed_up` keys) via `TranslationAgent.followUpAlignmentIssues`, which asks its model for a JSON verdict + minimally corrected draft and queues it as a translation suggestion. **Check meaning** (scale icon) runs `JudgeAlignmentWorkflow`: `@cf/cloudflare/clef` with the research repo's `single_gloss_back` prompt and `cal-transfer` calibrator (`clef.ts`, `clef-calibrator.json`; held-out mistranslation P .72 / R .78) over every aligned content group, ~$0.13 per 1k groups, capped at `JUDGE_CAP_USD` ($1) per run; judged `shifted` groups become mistranslation issues. Fixture + calibrator come from `../cross-lingual-alignment/scripts/web/export_tong_classify.py`; `shared/alignment/alignment.node.test.ts` checks rule F1 and exact prompt/readout parity. **Gotcha:** modules that route files import must not pull in `cloudflare:*` (workflows, the `agents` SDK) at top level, or the route tests stop loading in Node — import lazily or keep constants in `server/lib`.

**Knowledge wiki** (`server/lib/wiki/*`, `/api/wiki`, `WikiView`/`WikiPageView`; spec `docs/superpowers/specs/2026-12-14-knowledge-wiki-design.md`): a generated (not hand-edited) wiki per knowledge scope. `loadScopeGraph` builds the wiki's graph by lifting **chunk** relationships through mention → document entity → scope entity (scope-scope rows carry no provenance), and merges same-type same-label entities (re-run coreference leaves unpromoted duplicates). `selectPages` ranks candidates by salience. `assembleContext` picks numbered source passages (`E1…`) per strategy (`kg-cover` default; `mentions`, `semantic`, `kg-1hop`, `kg-2hop`; map-reduce is benchmark-only). `GenerateWikiWorkflow` writes constrained Markdown (`[E#]` citations, `[U#]` editor notes from feedback, `[[label|display]]` links), parses it into sections/sentences, and has `verifyArticle` label each cited sentence supported/partial/unsupported (the UI's marks). The infobox is built live from the graph. Sections store content-addressed facts (`chunk:`, `rel:a|EDGE|b`, `ent:TYPE:label`, `subject:`) with fingerprints, so `staleSections` is SQL-only and one graph change flags every dependent section on every page. Pages re-bind to their entity by alias, since entity ids churn. Feedback and stale-section regenerations keep citation ids stable (`mergeContexts`). Benchmark: `npm run eval:wiki` (`eval/wiki/README.md`; deepseek-v4.1-flash is the default generator). **Gotcha:** models write citations as `[[E1, E2]]`, `[[E9][E12]`, `(E3)`; `normalizeCitations` canonicalises them. Generation takes 15–60 s, so never run it inside a request. **Change propagation (v2):** `sweepScope` (`review.ts`, cron every 10 min via `sweepAllWikis`, lazily on the wiki index, or *Review changes now*) diffs the scope's fact map (`changes.ts`: `rel:`, `ent:`, `appear:` keys) against `wiki_scope_state`. A change must survive two sweeps. Each touched page gets a `wiki_review` with readable change lines and evidence chunks; a cheap model decides none / revise / rewrite, and `review_policy` (auto / revise-only / manual) decides whether it applies (revise = `update` mode) or waits. Revisions record `review_id`; the page shows tracked changes. More strategies: `kg-crawl` (semantic best-first crawl, `crawl.ts`) and `agentic` (research tools, then write, `research.ts`; best with deepseek in eval/wiki v2). Entities with their own page are marked OWN PAGE (at most two sentences plus a link). **Talk pages** (spec §7, `talk.ts`, `talk-agents.ts`, `TalkPanel.vue`, migration 0028): per-page threads (critique / question / proposal / discussion) where people and agents post — `agent:verifier` (one thread per unsupported sentence, synced in `saveDraft`, auto-resolved when the sentence goes), `agent:critic` (on demand; graph facts the page never mentions are its omission hints), `agent:editor` (answers a thread with a stance and, when warranted, a section **proposal**: verified, fingerprinted against the section it replaces). Accepted proposals are **spliced** in verbatim (`talk` mode, `POST /page/:id/incorporate`, no LLM call; a proposal whose section changed since is marked `outdated`); `feedback` mode still regenerates around open threads as `[U#]` notes. Talk replaced feedback (`wiki_feedback` rows copied with the same ids; `feedback_ids_json` now holds thread ids; the `/feedback` routes are wrappers). Critic and editor run in `GenerateWikiWorkflow` (`talk` param). Eval: `npm run eval:wiki -- talk` (planted defects; splice beat regeneration on collateral change). Agentic tool ablation (`--strategies=agentic-ablation`): no tool measurably helps on six chapters.

**Authentication**: Three user types: `public` (read-only), `authenticated` (`user:*`), `test` (24-hour expiry via DO alarm). Session in httpOnly cookie.

## Data Model

Content hierarchy: chunk < document < collection/book < global scope.

D1 tables use snake_case columns. Key tables: `document_group`, `document`, `text_chunk`, `translation_chunk` (drafts), `extracted_entity`, `extracted_relationship`, `node_type`/`edge_type` (configurable taxonomy), and CEDICT tables with FTS5.

## Key Patterns

**Async background work**: Use `c.executionCtx.waitUntil()` for fire-and-forget tasks (coreference resolution, relationship extraction, translation retrigger). Requests return immediately.

**Entity scopes**: Entities are either chunk-scoped (with position indices) or document-scoped (aggregating chunk entities via parent reference). Overlapping chunk entities are removed post-query.

**LLM usage**: All LLM calls go through `env.AI`. Use helpers in `server/lib/llm-utils.ts` for JSON extraction and prompt construction.
