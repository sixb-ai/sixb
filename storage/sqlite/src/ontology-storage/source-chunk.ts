import type { Database } from "bun:sqlite"
import type { OntologyLinkRef, ProjectionSourceRef } from "@sixb/core/internal/materialization"
import { projectionEntityKey } from "@sixb/core/internal/materialization"
import {
  assertSourceApplying,
  assertSourceChunk,
  sourceAssertionPayload,
  sourceEntityColumns,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  ListCreatedObjectsInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  OntologySourceRecord,
  ReadSourceRootsInput,
  SourceRootWrite,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "@sixb/core/storage"
import {
  canonicalJson,
  linkRefFromColumns,
  type SqliteOntologySourceRow,
  sourceRecord,
} from "./shared"
import { PUBLISHED } from "./source-roots"

interface SourceOwner {
  readonly projectId: string
  readonly source: ProjectionSourceRef
}

interface LiveRootRow {
  readonly id: number
  readonly version_id: number
  readonly root_key: string
  readonly assertions_hash: string | null
}

export interface LiveRootCursor {
  readonly versionId: number
  readonly rootKey: string
}

/** A page of a source's live roots, walking each version's keys once. */
export function liveRootPage(
  db: Database,
  input: SourceOwner & { readonly pageRows: number },
  after: LiveRootCursor
): { readonly roots: readonly LiveSourceRoot[]; readonly next: LiveRootCursor | null } {
  const rows = db
    .query(
      `SELECT roots.version_id, roots.root_key, roots.assertions_hash
       FROM ontology_sources AS versions
       CROSS JOIN ontology_source_roots AS roots ON roots.version_id = versions.version_id
       WHERE versions.project_id = ? AND versions.source_id = ? AND versions.status IN ${PUBLISHED}
         AND (roots.version_id, roots.root_key) > (?, ?)
         AND roots.retired_at IS NULL AND roots.deleted = 0
       ORDER BY roots.version_id, roots.root_key
       LIMIT ?`
    )
    .all(
      input.projectId,
      input.source.projectionId,
      after.versionId,
      after.rootKey,
      input.pageRows
    ) as LiveRootRow[]
  const last = rows.length === input.pageRows ? rows.at(-1) : undefined
  return {
    roots: rows.map((row) => ({ rootKey: row.root_key, assertionsHash: row.assertions_hash })),
    next: last ? { versionId: last.version_id, rootKey: last.root_key } : null,
  }
}

export function readStoredRoots(
  db: Database,
  input: ReadSourceRootsInput
): readonly StoredSourceRoot[] {
  const links = db.query(
    `SELECT * FROM ontology_source_rows WHERE root_id = ? AND entity_kind = 'link'`
  )
  return [...new Set(input.roots.map(projectionEntityKey))].flatMap((rootKey) => {
    const root = findLiveRoot(db, input, rootKey)
    if (!root) return []
    return [
      {
        rootKey,
        assertionsHash: root.assertions_hash,
        links: (links.all(root.id) as SourceLinkRow[]).map(sourceLinkRef),
      },
    ]
  })
}

export function listScopeLinks(
  db: Database,
  input: ListSourceScopeLinksInput
): readonly OntologyLinkRef[] {
  // The scopes drive the lookup: CROSS JOIN keeps SQLite from starting with every live root.
  const rows = db
    .query(
      `SELECT rows.* FROM json_each(?) AS requested
       CROSS JOIN ontology_source_rows AS rows ON rows.entity_kind = 'link'
         AND rows.source_type_id = json_extract(requested.value, '$.sourceTypeId')
         AND rows.source_primary_id = json_extract(requested.value, '$.sourceId')
         AND rows.link_id = json_extract(requested.value, '$.linkId')
       CROSS JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
         AND roots.project_id = ? AND roots.retired_at IS NULL AND roots.deleted = 0
       CROSS JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
         AND versions.source_id = ? AND versions.status IN ${PUBLISHED}`
    )
    .all(
      canonicalJson(
        input.scopes.map(({ source, linkId }) => ({
          sourceTypeId: source.objectTypeId,
          sourceId: source.primaryId,
          linkId,
        }))
      ),
      input.projectId,
      input.source.projectionId
    ) as SourceLinkRow[]
  return rows.map(sourceLinkRef)
}

export function createdObjectIds(db: Database, input: ListCreatedObjectsInput): readonly string[] {
  const rows = db
    .query(
      `SELECT overrides.primary_id FROM ontology_object_overrides AS overrides
       WHERE overrides.project_id = ? AND overrides.object_type_id = ?
         AND json_extract(overrides.value, '$.kind') = 'create'
         AND overrides.updated_at < ? AND overrides.primary_id > ?
         AND NOT EXISTS (
           SELECT 1 FROM ontology_source_roots AS live
           JOIN ontology_sources AS versions ON versions.version_id = live.version_id
           WHERE live.project_id = overrides.project_id
             AND live.root_key
               = json_array('object', overrides.object_type_id, overrides.primary_id)
             AND live.retired_at IS NULL AND live.deleted = 0
             AND versions.status IN ${PUBLISHED}
         )
       ORDER BY overrides.primary_id
       LIMIT ?`
    )
    .all(
      input.projectId,
      input.objectTypeId,
      input.editedBefore,
      input.after ?? "",
      input.limit
    ) as { readonly primary_id: string }[]
  return rows.map((row) => row.primary_id)
}

/**
 * Writes a chunk. A root the source holds is changed where it is, whichever version holds it; a
 * new one joins the active version. A removed root leaves nothing behind.
 */
export function writeSourceChunk(db: Database, input: WriteSourceChunkInput): void {
  assertSourceChunk(input)
  if (input.step.kind === "continues") {
    assertSourceApplying(activeSource(db, input), input)
  } else {
    moveSource(db, input)
  }

  for (const root of input.deletes) {
    const live = findLiveRoot(db, input, projectionEntityKey(root))
    if (live) deleteRoot(db, live.id)
  }

  const versionId = activeSourceRow(db, input)!.version_id
  for (const write of input.writes) writeRoot(db, input, versionId, write)
}

function findLiveRoot(db: Database, owner: SourceOwner, rootKey: string): LiveRootRow | null {
  return db
    .query(
      `SELECT roots.* FROM ontology_source_roots AS roots
       CROSS JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
       WHERE roots.project_id = ? AND roots.root_key = ?
         AND roots.retired_at IS NULL AND roots.deleted = 0
         AND versions.source_id = ? AND versions.status IN ${PUBLISHED}`
    )
    .get(owner.projectId, rootKey, owner.source.projectionId) as LiveRootRow | null
}

function activeSourceRow(db: Database, owner: SourceOwner): SqliteOntologySourceRow | null {
  return db
    .query(
      `SELECT * FROM ontology_sources
       WHERE project_id = ? AND source_id = ? AND status = 'active'`
    )
    .get(owner.projectId, owner.source.projectionId) as SqliteOntologySourceRow | null
}

function activeSource(db: Database, owner: SourceOwner): OntologySourceRecord | null {
  const row = activeSourceRow(db, owner)
  return row && sourceRecord(row)
}

/**
 * The source's record, created by its first run. Until a run closes it, a source that was whole
 * keeps saying what it was.
 */
function moveSource(db: Database, input: WriteSourceChunkInput): void {
  const { step, datasetVersion, committedAt } = input
  const applying = step.kind === "opens" ? step.applying : null
  const identity =
    applying && !applying.first
      ? ""
      : `projection_run_id = excluded.projection_run_id,
         projection_kind = excluded.projection_kind,
         dataset_id = excluded.dataset_id,
         dataset_version_id = excluded.dataset_version_id,
         dataset_version_created_at = excluded.dataset_version_created_at,
         projection_revision = excluded.projection_revision,
         ownership_hash = excluded.ownership_hash,
         ontology_revision = excluded.ontology_revision,
         assertion_revision = excluded.assertion_revision,`
  db.query(
    `INSERT INTO ontology_sources (
       project_id, source_id, materialization_id, projection_run_id, projection_kind, protocol,
       status, dataset_id, dataset_version_id, dataset_version_created_at, projection_revision,
       ownership_hash, ontology_revision, assertion_revision, applying, root_count,
       assertion_count, created_at, ready_at, activated_at, last_commit_id, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'replacement', 'active', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, source_id) WHERE status = 'active' DO UPDATE SET
       ${identity}
       applying = excluded.applying,
       last_commit_id = excluded.last_commit_id,
       updated_at = MAX(ontology_sources.updated_at, excluded.updated_at)`
  ).run(
    input.projectId,
    input.source.projectionId,
    input.commitId,
    input.projectionRunId,
    input.projectionKind,
    datasetVersion.datasetId,
    datasetVersion.versionId,
    datasetVersion.createdAt,
    input.projectionRevision,
    input.ownershipHash,
    input.ontologyRevision,
    input.assertionRevision,
    applying ? canonicalJson(applying) : null,
    committedAt,
    committedAt,
    committedAt,
    input.commitId,
    committedAt
  )
}

function writeRoot(
  db: Database,
  owner: SourceOwner,
  versionId: number,
  write: SourceRootWrite
): void {
  const rootKey = projectionEntityKey(write.root)
  const live = findLiveRoot(db, owner, rootKey)
  const rootId = live ? live.id : addRoot(db, owner, versionId, rootKey)

  db.query(`UPDATE ontology_source_roots SET assertions_hash = ? WHERE id = ?`).run(
    write.assertionsHash,
    rootId
  )
  db.query(`DELETE FROM ontology_source_rows WHERE root_id = ?`).run(rootId)

  const insert = db.query(
    `INSERT INTO ontology_source_rows (
       root_id, entity_kind, object_type_id, primary_id, source_type_id, source_primary_id,
       link_id, target_type_id, target_primary_id, payload
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const assertion of write.assertions) {
    const columns = sourceEntityColumns(assertion)
    const payload = sourceAssertionPayload(assertion)
    insert.run(
      rootId,
      assertion.kind,
      columns.objectTypeId,
      columns.primaryId,
      columns.sourceTypeId,
      columns.sourcePrimaryId,
      columns.linkId,
      columns.targetTypeId,
      columns.targetPrimaryId,
      payload === null ? null : canonicalJson(payload)
    )
  }
}

/**
 * Earlier releases retired a root in place, so its key may still be taken by one that is no
 * longer live.
 */
function addRoot(db: Database, owner: SourceOwner, versionId: number, rootKey: string): number {
  const root = db
    .query(
      `INSERT INTO ontology_source_roots (version_id, project_id, root_key) VALUES (?, ?, ?)
       ON CONFLICT (version_id, root_key) DO UPDATE SET deleted = 0, retired_at = NULL
       RETURNING id`
    )
    .get(versionId, owner.projectId, rootKey) as { readonly id: number }
  return root.id
}

function deleteRoot(db: Database, rootId: number): void {
  db.query(`DELETE FROM ontology_source_rows WHERE root_id = ?`).run(rootId)
  db.query(`DELETE FROM ontology_source_roots WHERE id = ?`).run(rootId)
}

interface SourceLinkRow {
  readonly source_type_id: string
  readonly source_primary_id: string
  readonly link_id: string
  readonly target_type_id: string
  readonly target_primary_id: string
}

function sourceLinkRef(row: SourceLinkRow): OntologyLinkRef {
  return linkRefFromColumns({
    source_type_id: row.source_type_id,
    source_id: row.source_primary_id,
    link_id: row.link_id,
    target_type_id: row.target_type_id,
    target_id: row.target_primary_id,
  })
}
