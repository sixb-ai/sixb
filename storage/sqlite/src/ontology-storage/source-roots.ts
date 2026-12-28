import type { Database } from "bun:sqlite"
import type { ProjectionEntityRef } from "@sixb/core/internal/materialization"
import { projectionEntityKey } from "@sixb/core/internal/materialization"
import { sourceEntityColumns } from "@sixb/core/internal/ontology-storage-provider"
import { canonicalJson, type SqliteOntologySourceAssertionRow } from "./shared"

/**
 * Source storage in three levels: a source (`ontology_sources`, one per projection), its roots (one
 * per logical dataset row, keyed by the canonical entity key) and their rows (what each root
 * asserts). A root is in the table exactly while the source asserts it.
 */

/** The columns `storedSourceAssertion` reads, over `sources`, `roots` and `rows`. */
export const SOURCE_ASSERTION_COLUMNS = `sources.source_id, roots.root_key, rows.entity_kind,
  rows.object_type_id, rows.primary_id, rows.source_type_id, rows.source_primary_id, rows.link_id,
  rows.target_type_id, rows.target_primary_id, rows.payload`

/**
 * Keeps `rows` to those of one project, joined as `roots`; binds the project id. CROSS JOIN keeps
 * it a filter on the rows already selected: as a plain JOIN, SQLite may start from every root of
 * the project instead.
 */
export const PROJECT_SOURCE_ROWS_JOIN = `
  CROSS JOIN ontology_source_roots AS roots ON roots.id = rows.root_id AND roots.project_id = ?`

/** `PROJECT_SOURCE_ROWS_JOIN`, with the source each root belongs to as `sources`. */
export const SOURCE_ROWS_JOIN = `${PROJECT_SOURCE_ROWS_JOIN}
  CROSS JOIN ontology_sources AS sources ON sources.version_id = roots.version_id`

/** The typed identity of `rows` equals the one requested (`IS` matches NULLs). */
const ENTITY_MATCH = `rows.entity_kind = requested.entity_kind
  AND rows.object_type_id IS requested.object_type_id
  AND rows.primary_id IS requested.primary_id
  AND rows.source_type_id IS requested.source_type_id
  AND rows.source_primary_id IS requested.source_primary_id
  AND rows.link_id IS requested.link_id
  AND rows.target_type_id IS requested.target_type_id
  AND rows.target_primary_id IS requested.target_primary_id`

const REQUESTED_ENTITY = `json_extract(value, '$.entityKind') AS entity_kind,
  json_extract(value, '$.objectTypeId') AS object_type_id,
  json_extract(value, '$.primaryId') AS primary_id,
  json_extract(value, '$.sourceTypeId') AS source_type_id,
  json_extract(value, '$.sourcePrimaryId') AS source_primary_id,
  json_extract(value, '$.linkId') AS link_id,
  json_extract(value, '$.targetTypeId') AS target_type_id,
  json_extract(value, '$.targetPrimaryId') AS target_primary_id`

/** An entity's own key, and for a link the key of the object root that may assert it. */
function requestedEntity(ref: ProjectionEntityRef) {
  const key = projectionEntityKey(ref)
  return {
    entityKind: ref.kind,
    ...sourceEntityColumns(ref),
    rootKeys:
      ref.kind === "object"
        ? [key]
        : [key, projectionEntityKey({ kind: "object", ref: ref.ref.source })],
  }
}

/** The assertions of `refs`, whichever source makes them. */
export function activeSourceRows(
  db: Database,
  projectId: string,
  refs: readonly ProjectionEntityRef[]
): SqliteOntologySourceAssertionRow[] {
  const requested = refs.flatMap((ref) => {
    const { rootKeys, ...entity } = requestedEntity(ref)
    return rootKeys.map((rootKey) => ({ ...entity, rootKey }))
  })
  return db
    .query(
      `WITH requested AS (
    SELECT DISTINCT json_extract(value, '$.rootKey') AS root_key, ${REQUESTED_ENTITY}
    FROM json_each(?)
  ) SELECT ${SOURCE_ASSERTION_COLUMNS} FROM requested
    CROSS JOIN ontology_source_roots AS roots ON roots.project_id = ?
      AND roots.root_key = requested.root_key
    CROSS JOIN ontology_sources AS sources ON sources.version_id = roots.version_id
    CROSS JOIN ontology_source_rows AS rows ON rows.root_id = roots.id AND ${ENTITY_MATCH}`
    )
    .all(canonicalJson(requested), projectId) as SqliteOntologySourceAssertionRow[]
}
