import type { PurgeRetiredSourceRootsInput } from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"

/**
 * Deletes what earlier releases left that nothing reads: the roots they retired, the deletions they
 * recorded, the candidates that were never published, and the versions this empties. Rows go before
 * the root they reference, and roots before their version. This release leaves none of it, so once
 * a project is drained each pass only finds that out. The migration abandons the candidates it
 * finds; one left `staging` or `ready` came after it, from a worker that was not stopped.
 *
 * It runs for one release. To delete in the next one, whose migration deletes what is left:
 * - this file, `purgeRetired` and `PurgeRetiredSourceRootsInput` in core's `storage/ontology/sources.ts`,
 *   and `purgeRetiredSources` in `maintenance/ontology-maintenance.ts`;
 * - `ontology_source_roots.retired_at` and `deleted`, with every filter on them, and `staging_ordinal`;
 * - the columns of `ontology_sources` that nothing reads (`PgOntologySourceRow` lists those in use);
 * - the table `ontology_commit_touches`, and its line in `branches/tables.ts`.
 *
 * `superseded` versions are no leftover: the live roots they hold are still the source's
 * (`source-roots.ts`).
 */
export async function purgeRetiredSourceRoots(
  sql: SQLClient,
  input: PurgeRetiredSourceRootsInput
): Promise<number> {
  let remaining = input.limit

  const rows = await sql`
    DELETE FROM ontology_source_rows WHERE ctid = ANY(ARRAY(
      SELECT rows.ctid FROM (${unreadRoots(sql, input.projectId)}) AS roots
      JOIN ontology_source_rows AS rows ON rows.root_id = roots.id
      LIMIT ${remaining}
    ))
  `
  remaining -= rows.count
  if (remaining === 0) return input.limit

  // Every unread root has lost its rows: the delete above was short of its limit.
  const roots = await sql`
    DELETE FROM ontology_source_roots WHERE id = ANY(ARRAY(
      SELECT roots.id FROM (${unreadRoots(sql, input.projectId)}) AS roots LIMIT ${remaining}
    ))
  `
  remaining -= roots.count
  if (remaining === 0) return input.limit

  const versions = await sql`
    DELETE FROM ontology_sources WHERE version_id = ANY(ARRAY(
      SELECT version_id FROM ontology_sources AS versions
      WHERE project_id = ${input.projectId} AND status <> 'active'
        AND NOT EXISTS (
          SELECT 1 FROM ontology_source_roots AS roots
          WHERE roots.version_id = versions.version_id
        )
      LIMIT ${remaining}
    ))
  `
  return input.limit - remaining + versions.count
}

/** Roots no reader finds, each once: retired ones by their index, a candidate's by its version. */
function unreadRoots(sql: SQLClient, projectId: string) {
  return sql`
    SELECT id FROM ontology_source_roots
    WHERE project_id = ${projectId} AND retired_at IS NOT NULL
    UNION ALL
    SELECT roots.id FROM ontology_sources AS versions
    JOIN ontology_source_roots AS roots ON roots.version_id = versions.version_id
    WHERE versions.project_id = ${projectId}
      AND versions.status IN ('abandoned', 'staging', 'ready')
      AND roots.retired_at IS NULL
  `
}
