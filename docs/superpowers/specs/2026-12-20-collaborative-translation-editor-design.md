# Collaborative translation editor — design

Date: 2026-12-20. Status: approved direction (decisions below), building in phases.

## Why

The document page's translation mode is a grid of one `v-textarea` per passage beside the
rendered Chinese. It reads as a form, not a document: markdown is shown raw, alignment marks
disappear the moment you edit (a textarea can't be decorated), agent suggestions are whole-chunk
cards under the passage, history is a flat numbered list, and two writers (you in two tabs, you
and the agent) can only meet through last-write-wins saves.

Goal: a live, collaborative markdown editor in the spirit of Obsidian's live preview, presented
as one flowing document, while passages (`text_chunk`) stay the unit underneath for chunking,
alignment, semantic search and the agent.

## Decisions (2026-12-20)

| Question | Decision |
|---|---|
| Live sync | **Live room per document** — a Yjs document in a Durable Object; tabs and the agent edit the same doc. D1 drafts are checkpoints. |
| History | **Document-wide streams** — e.g. *Mine* (human-only practice: AI drafts and suggestions hidden) and *AI*; each passage's drafts form a tree; merging a stream shows its differences as suggestion markup. |
| Comments | **Right margin, collapsing** — cards beside the marked text on wide screens; margin markers + popover below ~1280px. |
| Layout | **Side by side, passage-aligned** — the translation is one continuous editor, padded so each passage lines up with its Chinese. |

Out of scope: reader mode (unchanged). Reading mode (source only) is unchanged except that it
shares the new layout code.

## Architecture

```
 Chinese column (rendered HTML,            Translation column: one CodeMirror 6 EditorView
 entity spans, Define toolbar,             ├─ y-codemirror.next ⇄ Y.Text "translation"
 CSS Highlight API marks)  ◀─ row align ─▶ ├─ live-preview plugin (markdown rendered off-cursor)
                                           ├─ segment field (boundaries ⇄ chunk ids, spacers)
                                           ├─ alignment / issue / hover decorations
                                           └─ thread decorations + margin cards
                                                   │ WebSocket (y-partyserver provider)
                                                   ▼
                     TranslationRoom DO  (one per document × stream, YServer)
                     ├─ Y.Doc: Y.Text "translation", Y.Map "threads", awareness
                     ├─ persisted in DO SQLite (full Yjs state)
                     ├─ checkpoints → D1 translation_chunk drafts (tree nodes)
                     └─ RPC: proposeEdit / postToThread / resolveThread (agent, merge)
                                                   ▲
                     TranslationAgent DO ── RPC ───┘   (suggestions become anchored threads)
```

### 1. The editor (CodeMirror 6)

CodeMirror 6 rather than ProseMirror/TipTap: the stored form stays plain markdown, so draft
text, alignment offsets, diffs and the aligner's input are the same string; "raw at the cursor,
rendered elsewhere" is exactly CM6 live preview (Obsidian's editor); decorations make alignment
marks and suggestion markup work *while editing*; it virtualises long documents.

**One editor for the whole document.** The translation of every passage lives in one CM doc,
in passage order. Each passage starts with a **segment marker line**: `⁣<chunkId>⁣`
(invisible-separator-delimited id) on its own line. The segment field:

- parses markers into `Segment { chunkId, from, to }` (the text between this marker and the
  next), kept in a `StateField` mapped through every transaction;
- replaces each marker line with an atomic block widget — the **row spacer** (see Layout) —
  so the marker is never visible or caret-reachable (`EditorView.atomicRanges`);
- protects markers with a `transactionFilter`: any change that would delete or split a marker
  is trimmed to the segment text on either side (cross-passage selections still delete the
  text, never the boundary). Paste of text containing a marker character strips it.

Passage text is therefore `doc.sliceString(seg.from, seg.to)` with the marker's trailing
newline excluded; empty passages are a marker followed by an empty line (placeholder widget
"Translate passage N…").

**Live preview.** A view plugin hides markdown syntax (`#`, `**`, `_`, `` ` ``, link targets,
list bullets → rendered bullets, block quotes) outside *active ranges*, using
`@codemirror/lang-markdown`'s syntax tree. Active ranges = lines touched by any selection
range, plus ranges covered by an open suggestion thread (suggested text is reviewed in its
markdown form so the diff is exact). Headings and emphasis get typographic styles everywhere.

**Read-only** for `public` users (`EditorState.readOnly`) with the existing "Sign in to edit"
hint; no room write access server-side either.

**Keyboard / a11y.** The editor is one `role="textbox" aria-multiline` region labelled
"Translation"; each spacer widget carries an `aria-label` "Passage N" so screen-reader users
can navigate by passage (Alt+↑/↓ jumps passages; Escape leaves the editor). Undo is a
`Y.UndoManager` scoped to the local origin (never undoes the agent's or another tab's edits).

### 2. Layout and row alignment

The Chinese stays rendered HTML (entity spans, Define toolbar, CSS-highlight marks, scrollbar
overview are untouched). Rows are aligned by height, not by grid:

- `srcH[i]` = measured height of source chunk *i* (ResizeObserver; the source column is fully
  rendered so this is exact);
- `segH[i]` = height of segment *i* in the editor (`view.lineBlockAt` from the spacer to the
  next marker, read in `requestMeasure`);
- the spacer before segment *i+1* is sized so segment *i* occupies `max(srcH[i], segH[i])`;
  the source chunk gets `min-height: max(...)` likewise.

This is CM's MergeView technique. Risk: off-viewport segment heights are CM estimates, so rows
far from the viewport can be off by a line until scrolled into view (browser scroll anchoring
absorbs the correction). **Phase 1 starts with a spike on the longest local document**; if the
drift is unacceptable the fallback is one `EditorView` per passage bound to per-passage
`Y.Text`s with a shared `Y.UndoManager`, borderless and arrow-key linked (loses native
cross-passage selection/search, which we'd re-implement).

The active passage gets the existing focus tint across both columns; the gutter left of the
translation shows who wrote the passage's head draft (AI / you / other — today's coloured edge).

### 3. Data model: draft tree and streams (D1)

`translation_chunk` stays the draft table (consumers: `server/lib/translation.ts`,
`proactivity.ts`, `routes/library.ts`). Migration adds:

```sql
CREATE TABLE translation_stream (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES document(id) ON DELETE CASCADE,
  name TEXT NOT NULL,              -- 'Main', 'Mine', 'AI', user-named
  kind TEXT NOT NULL,              -- 'main' | 'human' | 'ai'
  owner TEXT,                      -- user id for 'human' streams
  forked_from INTEGER REFERENCES translation_stream(id),
  date_created TEXT NOT NULL,
  UNIQUE (document_id, name)
);
ALTER TABLE translation_chunk ADD COLUMN stream_id INTEGER REFERENCES translation_stream(id);
ALTER TABLE translation_chunk ADD COLUMN parent_id INTEGER REFERENCES translation_chunk(id);
ALTER TABLE translation_chunk ADD COLUMN merge_parent_id INTEGER REFERENCES translation_chunk(id);
```

(ALTER ADD COLUMN, not a table rebuild — see the D1 rebuild-cascade memory.) Backfill: one
`main` stream per document that has drafts; drafts get `stream_id = main` and
`parent_id = previous draft_number` of the same chunk (today's linear chain). `draft_number`
stays the per-chunk display number across all streams.

- **Head** of a stream for a chunk = newest draft (`MAX(id)`) with that `stream_id`.
  `latestDraft(env, chunkId, streamId = main)` replaces the ad-hoc "latest" queries;
  everything that means "the translation" (aligner storage, judge, agent context, retranslation)
  reads the **main** head.
- A new draft's `parent_id` is the head it was edited from (the room knows); a merge sets
  `merge_parent_id` to the other stream's head.
- **Stream kinds**: `main` (shared, everyone + AI), `human` (practice: the room refuses AI
  writes, the client hides AI drafts in history and AI threads, and the agent is not proactive
  about this stream's passages), `ai` (the agent's own drafts, e.g. full-document retranslation).
  Creating a stream forks it from another stream's heads (no copying: heads resolve to the
  source stream's drafts until the first edit — `forked_from` fallback).

### 4. Live room (TranslationRoom DO)

`TranslationRoom extends YServer` (`y-partyserver`, works with the installed `partyserver`),
room name `doc-<documentId>-s-<streamId>`, routed under `/rooms/*` beside `/agents/*`.

- **Load**: from DO SQLite if present (full Yjs update); otherwise build the Y.Text from the
  stream's heads in D1 (marker + text per chunk, in `chunk_order`). On load it reconciles:
  a passage whose D1 head is newer than the room's last checkpoint of it (e.g. a retranslation
  workflow wrote a draft directly) is replaced in the Y.Text with origin `d1-sync`.
- **Auth**: `onConnect` reads the session cookie (same helper as the API); `public` and
  `test`-expired users connect read-only (their update messages are dropped).
- **Checkpointing** (debounced `onSave`, ~2 s idle, and on last disconnect): for each segment
  whose text differs from its last checkpoint, write a draft. *Amend vs new node* follows
  today's save rule generalised: amend the head if it was written by the same author in the
  current editing session (session = continuous edits, idle < 10 min); otherwise insert a new
  draft (parent = head). Author = the connection's user id for client edits, `ai:*` for
  agent-applied text. Each checkpoint returns draft numbers to clients via awareness/stateless
  message so the history UI updates live.
- **External writers** (retranslation workflow, `PUT /chunk/:id/translation`, accepted agent
  drafts) keep writing D1; they then call `room.syncFromD1(chunkIds)` so open editors see it.
  The PUT route stays (API, tests, scripts).

### 5. Threads: comments and suggestions

A thread is anchored text plus a conversation, stored in the room's `Y.Map "threads"`:

```ts
interface Thread {
  id: string
  anchor: { from: Y.RelativePosition; to: Y.RelativePosition }   // in Y.Text "translation"
  chunkId: number
  quote: string                       // anchored text at creation (fallback re-anchoring)
  kind: 'comment' | 'suggestion' | 'merge'
  proposal?: { hunks: Array<{ from: RelPos; to: RelPos; insert: string }>; baseHead: number }
  author: string                      // 'user:…' | 'ai:agent' | 'merge:<streamId>'
  status: 'open' | 'accepted' | 'rejected' | 'resolved'
  messages: Array<{ id: string; author: string; text: string; at: string }>
}
```

- **Suggestion markup**: deleted text struck through (red), inserted text as an inline widget
  (green, underlined), a thin highlight over the whole anchored span; hovering either the
  markup or its card cross-highlights the other. Per-hunk ✓/✗ on hover plus Accept all /
  Reject on the card. Accepting applies the hunks in one transaction with the thread's author
  as origin (so history records the AI's text as an `ai:*` draft node) and resolves the thread.
- **Margin cards** (≥1280px): a third column; cards are positioned at their anchor's y
  (`coordsAtPos`) with collision stacking; the active card shifts to sit beside its text.
  Narrower: a margin dot per thread, popover on click. Cards show author, the rationale (first
  message), the diff summary, the conversation, and a reply box.
- **Comment threads**: select text in the translation → "Comment" (toolbar + Mod-Alt-M).
  A user message in any thread that involves the agent (or `@agent`) is sent to
  `TranslationAgent.discussThread(roomName, threadId)`; the agent replies into the thread via
  `room.postToThread` and may revise the proposal (`room.reviseProposal`).
- **Agent proposals**: `suggestTranslation` becomes `room.proposeEdit(chunkId, newText,
  rationale)`: the room word-diffs `newText` against the passage's current text, groups hunks
  (merging hunks < 3 words apart), and creates one suggestion thread spanning them. The
  "far shorter than the chunk" guard stays; minimal hunks make fragment proposals legible.
  Entity and question suggestions stay in the agent's synced state and the AgentPanel; the
  panel lists open translation threads as links into the editor.
- Stale anchors (text under a hunk changed): the hunk is dropped; if all hunks are gone the
  thread is marked `outdated` (still readable, not acceptable).

### 6. Alignment, issues and history in the editor

- Alignment decorations are `Decoration.mark`s over segment offsets (issue = red wavy,
  no counterpart = orange dotted, partial = blue dashed, entity = hairline) built from the
  same `useAlignmentView` data; the alignment toggle becomes "show marks", no separate
  read-only "aligned draft" mode. Hover/selection cross-highlighting works both ways (source
  side keeps the CSS Highlight API). A segment edited since its alignment shows its marks
  dimmed until `alignInBackground` re-aligns it on idle.
- Issue navigation, Check meaning and the issue chip carry over unchanged, now selecting the
  flagged range in the editor.
- **History**: the per-passage history popover (from the passage spacer's ⋯ button) shows the
  passage's draft tree as lanes per stream with author/date/preview; selecting a node opens a
  read-only compare overlay against the head with "Restore as head" (a new draft node whose
  parent is the head). The header gets a **stream switcher** (Main / Mine / AI / New stream…)
  and "Merge *X* into this stream".
- **Merging**: for each passage whose heads differ, 3-way diff (base = nearest common
  ancestor in the draft tree) → non-conflicting hunks become one `merge` thread per passage
  (author `merge:<stream>`), conflicts become a thread showing both versions. Accepting writes
  a draft with `merge_parent_id`. Merging *into* a `human` stream is the "check my practice
  against the AI" flow; merging *from* it into Main publishes practice work.

## Phases

Each phase is tested (vitest; e2e where the UI changes), verified in the browser, committed.

1. **Editor foundation** — spike row alignment on the longest document, then: CM6 + live preview +
   segment markers/spacers + read-only + keyboard; a *local* Y.Doc with y-codemirror and the
   existing per-passage `PUT` saves (with `baseDraft`), alignment/issue decorations and
   cross-highlighting, existing draft menu and compare reused. Textarea and aligned-draft modes
   removed. Retranslation landing / agent-accept update the Y.Text.
2. **Draft tree + streams (data)** — migration + backfill, `latestDraft`/head helpers, parent
   ids on every write path, streams API (list/create/fork), history tree UI, stream switcher,
   practice-stream policy (client hiding + server refusals).
3. **Live room** — `TranslationRoom` DO (`y-partyserver`), routing, auth, persistence,
   checkpoints → drafts, D1 → room sync for external writers, client provider replacing PUT
   saves, presence (other tabs' / agent's cursor).
4. **Threads** — comment threads, suggestion markup + margin cards (collapsing), agent
   `proposeEdit` / `discussThread` / `postToThread`, accept/reject hunks, AgentPanel links.
   (Touches `server/agent/translation-agent.ts` and `server/lib/agent/tools.ts` — coordinate
   with the agent-proactivity session working there.)
5. **Merge streams** — 3-way merge into `merge` threads, conflict view, `merge_parent_id`.
6. **Dogfood rounds** — at least two rounds on real documents (1440 and 1024 widths, light/dark,
   keyboard-only, public user), fixes committed.

## Open risks

- Off-viewport row alignment drift (phase 1 spike; fallback above).
- Marker integrity under concurrent edits: every writer goes through the room; server-side
  writes use the same marker-aware helpers; the room validates on checkpoint (a segment set
  that no longer matches the document's chunk ids is repaired from the last checkpoint and
  logged).
- Room ↔ D1 divergence: D1 stays the system of record for drafts; the room's Yjs state is a
  cache that `syncFromD1` reconciles and can be dropped (rebuilt from heads) safely, at the
  cost of open thread anchors (threads are also mirrored as `quote` + chunk for re-anchoring).

## As built (2026-12-20)

Phases 1–5 shipped; where the build differs from the plan above:

- **Main is implicit** (`stream_id NULL`) rather than a `translation_stream` row; `kind` is `human | ai` only. Every
  reader of "the translation" filters `stream_id IS NULL`.
- **History per passage** is the stream's own drafts plus its head's ancestry (what a forked stream came from), not
  lanes; drafts from another stream, from an earlier draft, or merged in are tagged in the list.
- **The room persists its Yjs state** in DO storage and reconciles with D1 on load and on each connect — rebuilding
  from D1 alone would duplicate every passage for a tab that reconnects after a restart. External writers don't call
  the room: the client that sees their draft (retranslation poll, accepted suggestion) sends `sync`.
- **Agent suggestions stay in the agent's synced state** (not room threads): each is diffed client-side against the
  passage's current text into hunks (`src/editor/proposals.ts`), so anchoring needs no relative positions; accepted
  text goes in through the room's `apply` message as an `ai:agent` draft and the suggestion is resolved with
  `{ applied }`. The conversation on a suggestion is `suggestion.messages` (`discussSuggestion`). Comment threads are
  room `Y.Map "threads"` entries anchored with relative positions, as planned.
- **One proposal per passage** is drawn inline; a proposal that would replace most of a passage, or one that shares
  under 30% of a longer passage's text, is a single whole-passage replacement (card-only when it is cut down).
- **Merging is two-way and hunk by hunk** (compare the stream on screen with another, take changes); there is no
  automatic three-way merge or conflict view. Merged drafts record `merge_parent_id`.
- Row alignment needed no fallback: off-screen estimates correct as passages scroll in (documents are ≤ ~40 passages).
