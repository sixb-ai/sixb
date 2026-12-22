-- A source was a chain of versions, each staged whole beside the one it replaced. A projection now
-- changes its source in place, commit by commit, so each source becomes one row: the live roots of
-- earlier versions join the active one, and what was only staged, replaced or planned goes.
CREATE TABLE ontology_sources_in_place (
  version_id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  projection_run_id TEXT NOT NULL,
  projection_kind TEXT NOT NULL CHECK (projection_kind IN ('object', 'link')),
  dataset_id TEXT NOT NULL,
  dataset_version_id TEXT NOT NULL,
  dataset_version_created_at TEXT NOT NULL,
  projection_revision TEXT NOT NULL,
  ownership_hash TEXT NOT NULL,
  ontology_revision TEXT NOT NULL,
  assertion_revision TEXT,
  -- The run applying a version in several commits, and the versions the source holds part of.
  applying TEXT CHECK (json_valid(applying)),
  created_at TEXT NOT NULL,
  last_commit_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, source_id),
  CHECK (created_at <= updated_at)
);
INSERT INTO ontology_sources_in_place (
  version_id, project_id, source_id, projection_run_id, projection_kind, dataset_id,
  dataset_version_id, dataset_version_created_at, projection_revision, ownership_hash,
  ontology_revision, assertion_revision, created_at, last_commit_id, updated_at
)
SELECT version_id, project_id, source_id, projection_run_id, projection_kind, dataset_id,
  dataset_version_id, dataset_version_created_at, projection_revision, ownership_hash,
  ontology_revision, assertion_revision, created_at, last_commit_id, updated_at
FROM ontology_sources WHERE status = 'active';

CREATE TABLE ontology_source_roots_in_place (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES ontology_sources (version_id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  root_key TEXT NOT NULL,
  assertions_hash TEXT,
  UNIQUE (version_id, root_key)
);
INSERT INTO ontology_source_roots_in_place (id, version_id, project_id, root_key, assertions_hash)
SELECT roots.id, source.version_id, roots.project_id, roots.root_key, roots.assertions_hash
FROM ontology_sources_in_place AS source
JOIN ontology_sources AS versions ON versions.project_id = source.project_id
  AND versions.source_id = source.source_id AND versions.status IN ('active', 'superseded')
JOIN ontology_source_roots AS roots ON roots.version_id = versions.version_id
WHERE roots.retired_at IS NULL AND roots.deleted = 0;

DELETE FROM ontology_source_rows
WHERE root_id NOT IN (SELECT id FROM ontology_source_roots_in_place);

DROP TABLE ontology_replacement_plan_work;
DROP TABLE ontology_replacement_plan_identities;
DROP TABLE ontology_replacement_plans;
DROP TABLE ontology_commit_touches;
DROP TABLE ontology_source_roots;
DROP TABLE ontology_sources;

ALTER TABLE ontology_sources_in_place RENAME TO ontology_sources;
ALTER TABLE ontology_source_roots_in_place RENAME TO ontology_source_roots;

CREATE INDEX idx_ontology_source_roots_key ON ontology_source_roots (project_id, root_key);

-- The objects whose links a run brings, or takes away, in commits of their own. Not a flag on a
-- root: an object that an edit created leaves too, and no root asserts it.
CREATE TABLE ontology_links_pending (
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  object_type_id TEXT NOT NULL,
  primary_id TEXT NOT NULL,
  PRIMARY KEY (project_id, source_id, object_type_id, primary_id)
) WITHOUT ROWID;

-- The links around one object are read a page at a time, in the order of these indexes: each goes on
-- to the far end of the link. The primary key of `links` already does so by source.
DROP INDEX idx_ontology_source_rows_link_source;
CREATE INDEX idx_ontology_source_rows_link_source
  ON ontology_source_rows (
    source_type_id, source_primary_id, link_id, target_type_id, target_primary_id
  )
  WHERE entity_kind = 'link';
DROP INDEX idx_ontology_source_rows_link_target;
CREATE INDEX idx_ontology_source_rows_link_target
  ON ontology_source_rows (
    target_type_id, target_primary_id, link_id, source_type_id, source_primary_id
  )
  WHERE entity_kind = 'link';
DROP INDEX idx_links_source;
DROP INDEX idx_links_target;
CREATE INDEX idx_links_target
  ON links (project_id, target_type_id, target_id, link_id, source_type_id, source_id);
DROP INDEX idx_ontology_link_overrides_target;
CREATE INDEX idx_ontology_link_overrides_target
  ON ontology_link_overrides (
    project_id, identity_kind, target_type_id, target_primary_id, link_id, source_type_id,
    source_primary_id
  );
