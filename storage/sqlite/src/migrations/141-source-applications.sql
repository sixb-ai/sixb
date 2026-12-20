-- A projection run applies a dataset version in several commits. Until the last one, its source
-- says which run is applying it, and which versions it holds part of.
ALTER TABLE ontology_sources ADD COLUMN applying TEXT CHECK (json_valid(applying));

-- Roots no longer follow each other in the order their run staged them, so nothing numbers them.
-- SQLite cannot drop a constraint, so the table is rebuilt.
CREATE TABLE ontology_source_roots_unordered (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES ontology_sources (version_id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  root_key TEXT NOT NULL,
  staging_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (staging_ordinal >= 0),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  retired_at TEXT,
  assertions_hash TEXT,
  CONSTRAINT ontology_source_roots_key UNIQUE (version_id, root_key)
);
INSERT INTO ontology_source_roots_unordered (
  id, version_id, project_id, root_key, staging_ordinal, deleted, retired_at, assertions_hash
)
SELECT id, version_id, project_id, root_key, staging_ordinal, deleted, retired_at, assertions_hash
FROM ontology_source_roots;
DROP TABLE ontology_source_roots;
ALTER TABLE ontology_source_roots_unordered RENAME TO ontology_source_roots;

CREATE INDEX idx_ontology_source_roots_live
  ON ontology_source_roots (project_id, root_key) WHERE retired_at IS NULL AND deleted = 0;
CREATE INDEX idx_ontology_source_roots_retired
  ON ontology_source_roots (project_id, retired_at) WHERE retired_at IS NOT NULL;
