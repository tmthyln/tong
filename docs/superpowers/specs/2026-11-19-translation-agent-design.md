# Translation Agent, v2 design sketch (issue #12)

**Date:** 2026-11-19
**Issue:** #12 — Translation agent (opened 2026-04-02)
**Builds on:** the v1 agent merged 2026-06-15 (`c726748`, phases 0–7):
`server/agent/translation-agent.ts` + `server/lib/agent/*`,
`src/composables/useTranslationAgent.ts`, `src/components/agent/*`.

## 0. Where we are

The issue asked for a Cloudflare-hosted agent that (a) consumes a stream of
user actions, (b) has four user-facing tools (suggest translation, ask a
question, suggest entity create/delete), (c) has four self-tools (dictionary,
semantic chunk search, entity search, "does the user know these terms"), and
(d) absorbs Explain/Disambiguate. All of that exists in v1, plus two things the
issue did not ask for but the June design locked in: a **context tree** of
durable-fiber investigation branches and a **proactive engine** debounced off
the action log.

What v1 never got: end-to-end validation in a browser (live tool-calling via
`workers-ai-provider`, the WebSocket under the Vite plugin, the suggestion
round-trip). Treat v1 as a scaffold whose shape is right and whose behaviour is
unproven.

### What is stale in the issue text

- **"Using cloudflare"** then meant Workers AI + `llama-3.3-70b`. The repo now
  runs `gemma-4-26b` (extraction), `glm-5.3-flash` (coreference, topic naming)
  and `embeddinggemma-2`, all chosen by eval harnesses. The agent's model
  choice should be made the same way, per role (§3.7).
- **The tool lists are a floor, not the design.** Since April the data model
  grew enrichment runs (#21), a generic schema-driven extractor + resolution,
  knowledge scopes, the topic map + container, book collections, IDS
  character structure. Each is something the agent should be able to read and
  (via approval) act on. The design must make adding a capability a row in a
  registry, not a new code path (§3.1).
- **"Explain/Disambiguate should use this agent instead of separate API
  calls"** was softened at build time (kept standalone, agent is preferred
  with route fallback). Keep that; it is the right shape for every future
  capability too: shared lib, thin route, agent tool.
