-- A root keeps what its assertions hash to, so a read of the whole version stages only the roots
-- that changed, as a delta of the active source. NULL counts as changed: roots staged before this
-- keep it, and a migration that rewrites a root's rows sets it.
ALTER TABLE ontology_source_roots ADD COLUMN assertions_hash TEXT;

-- Whether a candidate was staged from a read of the whole version as a delta of its base: a retry
-- resumes it only from a read of the same kind, whose roots come in the same order.
ALTER TABLE ontology_sources ADD COLUMN whole_version INTEGER NOT NULL DEFAULT 0 CHECK (whole_version IN (0, 1));
