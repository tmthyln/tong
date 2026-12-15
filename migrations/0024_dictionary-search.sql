-- Migration number: 0024 	 2026-12-14

-- Dictionary search: normalised pinyin, word frequencies, per-character data.

-- Normalised pinyin as virtual generated columns: always in step with `pinyin`,
-- so neither a backfill nor a CEDICT-refresh change is needed.
--   pinyin_norm   'Nu:3 er2' → 'nv3 er2'   (lowercase, ü as v, ' , ' / ' · ' dropped)
--   pinyin_plain  'Ni3 hao3' → 'nihao'     (also toneless and unspaced; indexed)
-- Keep pinyin_plain in step with plainPinyin() in shared/dictionary/pinyin.ts.
ALTER TABLE dictionary_entry ADD COLUMN pinyin_norm TEXT GENERATED ALWAYS AS (
  replace(replace(replace(lower(pinyin), 'u:', 'v'), ' , ', ' '), ' · ', ' ')
) VIRTUAL;

ALTER TABLE dictionary_entry ADD COLUMN pinyin_plain TEXT GENERATED ALWAYS AS (
  replace(replace(replace(replace(replace(replace(replace(replace(replace(
    replace(lower(pinyin), 'u:', 'v'),
    ' ', ''), '1', ''), '2', ''), '3', ''), '4', ''), '5', ''), ',', ''), '·', ''), '-', '')
) VIRTUAL;

CREATE INDEX idx_dictionary_entry_pinyin_plain ON dictionary_entry (pinyin_plain);

-- Headwords without name dots / idiom commas ('亚当·斯密' → '亚当斯密'), the form
-- queries are matched against (keep in step with headwordKey() in server/lib/dictionary/entries.ts).
ALTER TABLE dictionary_entry ADD COLUMN simplified_key TEXT GENERATED ALWAYS AS (
  replace(replace(replace(replace(simplified, '·', ''), '・', ''), '，', ''), ',', '')
) VIRTUAL;

ALTER TABLE dictionary_entry ADD COLUMN traditional_key TEXT GENERATED ALWAYS AS (
  replace(replace(replace(replace(traditional, '·', ''), '・', ''), '，', ''), ',', '')
) VIRTUAL;

CREATE INDEX idx_dictionary_entry_simplified_key ON dictionary_entry (simplified_key);
CREATE INDEX idx_dictionary_entry_traditional_key ON dictionary_entry (traditional_key);

-- Word frequencies (jieba's dict.txt, simplified script) for ranking results and
-- scoring segmentations. Joined on dictionary_entry.simplified.
CREATE TABLE dictionary_word_freq (
  word TEXT PRIMARY KEY,
  freq INTEGER NOT NULL
) WITHOUT ROWID;

-- Per-character data for structural search (Unihan: kTotalStrokes, kRSUnicode)
-- plus a character frequency (summed frequency of the words containing it;
-- traditional characters inherit their simplified form's).
CREATE TABLE char_info (
  character       TEXT PRIMARY KEY,
  codepoint       TEXT NOT NULL,
  strokes         INTEGER,
  radical         INTEGER,   -- Kangxi radical number 1–214
  radical_strokes INTEGER,   -- strokes beyond the radical
  freq            INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX char_info_strokes ON char_info (strokes);
CREATE INDEX char_info_radical ON char_info (radical, radical_strokes);

CREATE TABLE char_data_refresh_job (
  id           TEXT PRIMARY KEY,
  status       TEXT NOT NULL DEFAULT 'running',  -- running | completed | failed
  stage        TEXT,                              -- frequencies | characters | finishing
  total        INTEGER,
  processed    INTEGER NOT NULL DEFAULT 0,
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  error        TEXT
);

-- How often each reading of a character is used, so a polyphonic character's
-- word frequency can be split between its dictionary entries (说 shuo1 vs shui4).
-- weight = summed frequency (+1) of the dictionary words using that reading;
-- share  = weight / total weight of the character. Filled by refresh-char-data.
CREATE TABLE char_reading (
  character TEXT NOT NULL,
  reading   TEXT NOT NULL,   -- toned syllable as in pinyin_norm: 'shui4', 'lv4'
  weight    REAL NOT NULL,
  share     REAL NOT NULL,
  PRIMARY KEY (character, reading)
) WITHOUT ROWID;
