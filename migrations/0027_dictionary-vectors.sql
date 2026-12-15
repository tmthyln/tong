-- Semantic dictionary search (issue #17): which CEDICT entries have a vector in
-- the DICT_VECTORS Vectorize index (tong-dictionary), and of which text.
--
-- The index is shared by local dev and production (remote binding) while D1 entry
-- ids differ between them, so vectors are keyed by a stable hash of the entry
-- (vector_key = sha1(source|traditional|simplified|pinyin)) and each database maps
-- keys back to its own ids here. No foreign key: a CEDICT refresh deletes entries,
-- and the vectors workflow needs the orphaned keys to delete their vectors.
CREATE TABLE dictionary_entry_vector (
  vector_key  TEXT PRIMARY KEY,
  entry_id    INTEGER NOT NULL,
  -- sha1 of the embedded text + DICT_VECTORS_VERSION: re-embedded when it changes
  text_hash   TEXT NOT NULL,
  -- the vector's `kind` metadata (char | word | idiom | name): re-upserted when the rule changes
  kind        TEXT,
  embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_dictionary_entry_vector_entry ON dictionary_entry_vector (entry_id);

CREATE TABLE dictionary_vectors_job (
  id           TEXT PRIMARY KEY,
  status       TEXT NOT NULL DEFAULT 'running',  -- running | completed | failed
  stage        TEXT,                              -- planning | embedding | cleanup
  total        INTEGER,
  processed    INTEGER NOT NULL DEFAULT 0,
  removed      INTEGER NOT NULL DEFAULT 0,
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  error        TEXT
);
