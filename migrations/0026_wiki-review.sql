-- Migration number: 0026 	 2026-12-15

-- Wiki change propagation (spec §6): per-scope fact snapshots, a review per
-- touched page (none / revise / rewrite), and why each revision exists.

-- The scope's fact map ({key: fingerprint}) as of its last review, plus the
-- fingerprint of the newest unreviewed map for the two-sweep debounce.
CREATE TABLE wiki_scope_state (
  knowledge_scope_id INTEGER PRIMARY KEY REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  facts_json TEXT NOT NULL,
  facts_fp TEXT NOT NULL,
  pending_fp TEXT,
  date_reviewed TEXT,
  date_checked TEXT
);

CREATE TABLE wiki_review (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_scope_id INTEGER NOT NULL REFERENCES knowledge_scope (id) ON DELETE CASCADE,
  -- NULL for scope-level items (newly eligible entities).
  page_id INTEGER REFERENCES wiki_page (id) ON DELETE CASCADE,
  -- graph-change | manual
  trigger TEXT NOT NULL,
  -- { added, removed, changed, lines, chunkIds, newEntities? }
  delta_json TEXT NOT NULL,
  -- none | revise | rewrite | suggest (NULL until assessed)
  decision TEXT,
  sections_json TEXT NOT NULL DEFAULT '[]',
  rationale TEXT,
  -- pending | assessed | queued | applying | applied | dismissed | failed
  status TEXT NOT NULL DEFAULT 'pending',
  revision_id INTEGER REFERENCES wiki_revision (id) ON DELETE SET NULL,
  model TEXT,
  error TEXT,
  date_created TEXT NOT NULL,
  date_resolved TEXT
);
CREATE INDEX idx_wiki_review_scope ON wiki_review (knowledge_scope_id, status);
CREATE INDEX idx_wiki_review_page ON wiki_review (page_id);

-- auto | revise-only | manual
ALTER TABLE wiki_config ADD COLUMN review_policy TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE wiki_revision ADD COLUMN review_id INTEGER REFERENCES wiki_review (id) ON DELETE SET NULL;
