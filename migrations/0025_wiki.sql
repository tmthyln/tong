-- Migration number: 0025 	 2026-12-14

-- Knowledge-graph-backed wiki (docs/superpowers/specs/2026-12-14-knowledge-wiki-design.md).
-- One wiki per knowledge scope; pages are generated from the scope's graph and
-- source passages, never hand-edited. Revisions are immutable.

CREATE TABLE wiki_config (
  knowledge_scope_id INTEGER PRIMARY KEY REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'en',
  strategy TEXT NOT NULL DEFAULT 'kg-cover',
  model TEXT,
  steering TEXT,
  -- JSON array of node type names excluded from page selection.
  excluded_types_json TEXT NOT NULL DEFAULT '["STATE","TIME.ABSOLUTE","TIME.INTERVAL"]',
  date_modified TEXT
);

-- A page is bound to a wiki entity (scope entity or unpromoted document entity).
-- Entity ids churn when coreference / scope promotion re-run, so the label, type
-- and aliases are kept to re-bind the page by alias overlap.
CREATE TABLE wiki_page (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER NOT NULL REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  entity_id INTEGER,
  entity_label TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_aliases_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  steering TEXT,
  -- pending | generating | ready | failed
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  current_revision_id INTEGER,
  date_created TEXT NOT NULL,
  date_modified TEXT
);
CREATE INDEX idx_wiki_page_scope ON wiki_page (knowledge_scope_id);
CREATE INDEX idx_wiki_page_scope_label ON wiki_page (knowledge_scope_id, entity_type, entity_label);

CREATE TABLE wiki_revision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL REFERENCES wiki_page (id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  -- full | feedback | stale-sections
  mode TEXT NOT NULL,
  content_md TEXT NOT NULL,
  infobox_json TEXT NOT NULL DEFAULT '[]',
  -- Passages, facts, entities and editor notes the revision was written from,
  -- so citations stay inspectable after the graph or chunks change.
  context_json TEXT NOT NULL,
  strategy TEXT NOT NULL,
  model TEXT NOT NULL,
  steering_json TEXT NOT NULL DEFAULT '{}',
  feedback_ids_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  date_created TEXT NOT NULL,
  UNIQUE (page_id, revision_number)
);

CREATE TABLE wiki_section (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  revision_id INTEGER NOT NULL REFERENCES wiki_revision (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  heading TEXT,
  content_md TEXT NOT NULL,
  -- [{ text, citations: ['E3','U1'], links: [entityId], verdict }]
  sentences_json TEXT NOT NULL DEFAULT '[]',
  -- [{ key, fp }]: graph facts the section was written from (staleness).
  facts_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE (revision_id, ordinal)
);

CREATE TABLE wiki_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL REFERENCES wiki_page (id) ON DELETE CASCADE,
  revision_id INTEGER REFERENCES wiki_revision (id) ON DELETE SET NULL,
  section_ordinal INTEGER,
  quote TEXT,
  -- correction | suggestion | question
  kind TEXT NOT NULL DEFAULT 'suggestion',
  comment TEXT NOT NULL,
  -- open | applied | dismissed
  status TEXT NOT NULL DEFAULT 'open',
  applied_revision_id INTEGER REFERENCES wiki_revision (id) ON DELETE SET NULL,
  created_by TEXT,
  date_created TEXT NOT NULL
);
CREATE INDEX idx_wiki_feedback_page ON wiki_feedback (page_id, status);
