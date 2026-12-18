-- Migration number: 0029   2026-12-17

-- Scope entities belong to a knowledge scope, not to a document. Promotion used
-- to store the document that triggered it as source_document_id, which cascades
-- on document delete: deleting that document deleted the scope entity and,
-- through parent_id (ON DELETE CASCADE), every other document's entities and
-- chunk mentions under it. Promotion now stores NULL; clear existing rows.
-- (An UPDATE, not a table rebuild: dropping extracted_entity would cascade.)
UPDATE extracted_entity SET source_document_id = NULL
WHERE scope = 'scope' AND source_document_id IS NOT NULL;
