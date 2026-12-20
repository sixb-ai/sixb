import type { Database } from "bun:sqlite"
import { parseSixbFailure } from "@sixb/core/internal/errors"
import { MaterializationConflictError } from "@sixb/core/internal/materialization"
import {
  type ClaimedOutboxDraft,
  sourceAssertionFromColumns,
  sourceEntityFromKey,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  AssertSourceMaterializationExecutionInput,
  OntologyCommitRecord,
  OntologyCommitWrite,
  OntologySourceRecord,
  SourceApplication,
  StageSourceAssertion,
} from "@sixb/core/storage"
import { ONTOLOGY_OUTBOX_FAILURE_CODES } from "@sixb/core/storage"

export {
  assertNonblank,
  assertNonnegativeInteger,
  assertPositiveInteger,
  assertTimestamp,
  canonicalJson,
  linkRefFromColumns,
  objectRefFromColumns,
  originColumns,
  originWhere,
  sourceEntityKey,
} from "@sixb/core/internal/ontology-storage-provider"

export type SqliteRootOperation = <T>(run: () => Promise<T> | T) => Promise<T>

export interface SqliteOntologyCommitRow {
  readonly project_id: string
  readonly id: string
  readonly idempotency_key: string
  readonly request_hash: string
  readonly execution_id: string
  readonly origin_kind: string
  readonly origin_run_id: string | null
  readonly origin_batch_ordinal: number | null
  readonly origin: string
  readonly ontology_revision: string
  readonly projection_revision: string | null
  readonly ownership_hash: string | null
  readonly intent: string
  readonly result: string
  readonly committed_at: string
}

export interface SqliteOntologySourceRow {
  readonly version_id: number
  readonly project_id: string
  readonly source_id: string
  readonly materialization_id: string
  readonly projection_run_id: string
  readonly projection_kind: "object" | "link"
  readonly protocol: "replacement"
  readonly status: OntologySourceRecord["status"]
  readonly execution_token: string | null
  readonly dataset_id: string
  readonly dataset_version_id: string
  readonly dataset_version_created_at: string
  readonly projection_revision: string
  readonly ownership_hash: string
  readonly ontology_revision: string
  readonly assertion_revision: string | null
  readonly whole_version: number
  readonly applying: string | null
  readonly root_count: number | null
  readonly base_materialization_id: string | null
  readonly base_commit_id: string | null
  readonly assertion_count: number | null
  readonly created_at: string
  readonly ready_at: string | null
  readonly activated_at: string | null
  readonly terminal_at: string | null
  readonly last_commit_id: string | null
  readonly updated_at: string
}

/** An assertion with its root and version, as `SOURCE_ASSERTION_COLUMNS` selects it. */
export interface SqliteOntologySourceAssertionRow {
  readonly source_id: string
  readonly materialization_id: string
  readonly root_key: string
  readonly staging_ordinal: number
  readonly entity_kind: "object" | "link"
  readonly object_type_id: string | null
  readonly primary_id: string | null
  readonly source_type_id: string | null
  readonly source_primary_id: string | null
  readonly link_id: string | null
  readonly target_type_id: string | null
  readonly target_primary_id: string | null
  readonly payload: string | null
}

export interface SqliteStoredOverrideRow {
  readonly value: string
  readonly last_commit_id: string
  readonly updated_at: string
}

export interface SqliteOntologyOutboxRow {
  readonly id: string
  readonly commit_id: string
  readonly commit_ordinal: number
  readonly event: string
  readonly available_at: string
  readonly attempts: number
  readonly lease_id: string | null
  readonly lease_expires_at: string | null
  readonly published_at: string | null
  readonly last_failure: string | null
  readonly created_at: string
}

export function parseJson<T>(value: string): T {
  return JSON.parse(value) as T
}

export function sourceRecord(row: SqliteOntologySourceRow): OntologySourceRecord {
  return {
    projectId: row.project_id,
    source: { projectionId: row.source_id },
    materializationId: row.materialization_id,
    projectionRunId: row.projection_run_id,
    projectionKind: row.projection_kind,
    protocol: row.protocol,
    status: row.status,
    executionToken: row.execution_token,
    datasetVersion: {
      datasetId: row.dataset_id,
      versionId: row.dataset_version_id,
      createdAt: row.dataset_version_created_at,
    },
    projectionRevision: row.projection_revision,
    ownershipHash: row.ownership_hash,
    ontologyRevision: row.ontology_revision,
    assertionRevision: row.assertion_revision,
    wholeVersion: row.whole_version === 1,
    applying: row.applying === null ? null : parseJson<SourceApplication>(row.applying),
    ...(row.base_materialization_id === null
      ? {}
      : {
          base: {
            materializationId: row.base_materialization_id,
            lastCommitId: row.base_commit_id!,
          },
        }),
    rootCount: row.root_count,
    assertionCount: row.assertion_count,
    createdAt: row.created_at,
    readyAt: row.ready_at,
    activatedAt: row.activated_at,
    terminalAt: row.terminal_at,
    lastCommitId: row.last_commit_id,
    updatedAt: row.updated_at,
  }
}

