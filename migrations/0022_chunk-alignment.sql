-- Migration number: 0022   2026-12-01

-- Word alignment between a chunk's source text and its current translation
-- draft, computed in the browser (src/aligner/) and stored so it is not
-- recomputed. One row per chunk and aligner model; the hashes (SHA-256 hex of
-- the source text as rendered and of the draft) tell whether it is still current.
-- alignment: JSON {srcWords: [[start,end]...], tgtWords: [...], links: [[i,j,conf]...]}.
CREATE TABLE chunk_alignment (
  text_chunk_id INTEGER NOT NULL REFERENCES text_chunk (id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  target_hash TEXT NOT NULL,
  alignment TEXT NOT NULL,
  date_created TEXT NOT NULL,
  PRIMARY KEY (text_chunk_id, model)
);
