import type { Database } from "bun:sqlite"
import type {
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionSourceRef,
} from "@sixb/core/internal/materialization"
import { projectionEntityKey } from "@sixb/core/internal/materialization"
import {
  assertSourceApplying,
  assertSourceChunk,
  sourceAssertionPayload,
  sourceEntityColumns,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  ListCreatedObjectsInput,
  ListLinksPendingInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  ReadSourceRootsInput,
  SourceRootWrite,
  SourceScopeLink,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "@sixb/core/storage"
import {
  canonicalJson,
  linkRefFromColumns,
  objectRefFromColumns,
  type SqliteOntologySourceRow,
  sourceRecord,
} from "./shared"

interface SourceOwner {
  readonly projectId: string
  readonly source: ProjectionSourceRef
}

interface SourceRootRow {
  readonly id: number
  readonly root_key: string
  readonly assertions_hash: string | null
}

export function findSource(db: Database, owner: SourceOwner): SqliteOntologySourceRow | null {
  return db
    .query(`SELECT * FROM ontology_sources WHERE project_id = ? AND source_id = ?`)
    .get(owner.projectId, owner.source.projectionId) as SqliteOntologySourceRow | null
}

/** A page of a source's roots, by key. */
export function rootPage(
  db: Database,
  input: SourceOwner & { readonly pageRows: number },
  after: string
): readonly LiveSourceRoot[] {
  const rows = db
    .query(
      `SELECT id, root_key, assertions_hash FROM ontology_source_roots
       WHERE version_id = ? AND root_key > ?
       ORDER BY root_key
       LIMIT ?`
    )
    .all(findSource(db, input)?.version_id ?? null, after, input.pageRows) as SourceRootRow[]
  return rows.map((row) => ({ rootKey: row.root_key, assertionsHash: row.assertions_hash }))
}

export function readStoredRoots(
  db: Database,
  input: ReadSourceRootsInput
): readonly StoredSourceRoot[] {
  const versionId = findSource(db, input)?.version_id
  if (versionId === undefined) return []

  const links = db.query(
    `SELECT * FROM ontology_source_rows WHERE root_id = ? AND entity_kind = 'link'`
  )
  return [...new Set(input.roots.map(projectionEntityKey))].flatMap((rootKey) => {
    const root = findRoot(db, versionId, rootKey)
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
): readonly SourceScopeLink[] {
  // The scopes drive the lookup: CROSS JOIN keeps SQLite from starting with every root.
  const rows = db
    .query(
      `SELECT rows.*, sources.source_id FROM json_each(?) AS requested
       CROSS JOIN ontology_source_rows AS rows ON rows.entity_kind = 'link'
         AND rows.source_type_id = json_extract(requested.value, '$.sourceTypeId')
         AND rows.source_primary_id = json_extract(requested.value, '$.sourceId')
         AND rows.link_id = json_extract(requested.value, '$.linkId')
       CROSS JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
       CROSS JOIN ontology_sources AS sources ON sources.version_id = roots.version_id
         AND sources.project_id = ?`
    )
    .all(
      canonicalJson(
        input.scopes.map(({ source, linkId }) => ({
          sourceTypeId: source.objectTypeId,
          sourceId: source.primaryId,
          linkId,
        }))
      ),
      input.projectId
    ) as (SourceLinkRow & { readonly source_id: string })[]
  return rows.map((row) => ({ source: { projectionId: row.source_id }, ref: sourceLinkRef(row) }))
}

export function createdObjectIds(db: Database, input: ListCreatedObjectsInput): readonly string[] {
  const rows = db
    .query(
      `SELECT overrides.primary_id FROM ontology_object_overrides AS overrides
       WHERE overrides.project_id = ? AND overrides.object_type_id = ?
         AND json_extract(overrides.value, '$.kind') = 'create'
         AND overrides.updated_at < ? AND overrides.primary_id > ?
         AND NOT EXISTS (
           SELECT 1 FROM ontology_source_roots AS roots
           WHERE roots.project_id = overrides.project_id
             AND roots.root_key
               = json_array('object', overrides.object_type_id, overrides.primary_id)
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

/** Writes a chunk. A removed root leaves nothing behind. */
export function writeSourceChunk(db: Database, input: WriteSourceChunkInput): void {
  assertSourceChunk(input)
  if (input.step.kind === "continues") {
    const source = findSource(db, input)
    assertSourceApplying(source && sourceRecord(source), input)
  } else {
    moveSource(db, input)
  }

  const { version_id: versionId } = findSource(db, input)!
  for (const ref of input.deletes) {
    const root = findRoot(db, versionId, projectionEntityKey(ref))
    if (root) deleteRoot(db, root.id)
  }
  for (const write of input.writes) writeRoot(db, input.projectId, versionId, write)
  writeLinksPending(db, input)
}

/** A closing commit leaves none: the run has reviewed them all, whichever run left them. */
function writeLinksPending(db: Database, input: WriteSourceChunkInput): void {
  const { projectId, source, step, linksPending } = input
  if (step.kind === "closes") {
    db.query(`DELETE FROM ontology_links_pending WHERE project_id = ? AND source_id = ?`).run(
      projectId,
      source.projectionId
    )
    return
  }

  for (const { objectTypeId, primaryId } of linksPending?.added ?? []) {
    db.query(
      `INSERT INTO ontology_links_pending (project_id, source_id, object_type_id, primary_id)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`
    ).run(projectId, source.projectionId, objectTypeId, primaryId)
  }
  for (const { objectTypeId, primaryId } of linksPending?.settled ?? []) {
    db.query(
      `DELETE FROM ontology_links_pending
       WHERE project_id = ? AND source_id = ? AND object_type_id = ? AND primary_id = ?`
    ).run(projectId, source.projectionId, objectTypeId, primaryId)
  }
}

export function listLinksPending(
  db: Database,
  input: ListLinksPendingInput
): readonly OntologyObjectRef[] {
  const { objectTypeId = "", primaryId = "" } = input.after ?? {}
  const rows = db
    .query(
      `SELECT object_type_id, primary_id FROM ontology_links_pending
       WHERE project_id = ? AND source_id = ? AND (object_type_id, primary_id) > (?, ?)
       ORDER BY object_type_id, primary_id
       LIMIT ?`
    )
    .all(
      input.projectId,
      input.source.projectionId,
      objectTypeId,
      primaryId,
      input.limit
    ) as Parameters<typeof objectRefFromColumns>[0][]
  return rows.map(objectRefFromColumns)
}

function findRoot(db: Database, versionId: number, rootKey: string): SourceRootRow | null {
  return db
    .query(
      `SELECT id, root_key, assertions_hash FROM ontology_source_roots
       WHERE version_id = ? AND root_key = ?`
    )
    .get(versionId, rootKey) as SourceRootRow | null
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
       project_id, source_id, projection_run_id, projection_kind, dataset_id, dataset_version_id,
       dataset_version_created_at, projection_revision, ownership_hash, ontology_revision,
       assertion_revision, applying, created_at, last_commit_id, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, source_id) DO UPDATE SET
       ${identity}
       applying = excluded.applying,
       last_commit_id = excluded.last_commit_id,
       updated_at = MAX(ontology_sources.updated_at, excluded.updated_at)`
  ).run(
    input.projectId,
    input.source.projectionId,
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
    input.commitId,
    committedAt
  )
}

function writeRoot(
  db: Database,
  projectId: string,
  versionId: number,
  write: SourceRootWrite
): void {
  const { id: rootId } = db
    .query(
      `INSERT INTO ontology_source_roots (version_id, project_id, root_key, assertions_hash)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (version_id, root_key) DO UPDATE SET assertions_hash = excluded.assertions_hash
       RETURNING id`
    )
    .get(versionId, projectId, projectionEntityKey(write.root), write.assertionsHash) as {
    readonly id: number
  }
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
