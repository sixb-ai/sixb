import type { Database } from "bun:sqlite"
import { serializeSixbFailure } from "@sixb/core/internal/errors"
import {
  advanceProjectionTelemetry,
  assertGenericProgressDoesNotAdvanceTelemetry,
  assertProjectionMissingTarget,
  assertProjectionRunAttempt,
  assertProjectionRunDurableExecution,
  assertProjectionRunListWindow,
  assertProjectionRunNonEmpty,
  assertProjectionRunQueueInput,
  assertProjectionRunRunning,
  createProjectionRunRecord,
  immutableDatasetVersionConflict,
  INTERRUPTED_RUN_WAIT_MS,
  mergeProjectionRunProgress,
  parseProjectionAttemptFailure,
  type PersistedProjectionRunRecord,
  planProjectionRunCancel,
  planProjectionRunFinish,
  projectionRunExecution,
  projectionRunNotFound,
  projectionRunProgressed,
  publicProjectionRunRecord,
  replacementProjectionOf,
  requireTelemetryProjectionRun,
  restoreProjectionRun,
  staleProjectionRunExecution,
  type StoredProjectionRunRecord,
  SUPERSEDING_PROJECTION_RUN_STATUSES,
} from "@sixb/core/internal/projection-run-storage-provider"
import { planRunCancel } from "@sixb/core/internal/storage"
import type {
  AdvanceProjectionTelemetryCheckpointInput,
  CancelRunInput,
  CancelRunResult,
  ClaimedProjectionRun,
  ClaimNextRunInput,
  ExecutionStorage,
  FindSupersedingProjectionRunInput,
  FinishProjectionRunInput,
  HandBackRunInput,
  ListLatestProjectionRunsInput,
  ListLatestProjectionRunsResult,
  ListProjectionRunsInput,
  ListProjectionRunSpansInput,
  ListProjectionRunsResult,
  ListTelemetryWritersInput,
  LockProjectionRunForMaterializationInput,
  LockProjectionRunForMaterializationOptions,
  ProjectionKind,
  ProjectionRunProgress,
  ProjectionRunRecord,
  ProjectionRunStatus,
  ProjectionRunStorage,
  QueueProjectionRunInput,
  RecordProjectionAttemptFailureInput,
  RecordProjectionMissingTargetInput,
  RenewRunInput,
  RunExecution,
  RunSpan,
  TakenRun,
  TelemetryProjectionRunRecord,
  UpdateProjectionRunInput,
} from "@sixb/core/storage"
import { PROJECTION_RUN_FAILURE_CODES, ProjectionRunError } from "@sixb/core/storage"
import { queryLatestRunsByOwnerId } from "./latest-run-query"
import {
  claimNextSqliteRun,
  handBackSqliteRun,
  renewSqliteRun,
  type SqliteRunTable,
} from "./run-claim-sql"
import type { SqliteValue } from "./run-list-query"
import { queryRunSpans, type RunFilters } from "./run-span-query"
import {
  closeSqliteStoreConnection,
  openSqliteStoreConnection,
  runImmediateTransaction,
  type SqliteStoreConnection,
} from "./transactions"

export interface SqliteProjectionRunStorageOptions {
  /** Execution lookup sharing the same provider transaction. */
  executions: ExecutionStorage
  /** Path to SQLite database file. Defaults to ':memory:' for in-memory database. */
  path?: string
  /** Internal shared connection used by bundled SqliteStorage. */
  connection?: SqliteStoreConnection
}

export class SqliteProjectionRunStorage implements ProjectionRunStorage {
  private readonly connection: SqliteStoreConnection
  private readonly db: Database
  private readonly executions: ExecutionStorage

  constructor(options: SqliteProjectionRunStorageOptions) {
    this.connection = openSqliteStoreConnection(options)
    this.db = this.connection.db
    this.executions = options.executions
  }

