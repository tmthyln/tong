-- Migration number: 0028 	 2026-12-15

-- Wiki talk pages (spec §7): per-page threads where critiques land, people and
-- agents comment, and section drafts are proposed, accepted and incorporated.

CREATE TABLE wiki_talk_thread (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL REFERENCES wiki_page (id) ON DELETE CASCADE,
  -- The revision it was raised against, and where in it.
  revision_id INTEGER REFERENCES wiki_revision (id) ON DELETE SET NULL,
  section_ordinal INTEGER,
  section_heading TEXT,
  quote TEXT,
  -- critique | question | proposal | discussion
  kind TEXT NOT NULL DEFAULT 'critique',
  topic TEXT NOT NULL,
  -- open | accepted | incorporated | declined | resolved | outdated
  status TEXT NOT NULL DEFAULT 'open',
  -- A user id, or agent:verifier / agent:critic / agent:editor.
  author TEXT,
  -- Agents' dedupe key (e.g. verify:<sentence hash>), so an issue is raised once.
  fingerprint TEXT,
  -- The proposal post that was accepted, and the revision that incorporated it.
  accepted_post_id INTEGER,
  incorporated_revision_id INTEGER REFERENCES wiki_revision (id) ON DELETE SET NULL,
  date_created TEXT NOT NULL,
  date_updated TEXT NOT NULL
);
CREATE INDEX idx_wiki_talk_thread_page ON wiki_talk_thread (page_id, status);
CREATE INDEX idx_wiki_talk_thread_fp ON wiki_talk_thread (page_id, fingerprint);

CREATE TABLE wiki_talk_post (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES wiki_talk_thread (id) ON DELETE CASCADE,
  author TEXT,
  -- comment | proposal | status
  kind TEXT NOT NULL DEFAULT 'comment',
  body TEXT NOT NULL,
  -- agree | disagree | unsure (agents answering a critique)
  stance TEXT,
  -- { baseRevisionId, sections: [{ ordinal, heading, baseFp, md, sentences }], passages, support, invalidCitations }
  proposal_json TEXT,
  usage_json TEXT,
  date_created TEXT NOT NULL
);
CREATE INDEX idx_wiki_talk_post_thread ON wiki_talk_post (thread_id);

-- Feedback becomes talk: same ids, so wiki_revision.feedback_ids_json (now read
-- as talk thread ids) keeps pointing at the right items. wiki_feedback is kept
-- but no longer written.
INSERT INTO wiki_talk_thread (id, page_id, revision_id, section_ordinal, quote, kind, topic, status, author, incorporated_revision_id, date_created, date_updated)
SELECT id, page_id, revision_id, section_ordinal, quote,
       CASE kind WHEN 'question' THEN 'question' ELSE 'critique' END,
       substr(comment, 1, 120),
       CASE status WHEN 'applied' THEN 'incorporated' WHEN 'dismissed' THEN 'declined' ELSE 'open' END,
       created_by, applied_revision_id, date_created, date_created
FROM wiki_feedback;
INSERT INTO wiki_talk_post (thread_id, author, kind, body, date_created)
SELECT id, created_by, 'comment', comment, date_created FROM wiki_feedback;
