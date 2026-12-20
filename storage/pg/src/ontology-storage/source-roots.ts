import type { ProjectionEntityRef } from "@sixb/core/internal/materialization"
import { projectionEntityKey } from "@sixb/core/internal/materialization"
import { sourceEntityColumns } from "@sixb/core/internal/ontology-storage-provider"
import type { SQLClient } from "../pg-client"
import type { PgOntologySourceAssertionRow } from "./shared"
import { jsonParameter } from "./shared"

/**
 * Source storage in three levels: versions (`ontology_sources`), their roots (one per logical
 * dataset row, keyed by the canonical entity key) and their rows (what each root asserts).
 *
 * A source has one version, which its runs change in place. Earlier releases wrote one per run and
 * left the roots a run did not change in the version they came with, so a source upgraded from them
 * also has `superseded` versions, whose live roots are the source's as much as the active one's.
 * A root is live while its version is one of those, it is not retired and it is not a deletion:
 * this release deletes the roots it removes, and marks none. One live root per source and key.
 */
export const PUBLISHED = "('active', 'superseded')"

/** The columns `storedSourceAssertion` reads, over `versions`, `roots` and `rows`. */
export function sourceAssertionColumns(sql: SQLClient) {
  return sql.unsafe(`versions.source_id, roots.root_key, rows.entity_kind, rows.object_type_id,
    rows.primary_id, rows.source_type_id, rows.source_primary_id, rows.link_id,
    rows.target_type_id, rows.target_primary_id, rows.payload`)
}

/** Keeps `rows` to those of live roots in `projectId`, joined as `roots` and `versions`. */
export function liveSourceRowsJoin(sql: SQLClient, projectId: string) {
  return sql`
    JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
      AND roots.project_id = ${projectId} AND roots.retired_at IS NULL AND NOT roots.deleted
    JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
      AND versions.status IN ${sql.unsafe(PUBLISHED)}
  `
}

/** The typed identity of `rows` equals the one requested. */
const ENTITY_MATCH = `rows.entity_kind = requested.entity_kind
  AND rows.object_type_id IS NOT DISTINCT FROM requested.object_type_id
  AND rows.primary_id IS NOT DISTINCT FROM requested.primary_id
  AND rows.source_type_id IS NOT DISTINCT FROM requested.source_type_id
  AND rows.source_primary_id IS NOT DISTINCT FROM requested.source_primary_id
  AND rows.link_id IS NOT DISTINCT FROM requested.link_id
  AND rows.target_type_id IS NOT DISTINCT FROM requested.target_type_id
  AND rows.target_primary_id IS NOT DISTINCT FROM requested.target_primary_id`

const REQUESTED_ENTITY = `entity_kind TEXT, object_type_id TEXT, primary_id TEXT,
  source_type_id TEXT, source_primary_id TEXT, link_id TEXT, target_type_id TEXT,
  target_primary_id TEXT`

/** An entity's own key, and for a link the key of the object root that may assert it. */
function requestedEntity(ref: ProjectionEntityRef) {
  const columns = sourceEntityColumns(ref)
  const key = projectionEntityKey(ref)
  return {
    entity_kind: ref.kind,
    object_type_id: columns.objectTypeId,
    primary_id: columns.primaryId,
    source_type_id: columns.sourceTypeId,
    source_primary_id: columns.sourcePrimaryId,
    link_id: columns.linkId,
    target_type_id: columns.targetTypeId,
    target_primary_id: columns.targetPrimaryId,
    root_keys:
      ref.kind === "object"
        ? [key]
        : [key, projectionEntityKey({ kind: "object", ref: ref.ref.source })],
  }
}

/** The live assertions of `refs`, whichever source asserts them. */
export function activeSourceRows(
  sql: SQLClient,
  projectId: string,
  refs: readonly ProjectionEntityRef[]
) {
  const requested = refs.flatMap((ref) => {
    const { root_keys, ...entity } = requestedEntity(ref)
    return root_keys.map((root_key) => ({ ...entity, root_key }))
  })
  return sql<PgOntologySourceAssertionRow[]>`
    SELECT ${sourceAssertionColumns(sql)}
    FROM jsonb_to_recordset(${jsonParameter(sql, requested)})
      AS requested(root_key TEXT, ${sql.unsafe(REQUESTED_ENTITY)})
    JOIN ontology_source_roots AS roots ON roots.project_id = ${projectId}
      AND roots.root_key = requested.root_key AND roots.retired_at IS NULL AND NOT roots.deleted
    JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
      AND versions.status IN ${sql.unsafe(PUBLISHED)}
    JOIN ontology_source_rows AS rows ON rows.root_id = roots.id AND ${sql.unsafe(ENTITY_MATCH)}
  `
}