  async queue(input: QueueProjectionRunInput): Promise<ProjectionRunRecord> {
    assertProjectionRunQueueInput(input)
    await assertProjectionRunDurableExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      projectionId: input.identity.projectionId,
      datasetId: input.identity.datasetVersion.datasetId,
      datasetVersionId: input.identity.datasetVersion.versionId,
    })

    return runImmediateTransaction(this.db, () => {
      this.assertDatasetVersionIsImmutable(input)
      const existing = this.findRow(input.projectId, input.id)
      if (existing) throw duplicateProjectionRun(input)

      const record = createProjectionRunRecord(input)
      try {
        this.insertQueued(record)
      } catch (error) {
        if (isUniqueConstraintError(error)) throw duplicateProjectionRun(input)
        throw error
      }
      return rowToProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null> {
    const taken = claimNextSqliteRun(this.db, PROJECTION_RUNS, input.projectId)
    if (!taken) return null

    const { execution } = taken.run
    if (!execution) throw staleProjectionRunExecution(taken.run.id)
    return { outcome: taken.outcome, run: { ...taken.run, execution } }
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewSqliteRun(this.db, PROJECTION_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackSqliteRun(this.db, PROJECTION_RUNS, input)
  }

  async interrupt(params: { projectId: string; id: string }): Promise<boolean> {
    const now = Date.now()
    const { changes } = this.db
      .query(
        `UPDATE projection_runs SET execution_lease_expires_at = ?, available_at = ?
         WHERE project_id = ? AND id = ? AND status = 'running'`
      )
      .run(
        new Date(now).toISOString(),
        new Date(now + INTERRUPTED_RUN_WAIT_MS).toISOString(),
        params.projectId,
        params.id
      )
    return changes > 0
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<ProjectionRunRecord>> {
    return runImmediateTransaction(this.db, (): CancelRunResult<ProjectionRunRecord> => {
      const run = rowToProjectionRunRecord(this.requireRow(input.projectId, input.id))
      const outcome = planRunCancel(run)
      if (outcome !== "cancelled") return { outcome, run }

      const plan = planProjectionRunCancel(run, input)
      this.db
        .query(
          `UPDATE projection_runs
           SET status = 'cancelled', started_at = ?, finished_at = ?, error = ?,
             execution_token = NULL, execution_lease_expires_at = NULL
           WHERE project_id = ? AND id = ?`
        )
        .run(
          plan.startedAt.toISOString(),
          plan.finishedAt.toISOString(),
          serializeSixbFailure(plan.error, PROJECTION_RUN_FAILURE_CODES),
          input.projectId,
          input.id
        )
      const cancelled = this.requireRow(input.projectId, input.id)
      return { outcome, run: rowToProjectionRunRecord(cancelled) }
    })
  }

  async lockForMaterialization(
    input: LockProjectionRunForMaterializationInput,
    options: LockProjectionRunForMaterializationOptions = {}
  ): Promise<ProjectionRunRecord> {
    const run = rowToProjectionRunRecord(this.requireMaterializationExecution(input))
    const leaseOver = run.leaseExpiresAt && run.leaseExpiresAt.getTime() <= Date.now()
    if (leaseOver && !options.updatesRun) throw staleProjectionRunExecution(input.id)
    return run
  }

  async update(input: UpdateProjectionRunInput): Promise<ProjectionRunRecord> {
    return runImmediateTransaction(this.db, () => {
      const existingRow = this.requireMaterializationExecution(input)
      const existing = restoreProjectionRunRow(existingRow)
      assertGenericProgressDoesNotAdvanceTelemetry(existing, input.progress)
      const progress = mergeProjectionRunProgress(existing.progress, input.progress)
      const progressed =
        input.committed === true || projectionRunProgressed(existing.progress, progress)
      const result = this.updateProgress(existingRow, progress, input.executionToken, progressed)
      if (result !== 1) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async recordAttemptFailure(
    input: RecordProjectionAttemptFailureInput
  ): Promise<ProjectionRunRecord> {
    return runImmediateTransaction(this.db, () => {
      const existingRow = this.requireMaterializationExecution(input)
      const error = parseProjectionAttemptFailure(restoreProjectionRunRow(existingRow), input.error)
      const result = this.db
        .query(
          `
          UPDATE projection_runs
          SET error = ?
          WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?
        `
        )
        .run(
          serializeSixbFailure(error, PROJECTION_RUN_FAILURE_CODES),
          input.projectId,
          input.id,
          input.executionToken
        )
      if (result.changes !== 1) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async finish(input: FinishProjectionRunInput): Promise<ProjectionRunRecord> {
    return runImmediateTransaction(this.db, () => {
      const existingRow = this.requireMaterializationExecution(input)
      const plan = planProjectionRunFinish(restoreProjectionRunRow(existingRow), input)
      const result = this.db
        .query(
          `
          UPDATE projection_runs
          SET
            status = ?,
            finished_at = ?,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            source_rows_read = ?,
            source_rows_skipped = ?,
            source_changes_read = ?,
            input_exhausted = ?,
            error = ?
          WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?
        `
        )
        .run(
          input.status,
          plan.finishedAt.toISOString(),
          plan.progress.sourceRowsRead,
          plan.progress.sourceRowsSkipped,
          plan.progress.sourceChangesRead ?? null,
          plan.inputExhausted ? 1 : existingRow.input_exhausted,
          plan.error === undefined
            ? null
            : serializeSixbFailure(plan.error, PROJECTION_RUN_FAILURE_CODES),
          input.projectId,
          input.id,
          input.executionToken
        )
      if (result.changes !== 1) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async advanceTelemetryCheckpoint(
    input: AdvanceProjectionTelemetryCheckpointInput
  ): Promise<TelemetryProjectionRunRecord> {
    return runImmediateTransaction(this.db, () => {
      const existing = this.requireMaterializationExecution(input)
      const advance = advanceProjectionTelemetry(restoreProjectionRunRow(existing), input)
      const result = this.db
        .query(
          `
          UPDATE projection_runs
          SET
            next_batch_ordinal = ?,
            next_row_offset = ?,
            input_exhausted = ?,
            source_rows_read = ?,
            source_rows_skipped = ?,
            missing_target_object_type_id = NULL,
            missing_target_object_id = NULL,
            missing_target_batch_ordinal = NULL,
            missing_target_first_seen_at = NULL
          WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?
            AND next_batch_ordinal = ? AND input_exhausted = 0
        `
        )
        .run(
          advance.checkpoint.nextBatchOrdinal,
          advance.checkpoint.nextRowOffset,
          advance.checkpoint.inputExhausted ? 1 : 0,
          advance.progress.sourceRowsRead,
          advance.progress.sourceRowsSkipped,
          input.projectId,
          input.id,
          input.executionToken,
          input.batchOrdinal
        )
      if (result.changes !== 1) throw staleProjectionRunExecution(input.id)
      return rowToTelemetryProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async recordMissingTarget(
    input: RecordProjectionMissingTargetInput
  ): Promise<TelemetryProjectionRunRecord> {
    return runImmediateTransaction(this.db, () => {
      const existing = this.requireMaterializationExecution(input)
      const missingTarget = assertProjectionMissingTarget(
        requireTelemetryProjectionRun(restoreProjectionRunRow(existing)),
        input.missingTarget
      )
      const result = this.db
        .query(
          `
          UPDATE projection_runs
          SET
            missing_target_object_type_id = ?,
            missing_target_object_id = ?,
            missing_target_batch_ordinal = ?,
            missing_target_first_seen_at = ?
          WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?
            AND next_batch_ordinal = ?
        `
        )
        .run(
          missingTarget.objectTypeId,
          missingTarget.objectId,
          missingTarget.batchOrdinal,
          missingTarget.firstSeenAt.toISOString(),
          input.projectId,
          input.id,
          input.executionToken,
          missingTarget.batchOrdinal
        )
      if (result.changes !== 1) throw staleProjectionRunExecution(input.id)
      return rowToTelemetryProjectionRunRecord(this.requireRow(input.projectId, input.id))
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<ProjectionRunRecord | null> {
    const row = this.findRow(params.projectId, params.id)
    return row ? rowToProjectionRunRecord(row) : null
  }

  async list(input: ListProjectionRunsInput): Promise<ListProjectionRunsResult> {
    const filters = projectionRunFilters(input)
    if (!filters) return { runs: [], hasMore: false, total: 0 }

    const { whereClauses, args } = filters
    const where = `WHERE ${whereClauses.join(" AND ")}`
    const order = input.order === "asc" ? "ASC" : "DESC"
    const offset = input.offset ?? 0
    const limit = input.limit

    const totalRow = this.db
      .query(`SELECT COUNT(*) AS count FROM projection_runs ${where}`)
      .get(...args) as { count: number }

    let query = `
      SELECT * FROM projection_runs
      ${where}
      ORDER BY COALESCE(started_at, queued_at) ${order}, id ${order}
    `
    const queryArgs = [...args]

    if (limit !== undefined) {
      assertProjectionRunListWindow(limit, "limit")
      assertProjectionRunListWindow(offset, "offset")
      query += " LIMIT ? OFFSET ?"
      queryArgs.push(limit, offset)
    } else if (offset > 0) {
      assertProjectionRunListWindow(offset, "offset")
      query += " LIMIT -1 OFFSET ?"
      queryArgs.push(offset)
    }

    const rows = this.db.query(query).all(...queryArgs) as DatabaseRow[]
    const runs = rows.map(rowToProjectionRunRecord)
    return { runs, hasMore: offset + runs.length < totalRow.count, total: totalRow.count }
  }

  async listSpans(input: ListProjectionRunSpansInput): Promise<readonly RunSpan[]> {
    const filters = projectionRunFilters(input)
    if (!filters) return []
    return queryRunSpans({
      db: this.db,
      tableName: "projection_runs",
      ...filters,
      limit: input.limit,
    })
  }

  async findSupersedingRun(
    input: FindSupersedingProjectionRunInput
  ): Promise<ProjectionRunRecord | null> {
    const run = this.requireRow(input.projectId, input.id)
    if (run.materialization_protocol !== "replacement") return null
    // SQLite compares TEXT with the binary collation, under which canonical UTC ISO timestamps
    // order chronologically.
    const statuses = SUPERSEDING_PROJECTION_RUN_STATUSES
    const newer = this.db
      .query(
        `
          SELECT * FROM projection_runs
          WHERE project_id = ? AND projection_id = ? AND materialization_protocol = 'replacement'
            AND status IN (${statuses.map(() => "?").join(", ")})
            AND dataset_version_created_at > ?
          ORDER BY dataset_version_created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(
        input.projectId,
        run.projection_id,
        ...statuses,
        run.dataset_version_created_at
      ) as DatabaseRow | null
    return newer ? rowToProjectionRunRecord(newer) : null
  }

  async listTelemetryWriters(
    input: ListTelemetryWritersInput
  ): Promise<readonly TelemetryProjectionRunRecord[]> {
    const run = this.requireRow(input.projectId, input.id)
    const last = this.db
      .query(
        `
          SELECT started_at FROM projection_runs
          WHERE project_id = ? AND projection_id = ? AND id <> ?
            AND materialization_protocol = 'telemetry' AND status = 'succeeded'
            AND next_batch_ordinal > 0
          ORDER BY started_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(input.projectId, run.projection_id, input.id) as Pick<DatabaseRow, "started_at"> | null
    if (!last) return []

    const writers = this.db
      .query(
        `
          SELECT * FROM projection_runs
          WHERE project_id = ? AND projection_id = ? AND id <> ?
            AND materialization_protocol = 'telemetry'
            AND (finished_at >= ? OR finished_at IS NULL)
            AND next_batch_ordinal > 0
        `
      )
      .all(input.projectId, run.projection_id, input.id, last.started_at) as DatabaseRow[]
    return writers.map(rowToTelemetryProjectionRunRecord)
  }

  async listLatestByProjectionIds(
    input: ListLatestProjectionRunsInput
  ): Promise<ListLatestProjectionRunsResult> {
    const rows = queryLatestRunsByOwnerId<DatabaseRow>({
      db: this.db,
      tableName: "projection_runs",
      ownerColumn: "projection_id",
      ownerIds: input.projectionIds,
      projectId: input.projectId,
      ownerIdFor: (row) => row.projection_id,
      excludedStatus: "superseded",
    })
    return { runs: rows.map(rowToProjectionRunRecord) }
  }

  close(): void {
    closeSqliteStoreConnection(this.connection)
  }

  private assertDatasetVersionIsImmutable(input: QueueProjectionRunInput): void {
    const conflict = this.db
      .query(
        `
          SELECT 1 FROM projection_runs
          WHERE project_id = ? AND id <> ? AND dataset_id = ? AND dataset_version_id = ?
            AND dataset_version_created_at <> ?
          LIMIT 1
        `
      )
      .get(
        input.projectId,
        input.id,
        input.identity.datasetVersion.datasetId,
        input.identity.datasetVersion.versionId,
        input.identity.datasetVersion.createdAt
      )
    if (conflict) throw immutableDatasetVersionConflict(input.identity)
  }

  private insertQueued(record: ProjectionRunRecord): void {
    const checkpoint = record.telemetryCheckpoint
    this.db
      .query(
        `
          INSERT INTO projection_runs (
            project_id, id, execution_id, projection_id, projection_kind,
            materialization_protocol, dataset_id, dataset_version_id,
            dataset_version_created_at, ontology_revision, projection_revision, ownership_hash,
            object_type_id, source_object_type_id, target_object_type_id, status, queued_at,
            started_at, finished_at, attempt, execution_token, fixed_batch_size,
            next_batch_ordinal, next_row_offset, input_exhausted, source_rows_read,
            source_rows_skipped
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, 0, NULL,
            ?, ?, ?, ?, 0, 0
          )
        `
      )
      .run(
        record.projectId,
        record.id,
        record.executionId,
        record.identity.projectionId,
        record.identity.projectionKind,
        record.identity.protocol,
        record.identity.datasetVersion.datasetId,
        record.identity.datasetVersion.versionId,
        record.identity.datasetVersion.createdAt,
        record.identity.ontologyRevision,
        record.identity.projectionRevision,
        record.identity.ownershipHash,
        "objectTypeId" in record.target ? record.target.objectTypeId : null,
        "sourceObjectTypeId" in record.target ? record.target.sourceObjectTypeId : null,
        "sourceObjectTypeId" in record.target ? record.target.targetObjectTypeId : null,
        record.queuedAt.toISOString(),
        checkpoint?.fixedBatchSize ?? null,
        checkpoint?.nextBatchOrdinal ?? null,
        checkpoint?.nextRowOffset ?? null,
        checkpoint === undefined ? null : checkpoint.inputExhausted ? 1 : 0
      )
  }

  private updateProgress(
    existing: DatabaseRow,
    progress: ProjectionRunProgress,
    executionToken: string,
    progressed: boolean
  ): number {
    const args: (string | number | null)[] = [
      progress.sourceRowsRead,
      progress.sourceRowsSkipped,
      progress.sourceChangesRead ?? null,
      progressed ? new Date().toISOString() : null,
      existing.project_id,
      existing.id,
      executionToken,
    ]
    const result = this.db
      .query(
        `
        UPDATE projection_runs
        SET
          source_rows_read = ?1,
          source_rows_skipped = ?2,
          source_changes_read = ?3,
          last_progress_at = COALESCE(?4, last_progress_at),
          last_progress_attempt = CASE WHEN ?4 IS NULL THEN last_progress_attempt ELSE attempt END
        WHERE project_id = ?5 AND id = ?6 AND status = 'running'
          AND execution_token = ?7
      `
      )
      .run(...args)
    return result.changes
  }

  private requireMaterializationExecution(
    input: LockProjectionRunForMaterializationInput
  ): DatabaseRow {
    const row = this.requireRunning(input.projectId, input.id)
    assertProjectionRunAttempt(restoreProjectionRunRow(row), input)
    return row
  }

  private requireRunning(projectId: string, id: string): DatabaseRow {
    const row = this.requireRow(projectId, id)
    assertProjectionRunRunning(restoreProjectionRunRow(row))
    return row
  }

  private findRow(projectId: string, id: string): DatabaseRow | null {
    return this.db
      .query("SELECT * FROM projection_runs WHERE project_id = ? AND id = ?")
      .get(projectId, id) as DatabaseRow | null
  }

  private requireRow(projectId: string, id: string): DatabaseRow {
    assertProjectionRunNonEmpty(projectId, "projectId")
    assertProjectionRunNonEmpty(id, "id")
    const row = this.findRow(projectId, id)
    if (!row) throw projectionRunNotFound(projectId, id)
    return row
  }
}

/** The runs `input` matches, before its page. Null when it can match none. */
function projectionRunFilters(input: ListProjectionRunsInput): RunFilters | null {
  assertProjectionRunNonEmpty(input.projectId, "projectId")

  if (input.statuses?.length === 0 || input.errorCodes?.length === 0) {
    return null
  }

  const whereClauses = ["project_id = ?"]
  const args: SqliteValue[] = [input.projectId]

  if (input.projectionId) {
    whereClauses.push("projection_id = ?")
    args.push(input.projectionId)
  }
  if (input.projectionKind) {
    whereClauses.push("projection_kind = ?")
    args.push(input.projectionKind)
  }
  if (input.datasetId) {
    whereClauses.push("dataset_id = ?")
    args.push(input.datasetId)
  }
  if (input.datasetVersionId) {
    whereClauses.push("dataset_version_id = ?")
    args.push(input.datasetVersionId)
  }
  if (input.objectTypeIds) {
    if (input.objectTypeIds.length === 0) {
      return null
    }
    const placeholders = input.objectTypeIds.map(() => "?").join(", ")
    whereClauses.push(
      `(object_type_id IN (${placeholders})` +
        ` OR (source_object_type_id IN (${placeholders})` +
        ` AND target_object_type_id IN (${placeholders})))`
    )
    args.push(...input.objectTypeIds, ...input.objectTypeIds, ...input.objectTypeIds)
  }
  if (input.statuses) {
    whereClauses.push(`status IN (${input.statuses.map(() => "?").join(", ")})`)
    args.push(...input.statuses)
  }
  if (input.errorCodes) {
    whereClauses.push(
      `json_extract(error, '$.code') IN (${input.errorCodes.map(() => "?").join(", ")})`
    )
    args.push(...input.errorCodes)
  }
  if (input.startedAfter) {
    whereClauses.push("COALESCE(started_at, queued_at) >= ?")
    args.push(input.startedAfter.toISOString())
  }
  if (input.startedBefore) {
    whereClauses.push("COALESCE(started_at, queued_at) <= ?")
    args.push(input.startedBefore.toISOString())
  }

  return { whereClauses, args }
}

const PROJECTION_RUNS: SqliteRunTable<
  DatabaseRow,
  ProjectionRunRecord & { readonly execution?: RunExecution }
> = {
  name: "projection_runs",
  // One replacement run of a projection runs at a time (see `replacementProjectionOf`).
  group: {
    column: "projection_id",
    member: (alias) => `${alias}.materialization_protocol = 'replacement'`,
    of: replacementProjectionOf,
  },
  neverStale: true,
  keepsAttemptError: true,
  toRun: (row) => {
    const record = restoreProjectionRunRow(row)
    return { ...publicProjectionRunRecord(record), execution: projectionRunExecution(record) }
  },
  notFound: projectionRunNotFound,
  staleExecution: staleProjectionRunExecution,
}

function rowToProjectionRunRecord(row: DatabaseRow): ProjectionRunRecord {
  return publicProjectionRunRecord(restoreProjectionRunRow(row))
}

function restoreProjectionRunRow(row: DatabaseRow): StoredProjectionRunRecord {
  const persisted: PersistedProjectionRunRecord = {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    projectionId: row.projection_id,
    projectionKind: row.projection_kind,
    protocol: row.materialization_protocol ?? undefined,
    datasetId: row.dataset_id,
    datasetVersionId: row.dataset_version_id,
    datasetVersionCreatedAt: row.dataset_version_created_at ?? undefined,
    ontologyRevision: row.ontology_revision ?? undefined,
    projectionRevision: row.projection_revision ?? undefined,
    ownershipHash: row.ownership_hash ?? undefined,
    objectTypeId: row.object_type_id ?? undefined,
    sourceObjectTypeId: row.source_object_type_id ?? undefined,
    targetObjectTypeId: row.target_object_type_id ?? undefined,
    status: row.status,
    queuedAt: new Date(row.queued_at),
    startedAt: row.started_at ? new Date(row.started_at) : undefined,
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    attempt: databaseSafeInteger(row.attempt, "attempt"),
    executionToken: row.execution_token ?? undefined,
    leaseExpiresAt: row.execution_lease_expires_at
      ? new Date(row.execution_lease_expires_at)
      : undefined,
    availableAt: row.available_at ? new Date(row.available_at) : undefined,
    fixedBatchSize: optionalDatabaseSafeInteger(row.fixed_batch_size, "fixedBatchSize"),
    nextBatchOrdinal: optionalDatabaseSafeInteger(row.next_batch_ordinal, "nextBatchOrdinal"),
    nextRowOffset: optionalDatabaseSafeInteger(row.next_row_offset, "nextRowOffset"),
    inputExhausted: row.input_exhausted === null ? undefined : row.input_exhausted === 1,
    missingTargetObjectTypeId: row.missing_target_object_type_id ?? undefined,
    missingTargetObjectId: row.missing_target_object_id ?? undefined,
    missingTargetBatchOrdinal: optionalDatabaseSafeInteger(
      row.missing_target_batch_ordinal,
      "missingTargetBatchOrdinal"
    ),
    missingTargetFirstSeenAt: row.missing_target_first_seen_at
      ? new Date(row.missing_target_first_seen_at)
      : undefined,
    lastProgressAt: row.last_progress_at ? new Date(row.last_progress_at) : undefined,
    lastProgressAttempt: optionalDatabaseSafeInteger(
      row.last_progress_attempt,
      "lastProgressAttempt"
    ),
    progress: {
      sourceRowsRead: databaseSafeInteger(row.source_rows_read, "sourceRowsRead"),
      sourceRowsSkipped: databaseSafeInteger(row.source_rows_skipped, "sourceRowsSkipped"),
      ...(row.source_changes_read == null
        ? {}
        : { sourceChangesRead: databaseSafeInteger(row.source_changes_read, "sourceChangesRead") }),
    },
    error: row.error ?? undefined,
  }
  return restoreProjectionRun(persisted)
}

function rowToTelemetryProjectionRunRecord(row: DatabaseRow): TelemetryProjectionRunRecord {
  return requireTelemetryProjectionRun(rowToProjectionRunRecord(row))
}

function optionalDatabaseSafeInteger(value: number | null, fieldName: string): number | undefined {
  return value === null ? undefined : databaseSafeInteger(value, fieldName)
}

function databaseSafeInteger(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProjectionRunError(
      `[SixbSqlite] Projection run persisted ${fieldName} is not a non-negative safe integer.`
    )
  }
  return value
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed")
}

interface DatabaseRow {
  project_id: string
  id: string
  execution_id: string
  projection_id: string
  projection_kind: ProjectionKind
  materialization_protocol: "replacement" | "telemetry" | null
  dataset_id: string
  dataset_version_id: string
  dataset_version_created_at: string | null
  ontology_revision: string | null
  projection_revision: string | null
  ownership_hash: string | null
  object_type_id: string | null
  source_object_type_id: string | null
  target_object_type_id: string | null
  status: ProjectionRunStatus
  queued_at: string
  started_at: string | null
  finished_at: string | null
  attempt: number
  execution_token: string | null
  execution_lease_expires_at: string | null
  available_at: string | null
  fixed_batch_size: number | null
  next_batch_ordinal: number | null
  next_row_offset: number | null
  input_exhausted: 0 | 1 | null
  missing_target_object_type_id: string | null
  missing_target_object_id: string | null
  missing_target_batch_ordinal: number | null
  missing_target_first_seen_at: string | null
  last_progress_at: string | null
  last_progress_attempt: number | null
  source_rows_read: number
  source_rows_skipped: number
  source_changes_read: number | null
  error: string | null
}

function duplicateProjectionRun(input: { readonly projectId: string; readonly id: string }) {
  return new ProjectionRunError(
    `[SixbSqlite] Projection run '${input.id}' already exists for project '${input.projectId}'.`
  )
}
