-- Migration number: 0030   2026-12-20

-- Translation history as a tree, in document-wide streams
-- (docs/superpowers/specs/2026-12-20-collaborative-translation-editor-design.md §3).
--
-- Main is implicit: its drafts have stream_id NULL, so every existing draft and every reader of "the translation" stays
-- on main. Other streams (a human-only practice stream, an AI stream) are rows here; a stream either starts empty or
-- follows the stream it was forked from (forked_from NULL = main) until a passage is first edited in it.
--
-- ALTER TABLE ADD COLUMN, never a table rebuild: dropping translation_chunk would cascade (see 0003).

CREATE TABLE translation_stream (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES document (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'ai')),
  owner TEXT,
  forked_from INTEGER REFERENCES translation_stream (id) ON DELETE SET NULL,
  starts_empty INTEGER NOT NULL DEFAULT 0,
  date_created TEXT NOT NULL,
  UNIQUE (document_id, name)
);
CREATE INDEX idx_translation_stream_document ON translation_stream (document_id);

ALTER TABLE translation_chunk ADD COLUMN stream_id INTEGER REFERENCES translation_stream (id) ON DELETE CASCADE;
-- the draft this one was written from (the head it edited), and for a merge the other stream's head
ALTER TABLE translation_chunk ADD COLUMN parent_id INTEGER REFERENCES translation_chunk (id) ON DELETE SET NULL;
ALTER TABLE translation_chunk ADD COLUMN merge_parent_id INTEGER REFERENCES translation_chunk (id) ON DELETE SET NULL;

-- Existing history is one chain per chunk, in draft-number order.
UPDATE translation_chunk SET parent_id = (
  SELECT p.id FROM translation_chunk p
  WHERE p.text_chunk_id = translation_chunk.text_chunk_id AND p.draft_number < translation_chunk.draft_number
  ORDER BY p.draft_number DESC LIMIT 1
);

CREATE INDEX idx_translation_chunk_stream ON translation_chunk (text_chunk_id, stream_id, draft_number);