- **Two of the four user-facing tools are entity create/delete.** Entity
  *merge* (#29 identity relationships), relationship suggestions, preferred
  translations and lexicon actions are at least as valuable and were not
  foreseen.
- The issue is silent on **memory**, **cost**, **evaluation** and
  **autonomy**, which are the four things that decide whether a proactive
  agent is pleasant or intolerable.

## 1. Goals / non-goals

Goals

1. Keep both axes of non-linearity (temporal action stream, investigative
   context tree). They are the research contribution.
2. The agent is a collaborator over the **whole** content hierarchy
   (chunk < document < collection < scope) and the user's learning state, not
   just a translation helper.
3. **Every mutation is a suggestion the user resolves.** Autonomy is a policy
   knob per capability (§3.10), default "suggest".
4. Every LLM turn is recorded, budgeted and replayable, so the agent can be
   evaluated offline the way extraction/resolution/topics already are.
5. HCI layer stays decoupled and retunable: surfaces, priorities and attention
   budget are data, not code.

Non-goals

- Multi-user collaboration (still one agent per user, one user in practice).
- Replacing the ingest workflows. The agent *invokes* them.
- Autonomous writes without approval (allowed later only through §3.10).

## 2. Architecture

```
 Vue SPA ──WebSocket (Agents SDK)──► TranslationAgent DO (per user)
   │  action stream, RPC, synced state      │
   │                                        ├─ perception   action_log → focus → world snapshot
   │                                        ├─ deliberation trigger policy → turn (root / chat / proactive / sweep / event)
   │                                        ├─ investigation context tree: branches as fibers, blackboard, recombine
   │                                        ├─ action       capability registry → suggestion ledger → apply via server/lib/*
   │                                        └─ memory       user model · document notes · thread compaction
   │
 Hono routes ──waitUntil──► notifyAgent(env, userId, event)   (enrichment done, workflow events, cron)
                                        │
                      Workers AI · D1 · Vectorize · Lexicon DO · Workflows · UmapContainer
```

The DO stays a thin shell; each layer is a pure module under
`server/lib/agent/` with unit tests (the v1 rule). The layers below are what
changes versus v1.

## 3. Design

### 3.1 Capability registry (replaces ad-hoc tool factories)

One declarative table drives every toolset the model ever sees:

```ts
interface Capability {
  name: string
  kind: 'read' | 'propose' | 'apply' | 'spawn'   // self-tool, user-facing, mutation behind a suggestion, branch/workflow
  inputSchema: ZodType
  risk: 'none' | 'low' | 'high'                   // gates autonomy (§3.10)
  cost: 'cheap' | 'llm' | 'workflow'              // gates budgets (§3.3)
  audiences: Array<'root' | 'chat' | 'branch' | 'proactive' | 'sweep'>
  surface?: SuggestionSurface                     // for 'propose'
  execute / propose / apply                        // thin wrappers over server/lib/*
}
```

`createSelfTools` / `createUserFacingTools` / `createBranchTools` become
filters over the registry. `resolveSuggestion`'s `switch` becomes a lookup of
the matching `apply`. Adding "suggest merging two entities" is one entry.

Planned entries (read):
chunk text + drafts + neighbours, document outline, knowledge-graph
neighbourhood of an entity, enrichment status (`computeProcessingStatus`),
topic-map neighbours of the current chunk, IDS decomposition of a character,
lexicon stats, user preferences, plus the four v1 self-tools.

Planned entries (propose → apply):
translation (chunk draft, and later **span-level edit** of the current draft),
question, entity create / delete / **merge** (#29), relationship add/remove,
entity preferred translation, lexicon add/tag, reader annotation (#23),
flashcard set (#19), re-run an enrichment for a document.

Planned entries (spawn): `investigate(goal)` (branch), `assign(task)` (workflow,
§3.4).

### 3.2 Suggestion ledger

Suggestions move from "an array in synced state" to a `suggestion` table in
the DO, with synced state carrying only pending + recently resolved rows.

```
suggestion(id, kind, surface, priority, status, payload_json,
           document_id, chunk_id, entity_id,
           origin_turn_id, origin_branch_id, evidence_json,
           supersedes_id, expires_at, created_at, resolved_at, resolution_json)
status: pending | accepted | applied | failed | dismissed | superseded | expired
```

- `evidence_json` carries citations (chunk ids, dictionary entry ids, entity
  ids, finding ids) so cards can show *why*.
- `supersedes_id` lets a newer suggestion for the same chunk retire the old one
  instead of stacking.
- `applied` vs `accepted` separates the user's decision from the side effect,
  which can fail (D1 write, enrichment).
- The ledger is the ground truth for evaluation (accept rate per kind, per
  trigger, per model) and for learning (§3.6).

### 3.3 Turns, telemetry and budget

Every model invocation is a `turn` row: trigger (`chat | proactive | branch |
sweep | event | assignment`), model, prompt version, tool calls, usage
(`ChatUsage` from `server/lib/extraction/llm.ts`: tokens + neurons), latency,
outcome (suggestions produced, branches spawned, nothing).

A budget policy module (pure, tested) answers "may this trigger run now?":
per-hour neuron cap, per-trigger cooldown, "no proactive turns while a chat
turn is streaming", and a hard cap on live branches. v1's `shouldConsider`
becomes one input to it.

### 3.4 Triggers beyond the debounce

| Trigger | Source | v1 | v2 |
|---|---|---|---|
| chat | user types in panel | stateless `generateText` | persisted thread, streamed via broadcast, compacted (§3.6) |
| reactive | toolbar Explain/Disambiguate | `@callable` | same, but logged as a turn and fed to memory |
| proactive | debounced action log | 20 s debounce | debounce + budget policy + focus-aware prompt (§3.5) |
| event | server-side | none | `notifyAgent(env, userId, {kind})` from routes/workflows via `getAgentByName` (enrichment completed, translation baseline ready, scope promotion finished) |
| sweep | `this.schedule` recurring | none | low-priority review when the user is idle: untranslated chunks they lingered on, stale drafts, lexicon terms due |
| assignment | user asks for a long task | none | "translate chapter 3 in my style": runs as a Workflow (Agents SDK `agents/workflows` ships start/pause/approve events — verify the API), checkpoints per chunk, each chunk lands as a suggestion |

`notifyAgent` lives in `server/lib/agent/notify.ts` and is called under
`waitUntil`, so routes and workflows never block on the agent.

### 3.5 Context tree v2

v1 has the tree, fibers and blackboard. Changes:

- **Typed goals + budgets.** A branch is `{goal, schema?, maxSteps, maxNeurons,
  deadline}`; it stops itself, and the budget module refuses spawns over the
  live-branch cap.
- **Evidence on findings.** `finding.evidence_json` (ids of what was read)
  flows into `suggestion.evidence_json`.
- **Recombination is a turn, not a copy.** v1's `synthesizeSuggestions`
  promotes every shared candidate verbatim. v2 runs a root "recombine" turn
  over the blackboard when a branch finishes: dedupe semantically, rank,
  choose surface/priority, drop candidates contradicted by other branches.
- **Join semantics.** A parent may `await` children (synchronous
  sub-investigation inside one turn) or fire-and-forget (v1). Both are useful.
- **Resume instead of fail.** `onFiberRecovered` currently marks the branch
  failed; v2 re-runs it from its recorded findings (the view is rebuilt from
  SQLite, so a restart loses only the in-flight model call).
- **Lifecycle.** The tree is per document session: on `document_opened` for a
  different document, open branches are cancelled and durable findings are
  folded into document memory (§3.6).

### 3.6 Memory

Three stores, all in the DO's SQLite, retrievable by scope with plain SQL
(embedding into a Vectorize namespace is an option later, not a requirement):

- **User model** (`memory_note` scope `user`): translation style learned from
  draft diffs (AI draft → user's edited draft is a free, high-signal
  supervision pair on every `translation_saved`), recurring confusions
  (`term_failed`, repeated lookups), preferences (register, name romanisation).
- **Document memory** (scope `document:<id>`): glossary of chosen renderings,
  entity preferred translations (already in D1; mirrored as notes),
  conclusions folded in from closed branches.
- **Thread memory**: the chat thread persisted by `AIChatAgent`, compacted with
  the SDK's compaction helpers; compaction summaries become `memory_note`s.

Each note records the turn that wrote it and the evidence, so bad notes can be
traced and deleted. Notes are injected into prompts by scope (user + current
document + current entity), capped by token budget.

### 3.7 Models, per role

```ts
AGENT_MODELS = { root, chat, branch, recombine, translate, summarize }
```

- v1 uses `llama-3.3-70b-instruct-fp8-fast` everywhere because it was the known
  function-calling model. Candidates now: `glm-5.3-flash` (cheap, strong
  Chinese, used by coreference) and `gemma-4-26b`. **Verify tool calling for
  each through `workers-ai-provider` before committing**; the eval harness
  (§3.8) picks per role, as the other harnesses did.
- `eval/translation` (built the same day) answers the `translate` role:
  glm-5.3-flash, kimi and deepseek-v4.1-flash tie at the top, gemma-4-26b is
  0.003 COMET behind at 2–10× lower cost and 1–3 s per call, llama-3.3-70b is
  mid-pack at ~6× gemma's cost, and context (same-document sentences) gives no
  measurable gain. See its README for the recommendation. Production drafts
  (`TRANSLATION_MODEL` in `server/lib/translation.ts`) switched to gemma-4-26b
  on 2026-11-20; `translate` inherits it.
- `translate` reuses the existing translation pipeline (same prompt and
  context assembly as `server/lib/translation.ts`), so an agent suggestion and
  an initial draft differ only in trigger and in the memory notes injected.
- Tool-loop calls stay on `ai` + `workers-ai-provider`; plain completions go
  through the `LlmClient` abstraction so evals can run the same code over the
  REST API.

### 3.8 Evaluation harness (`eval/agent/`)

Same pattern as `eval/extraction`, `eval/resolution`, `eval/topics`:

- Fixtures are **recorded action logs** (exported from the DO via an agent
  RPC) plus a D1 snapshot of the documents involved.
- Replay drives the agent core with a fake env and either a scripted LLM
  (deterministic unit of the policy) or a real model (quality).
- Metrics: suggestion precision (accept / dismiss from the ledger), time to
  first useful suggestion, neurons per active hour, interruptions per
  hour, branch yield (findings → suggestions).

### 3.9 HCI

- Routing stays `kind → surface`, plus `priority` and an **attention budget**:
  at most N inline cards on screen, overflow to the panel, "quiet" mode while
  the user is typing a draft.
- Surfaces: `inline` (chunk-anchored), `panel` (inbox), add `toolbar`
  (attach to the current selection, e.g. disambiguation result) and `toast`
  (one-line, auto-expire).
- Presence: the panel shows what the agent is doing (branch goals, assignment
  progress) rather than a spinner.
- Chat becomes a real thread: history, streaming, compaction. The Vue client
  speaks the SDK chat protocol over the existing socket (or, if that proves
  React-shaped, the `chat` callable persists messages and streams via
  `broadcast`; decide in Phase G).
- Feedback is first-class: dismiss carries an optional reason, accept-with-edit
  records the diff. Both land in the ledger and in user memory.

### 3.10 Autonomy and permissions

Per capability, a user setting: `never | suggest | auto-with-undo`. Default
`suggest`; `auto-with-undo` only for `risk: 'low'` entries (e.g. lexicon
mark-seen). Stored in agent state and editable in Settings. The agent runs
as the user; `public` sessions get no agent (unchanged).

## 4. Data model (DO SQLite)

| Table | v1 | v2 change |
|---|---|---|
| `action_log` | yes | add `turn_id` (which turn consumed it) |
| `context_node` | yes | add `budget_json`, `parent_wait` |
| `finding` | yes | add `evidence_json`, `turn_id` |
| `suggestion` | state only | new table (§3.2) |
| `turn` | no | new (§3.3) |
| `memory_note` | no | new (§3.6) |
| `assignment` | no | new: `{id, goal, workflow_id, status, progress_json}` |
| `agent_meta` | yes | unchanged |

Synced state v2: `focus`, `status`, `pendingSuggestions`, `recentlyResolved`,
`branches`, `assignments`, `budget` (remaining / cooldowns, for the presence
UI), `autonomy` (per-capability setting).

## 5. Phasing

Each phase ships, is tested with vitest, and is useful on its own.

- **A. Prove v1 end to end.** Browser validation of the socket, tool loop and
  suggestion round-trip; add the `turn` table + budget module while doing it
  (every fix becomes observable).
- **B. Capability registry + suggestion ledger.** Pure refactor of v1's tools
  and `resolveSuggestion`; migrate state to pending/recent; evidence fields.
- **C. Triggers.** `notifyAgent` from enrichment runs; sweeps; `assignment`
  via Workflows for one task (document-level retranslate).
- **D. Context tree v2.** Budgets, evidence, recombine turn, resume, per-document
  lifecycle.
- **E. Memory.** Draft-diff style notes, document glossary, thread compaction,
  prompt injection by scope.
- **F. Eval harness + model selection.** Action-log export, replay, metrics;
  choose per-role models.
- **G. HCI + autonomy.** Attention budget, new surfaces, chat thread, Settings
  for autonomy, feedback capture.

New capabilities (merge, relationships, annotations, flashcards) are added
after B as single registry entries, each its own small change.

## 6. Open questions / to verify

1. Tool calling for `glm-5.3-flash` and `gemma-4-26b` on Workers AI through
   `workers-ai-provider` (and the 20 rpm limit on paid models vs. branch
   fan-out).
2. `runFiber` checkpoint semantics in agents 0.16: what survives eviction, and
   whether resume (§3.5) is possible without re-running the whole branch.
3. The Agents SDK workflows module API, and whether the ingest workflow should
   be invoked directly or wrapped in an agent-owned workflow for assignments.
4. Whether the SDK chat protocol is usable from a non-React client without
   re-implementing `useAgentChat`.
5. Where autonomy settings live: agent state (simple) vs. the Lexicon DO
   preferences (already synced to the UI).
