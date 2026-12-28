-- When a comment's author last changed its words.
ALTER TABLE artifact_comments ADD COLUMN edited_at TIMESTAMPTZ;