export function sourceAssertion(row: SqliteOntologySourceAssertionRow): StageSourceAssertion {
  return {
    root: sourceEntityFromKey(row.root_key),
    assertion: sourceAssertionFromColumns(
      row,
      row.payload === null ? null : parseJson<unknown>(row.payload)
    ),
    stagingOrdinal: row.staging_ordinal,
  }
}

export function commitRecord(row: SqliteOntologyCommitRow): OntologyCommitRecord {
  const base = {
    projectId: row.project_id,
    id: row.id,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    executionId: row.execution_id,
    origin: parseJson<OntologyCommitWrite["origin"]>(row.origin),
    ontologyRevision: row.ontology_revision,
    ...(row.projection_revision === null ? {} : { projectionRevision: row.projection_revision }),
    ...(row.ownership_hash === null ? {} : { ownershipHash: row.ownership_hash }),
    committedAt: row.committed_at,
  }
  const intent = parseJson<OntologyCommitWrite["intent"]>(row.intent)
  const result = parseJson<OntologyCommitRecord["result"]>(row.result)
  return { ...base, intent, result } as OntologyCommitRecord
}

/** A claimed row as stored: its draft, to rebuild from its commit. */
export function claimedOutboxDraft(row: SqliteOntologyOutboxRow): ClaimedOutboxDraft {
  if (row.lease_id === null || row.lease_expires_at === null) {
    throw new MaterializationConflictError(
      "outbox-lease",
      "Ontology outbox claim returned an unpaired lease."
    )
  }
  return {
    id: row.id,
    commitId: row.commit_id,
    event: parseJson<ClaimedOutboxDraft["event"]>(row.event),
    availableAt: row.available_at,
    attempts: row.attempts,
    leaseId: row.lease_id,
    leaseExpiresAt: row.lease_expires_at,
    publishedAt: row.published_at,
    lastFailure:
      row.last_failure === null
        ? null
        : parseSixbFailure(row.last_failure, ONTOLOGY_OUTBOX_FAILURE_CODES),
    createdAt: row.created_at,
  }
}

export function assertProjectionExecution(
  db: Database,
  input: {
    readonly projectId: string
    readonly sourceId: string
    readonly projectionRunId: string
    readonly executionToken: string
    readonly identity?: AssertSourceMaterializationExecutionInput["identity"]
  }
): void {
  const run = db
    .query(
      `
        SELECT projection_id, projection_kind, status, materialization_protocol, execution_token,
          dataset_id, dataset_version_id, dataset_version_created_at,
          ontology_revision, projection_revision, ownership_hash
        FROM projection_runs
        WHERE project_id = ? AND id = ?
      `
    )
    .get(input.projectId, input.projectionRunId) as {
    projection_id: string
    projection_kind: string
    status: string
    materialization_protocol: string | null
    execution_token: string | null
    dataset_id: string
    dataset_version_id: string
    dataset_version_created_at: string | null
    ontology_revision: string | null
    projection_revision: string | null
    ownership_hash: string | null
  } | null
  if (!run || run.status !== "running") {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection run '${input.projectionRunId}' is missing or is not running.`
    )
  }
  if (run.projection_id !== input.sourceId || run.materialization_protocol !== "replacement") {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection run '${input.projectionRunId}' does not own replacement source '${input.sourceId}'.`
    )
  }
  if (run.execution_token !== input.executionToken) {
    throw new MaterializationConflictError(
      "execution-lost",
      `Projection run '${input.projectionRunId}' execution token is stale.`
    )
  }
  const identity = input.identity
  if (
    identity &&
    (run.projection_kind !== identity.projectionKind ||
      run.materialization_protocol !== identity.protocol ||
      run.dataset_id !== identity.datasetVersion.datasetId ||
      run.dataset_version_id !== identity.datasetVersion.versionId ||
      run.dataset_version_created_at !== identity.datasetVersion.createdAt ||
      run.ontology_revision !== identity.ontologyRevision ||
      run.projection_revision !== identity.projectionRevision ||
      run.ownership_hash !== identity.ownershipHash)
  ) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Projection run '${input.projectionRunId}' immutable source identity does not match.`
    )
  }
}

export function requireChanges(
  changes: number,
  kind: ConstructorParameters<typeof MaterializationConflictError>[0],
  message: string
): void {
  if (changes !== 1) throw new MaterializationConflictError(kind, message)
}

export function isSqliteConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const details = error as Error & { readonly code?: unknown; readonly errno?: unknown }
  if (typeof details.code === "string") {
    return [
      "SQLITE_CONSTRAINT_CHECK",
      "SQLITE_CONSTRAINT_FOREIGNKEY",
      "SQLITE_CONSTRAINT_NOTNULL",
      "SQLITE_CONSTRAINT_PRIMARYKEY",
      "SQLITE_CONSTRAINT_UNIQUE",
    ].includes(details.code)
  }
  return details.errno === 19
}
