-- Migration number: 0023   2026-12-02

-- Alignment classification (shared/alignment): the texts the alignment was
-- computed on (the server needs them to classify, to build the clef judge's
-- prompts and to brief the translation agent), the classification itself
-- (JSON AlignmentClassification: groups with types, issues, clef judgement),
-- and the keys of issues already handed to the translation agent.
ALTER TABLE chunk_alignment ADD COLUMN source_text TEXT;
ALTER TABLE chunk_alignment ADD COLUMN target_text TEXT;
ALTER TABLE chunk_alignment ADD COLUMN classification TEXT;
ALTER TABLE chunk_alignment ADD COLUMN followed_up TEXT;
