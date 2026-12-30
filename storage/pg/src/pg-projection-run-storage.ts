import type { JsonValue } from "@sixb/core"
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
import type { SQLClient, SqlParameter } from "./pg-client"
import {
  claimNextPgRun,
  handBackPgRun,
  type PgRunGroup,
  type PgRunTable,
  renewPgRun,
} from "./run-claim-sql"
import { queryRunSpans, type RunFilters } from "./run-span-query"
import { lockAdvisoryKeys, type PgStoreClient, runPgRead, runPgTransaction } from "./transactions"

export class PgProjectionRunStorage implements ProjectionRunStorage {
  constructor(
    private readonly sql: PgStoreClient,
    private readonly executions: ExecutionStorage,
    /** Where renewals run: a connection of their own, so they never wait behind work. */
    private readonly leases: PgStoreClient = sql
  ) {}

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

    return runPgTransaction(this.sql, async (tx) => {
      await lockAdvisoryKeys(tx, [
        projectionRunLockKey(input.projectId, input.id),
        datasetVersionLockKey(
          input.projectId,
          input.identity.datasetVersion.datasetId,
          input.identity.datasetVersion.versionId
        ),
      ])
      await assertDatasetVersionIsImmutable(tx, input)
      const [existingRow] = await tx<DatabaseRow[]>`
        SELECT * FROM projection_runs
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        FOR UPDATE
      `
      if (existingRow) throw duplicateProjectionRun(input)

      const record = createProjectionRunRecord(input)
      const checkpoint = record.telemetryCheckpoint
      const [inserted] = await tx<DatabaseRow[]>`
        INSERT INTO projection_runs (
          project_id, id, execution_id, projection_id, projection_kind,
          materialization_protocol, dataset_id, dataset_version_id,
          dataset_version_created_at, ontology_revision, projection_revision, ownership_hash,
          object_type_id, source_object_type_id, target_object_type_id, status, queued_at,
          started_at, finished_at, attempt, execution_token, fixed_batch_size,
          next_batch_ordinal, next_row_offset, input_exhausted, source_rows_read,
          source_rows_skipped
        ) VALUES (
          ${record.projectId}, ${record.id}, ${record.executionId},
          ${record.identity.projectionId}, ${record.identity.projectionKind},
          ${record.identity.protocol}, ${record.identity.datasetVersion.datasetId},
          ${record.identity.datasetVersion.versionId}, ${record.identity.datasetVersion.createdAt},
          ${record.identity.ontologyRevision}, ${record.identity.projectionRevision},
          ${record.identity.ownershipHash},
          ${"objectTypeId" in record.target ? record.target.objectTypeId : null},
          ${"sourceObjectTypeId" in record.target ? record.target.sourceObjectTypeId : null},
          ${"sourceObjectTypeId" in record.target ? record.target.targetObjectTypeId : null},
          ${"queued"}, ${record.queuedAt}, ${null}, ${null}, ${0}, ${null},
          ${checkpoint?.fixedBatchSize ?? null}, ${checkpoint?.nextBatchOrdinal ?? null},
          ${checkpoint?.nextRowOffset ?? null}, ${checkpoint?.inputExhausted ?? null}, ${0}, ${0}
        )
        RETURNING *
      `
      return rowToProjectionRunRecord(inserted)
    })
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null> {
    const taken = await claimNextPgRun(this.sql, PROJECTION_RUNS, input.projectId)
    if (!taken) return null

    const { execution } = taken.run
    if (!execution) throw staleProjectionRunExecution(taken.run.id)
    return { outcome: taken.outcome, run: { ...taken.run, execution } }
  }

  renew(input: RenewRunInput): Promise<boolean> {
    return renewPgRun(this.leases, PROJECTION_RUNS, input)
  }

  handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackPgRun(this.sql, PROJECTION_RUNS, input)
  }

  /** Changes no key, so it passes the run's open commits, which a cancel waits for (README.md). */
  async interrupt(params: { projectId: string; id: string }): Promise<boolean> {
    const rows = await this.sql<{ readonly id: string }[]>`
      UPDATE projection_runs
      SET execution_lease_expires_at = now(),
        available_at = now() + ${INTERRUPTED_RUN_WAIT_MS} * interval '1 millisecond'
      WHERE project_id = ${params.projectId} AND id = ${params.id} AND status = 'running'
      RETURNING id
    `
    return rows.length > 0
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<ProjectionRunRecord>> {
    return runPgTransaction(this.sql, async (tx) => {
      const [row] = await tx<DatabaseRow[]>`
        SELECT * FROM projection_runs
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        FOR UPDATE
      `
      if (!row) throw projectionRunNotFound(input.projectId, input.id)
      const run = rowToProjectionRunRecord(row)
      const outcome = planRunCancel(run)
      if (outcome !== "cancelled") return { outcome, run }

      const plan = planProjectionRunCancel(run, input)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET status = 'cancelled', started_at = ${plan.startedAt}, finished_at = ${plan.finishedAt},
          execution_token = ${null}, execution_lease_expires_at = ${null},
          error = ${serializeSixbFailure(plan.error, PROJECTION_RUN_FAILURE_CODES)}::text::jsonb
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      return { outcome, run: rowToProjectionRunRecord(updated) }
    })
  }

  /**
   * `FOR KEY SHARE` unless the transaction updates the run: a claim, a finish or a delete, which all
   * change the run's `execution_token` key, waits for the fenced commit, and the lease renewal
   * does not (README.md, "Run fences").
   */
  async lockForMaterialization(
    input: LockProjectionRunForMaterializationInput,
    options: LockProjectionRunForMaterializationOptions = {}
  ): Promise<ProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const row = await requireMaterializationExecution(
        tx,
        input,
        options.updatesRun ? "update" : "fence"
      )
      if (row.lease_over && !options.updatesRun) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(row)
    })
  }

  async update(input: UpdateProjectionRunInput): Promise<ProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      // Progress changes no key: the run's chunks commit beside it (README.md, "Run fences").
      const existingRow = await requireMaterializationExecution(tx, input, "progress")
      const existing = restoreProjectionRunRow(existingRow)
      assertGenericProgressDoesNotAdvanceTelemetry(existing, input.progress)
      const progress = mergeProjectionRunProgress(existing.progress, input.progress)
      const progressed =
        input.committed === true || projectionRunProgressed(existing.progress, progress)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET
          source_rows_read = ${progress.sourceRowsRead},
          source_rows_skipped = ${progress.sourceRowsSkipped},
          source_changes_read = ${progress.sourceChangesRead ?? null},
          last_progress_at = CASE WHEN ${progressed}::boolean THEN now() ELSE last_progress_at END,
          last_progress_attempt = CASE
            WHEN ${progressed}::boolean THEN attempt ELSE last_progress_attempt
          END
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status = ${"running"}
          AND execution_token = ${input.executionToken}
        RETURNING *
      `
      if (!updated) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(updated)
    })
  }

  async recordAttemptFailure(
    input: RecordProjectionAttemptFailureInput
  ): Promise<ProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existingRow = await requireMaterializationExecution(tx, input)
      const error = parseProjectionAttemptFailure(restoreProjectionRunRow(existingRow), input.error)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET error = ${serializeSixbFailure(error, PROJECTION_RUN_FAILURE_CODES)}::text::jsonb
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status = ${"running"}
          AND execution_token = ${input.executionToken}
        RETURNING *
      `
      if (!updated) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(updated)
    })
  }

  async finish(input: FinishProjectionRunInput): Promise<ProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existingRow = await requireMaterializationExecution(tx, input)
      const existing = restoreProjectionRunRow(existingRow)
      const plan = planProjectionRunFinish(existing, input)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET
          status = ${input.status},
          finished_at = ${plan.finishedAt},
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          source_rows_read = ${plan.progress.sourceRowsRead},
          source_rows_skipped = ${plan.progress.sourceRowsSkipped},
          source_changes_read = ${plan.progress.sourceChangesRead ?? null},
          input_exhausted = ${plan.inputExhausted ?? existingRow.input_exhausted},
          error = ${plan.error === undefined ? null : serializeSixbFailure(plan.error, PROJECTION_RUN_FAILURE_CODES)}::text::jsonb
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status = ${"running"}
          AND execution_token = ${input.executionToken}
        RETURNING *
      `
      if (!updated) throw staleProjectionRunExecution(input.id)
      return rowToProjectionRunRecord(updated)
    })
  }

  async advanceTelemetryCheckpoint(
    input: AdvanceProjectionTelemetryCheckpointInput
  ): Promise<TelemetryProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existingRow = await requireMaterializationExecution(tx, input)
      const advance = advanceProjectionTelemetry(restoreProjectionRunRow(existingRow), input)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET
          next_batch_ordinal = ${advance.checkpoint.nextBatchOrdinal},
          next_row_offset = ${advance.checkpoint.nextRowOffset},
          input_exhausted = ${advance.checkpoint.inputExhausted},
          source_rows_read = ${advance.progress.sourceRowsRead},
          source_rows_skipped = ${advance.progress.sourceRowsSkipped},
          missing_target_object_type_id = ${null},
          missing_target_object_id = ${null},
          missing_target_batch_ordinal = ${null},
          missing_target_first_seen_at = ${null}
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status = ${"running"}
          AND execution_token = ${input.executionToken}
          AND next_batch_ordinal = ${input.batchOrdinal}
          AND input_exhausted = ${false}
        RETURNING *
      `
      if (!updated) throw staleProjectionRunExecution(input.id)
      return rowToTelemetryProjectionRunRecord(updated)
    })
  }

  async recordMissingTarget(
    input: RecordProjectionMissingTargetInput
  ): Promise<TelemetryProjectionRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existingRow = await requireMaterializationExecution(tx, input)
      const existing = requireTelemetryProjectionRun(restoreProjectionRunRow(existingRow))
      const missingTarget = assertProjectionMissingTarget(existing, input.missingTarget)
      const [updated] = await tx<DatabaseRow[]>`
        UPDATE projection_runs
        SET
          missing_target_object_type_id = ${missingTarget.objectTypeId},
          missing_target_object_id = ${missingTarget.objectId},
          missing_target_batch_ordinal = ${missingTarget.batchOrdinal},
          missing_target_first_seen_at = ${missingTarget.firstSeenAt}
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status = ${"running"}
          AND execution_token = ${input.executionToken}
          AND next_batch_ordinal = ${missingTarget.batchOrdinal}
        RETURNING *
      `
      if (!updated) throw staleProjectionRunExecution(input.id)
      return rowToTelemetryProjectionRunRecord(updated)
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<ProjectionRunRecord | null> {
    const [row] = await this.sql<DatabaseRow[]>`
      SELECT * FROM projection_runs
      WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

    return row ? rowToProjectionRunRecord(row) : null
  }

  async list(input: ListProjectionRunsInput): Promise<ListProjectionRunsResult> {
    const filters = projectionRunFilters(input)
    if (!filters) return { runs: [], hasMore: false, total: 0 }

    const { whereClauses, params } = filters
    let index = params.length + 1
    const where = `WHERE ${whereClauses.join(" AND ")}`
    const order = input.order === "asc" ? "ASC" : "DESC"
    const offset = input.offset ?? 0
    assertProjectionRunListWindow(input.limit, "limit")
    assertProjectionRunListWindow(offset, "offset")

    const queryParams = [...params]
    let query = `
      SELECT * FROM projection_runs
      ${where}
      ORDER BY COALESCE(started_at, queued_at) ${order}, id ${order}
    `
    if (input.limit !== undefined) {
      query += ` LIMIT $${index++} OFFSET $${index++}`
      queryParams.push(input.limit, offset)
    } else if (offset > 0) {
      query += ` OFFSET $${index++}`
      queryParams.push(offset)
    }

    const { rows, total } = await runPgRead(this.sql, "scan", async (sql) => {
      const [counted] = await sql.unsafe<{ count: string | number }[]>(
        `SELECT COUNT(*)::bigint AS count FROM projection_runs ${where}`,
        params
      )
      const rows = await sql.unsafe<DatabaseRow[]>(query, queryParams)

      return { rows, total: Number(counted?.count ?? 0) }
    })
    const runs = rows.map(rowToProjectionRunRecord)
    return { runs, hasMore: offset + runs.length < total, total }
  }

  async listSpans(input: ListProjectionRunSpansInput): Promise<readonly RunSpan[]> {
    const filters = projectionRunFilters(input)
    if (!filters) return []
    return queryRunSpans({
      sql: this.sql,
      tableName: "projection_runs",
      ...filters,
      limit: input.limit,
    })
  }

  async findSupersedingRun(
    input: FindSupersedingProjectionRunInput
  ): Promise<ProjectionRunRecord | null> {
    const [run] = await this.sql<
      Pick<
        DatabaseRow,
        "projection_id" | "materialization_protocol" | "dataset_version_created_at"
      >[]
    >`
      SELECT projection_id, materialization_protocol, dataset_version_created_at
      FROM projection_runs
      WHERE project_id = ${input.projectId} AND id = ${input.id}
    `
    if (!run) throw projectionRunNotFound(input.projectId, input.id)
    if (run.materialization_protocol !== "replacement") return null
    // Canonical UTC ISO timestamps order as text, but only under a binary collation: a
    // linguistic one may weigh their punctuation differently.
    const [newer] = await this.sql<DatabaseRow[]>`
      SELECT * FROM projection_runs
      WHERE project_id = ${input.projectId}
        AND projection_id = ${run.projection_id}
        AND materialization_protocol = ${"replacement"}
        AND status = ANY(${[...SUPERSEDING_PROJECTION_RUN_STATUSES]}::text[])
        AND dataset_version_created_at COLLATE "C" > ${run.dataset_version_created_at} COLLATE "C"
      ORDER BY dataset_version_created_at COLLATE "C" DESC, id DESC
      LIMIT 1
    `
    return newer ? rowToProjectionRunRecord(newer) : null
  }

  async listTelemetryWriters(
    input: ListTelemetryWritersInput
  ): Promise<readonly TelemetryProjectionRunRecord[]> {
    const [last] = await this.sql<Pick<DatabaseRow, "projection_id" | "started_at">[]>`
      SELECT runs.projection_id, runs.started_at
      FROM projection_runs AS run
      JOIN projection_runs AS runs USING (project_id, projection_id)
      WHERE run.project_id = ${input.projectId} AND run.id = ${input.id}
        AND runs.id <> run.id
        AND runs.materialization_protocol = 'telemetry' AND runs.status = 'succeeded'
        AND runs.next_batch_ordinal > 0
      ORDER BY runs.started_at DESC, runs.id COLLATE "C" DESC
      LIMIT 1
    `
    if (!last) return []

    const rows = await this.sql<DatabaseRow[]>`
      SELECT * FROM projection_runs
      WHERE project_id = ${input.projectId} AND projection_id = ${last.projection_id}
        AND materialization_protocol = 'telemetry'
        AND (finished_at >= ${last.started_at} OR finished_at IS NULL)
        AND next_batch_ordinal > 0
        AND id <> ${input.id}
    `
    return rows.map(rowToTelemetryProjectionRunRecord)
  }

  async listLatestByProjectionIds(
    input: ListLatestProjectionRunsInput
  ): Promise<ListLatestProjectionRunsResult> {
    const rows = await queryLatestRunsByOwnerId<DatabaseRow>({
      sql: this.sql,
      tableName: "projection_runs",
      ownerColumn: "projection_id",
      ownerIds: input.projectionIds,
      projectId: input.projectId,
      ownerIdFor: (row) => row.projection_id,
      excludedStatus: "superseded",
    })

    return { runs: rows.map(rowToProjectionRunRecord) }
  }
}

/** The runs `input` matches, before its page. Null when it can match none. */
function projectionRunFilters(input: ListProjectionRunsInput): RunFilters | null {
  assertProjectionRunNonEmpty(input.projectId, "projectId")

  if (input.statuses?.length === 0 || input.errorCodes?.length === 0) {
    return null
  }

  const whereClauses = ["project_id = $1"]
  const params: SqlParameter[] = [input.projectId]
  let index = 2

  if (input.projectionId) {
    whereClauses.push(`projection_id = $${index++}`)
    params.push(input.projectionId)
  }
  if (input.projectionKind) {
    whereClauses.push(`projection_kind = $${index++}`)
    params.push(input.projectionKind)
  }
  if (input.datasetId) {
    whereClauses.push(`dataset_id = $${index++}`)
    params.push(input.datasetId)
  }
  if (input.datasetVersionId) {
    whereClauses.push(`dataset_version_id = $${index++}`)
    params.push(input.datasetVersionId)
  }

  if (input.objectTypeIds) {
    if (input.objectTypeIds.length === 0) {
      return null
    }
    const placeholders = input.objectTypeIds.map(() => `$${index++}`)
    const list = placeholders.join(", ")
    const sourceList = input.objectTypeIds.map(() => `$${index++}`).join(", ")
    const targetList = input.objectTypeIds.map(() => `$${index++}`).join(", ")
    whereClauses.push(
      `(object_type_id IN (${list})` +
        ` OR (source_object_type_id IN (${sourceList})` +
        ` AND target_object_type_id IN (${targetList})))`
    )
    params.push(...input.objectTypeIds, ...input.objectTypeIds, ...input.objectTypeIds)
  }

  if (input.statuses) {
    const placeholders = input.statuses.map(() => `$${index++}`)
    whereClauses.push(`status IN (${placeholders.join(", ")})`)
    params.push(...input.statuses)
  }
  if (input.errorCodes) {
    const placeholders = input.errorCodes.map(() => `$${index++}`)
    whereClauses.push(`error->>'code' IN (${placeholders.join(", ")})`)
    params.push(...input.errorCodes)
  }
  if (input.startedAfter) {
    whereClauses.push(`COALESCE(started_at, queued_at) >= $${index++}`)
    params.push(input.startedAfter)
  }
  if (input.startedBefore) {
    whereClauses.push(`COALESCE(started_at, queued_at) <= $${index++}`)
    params.push(input.startedBefore)
  }

  return { whereClauses, params }
}

/**
 * How a transaction locks its run's row: to change its state, to record progress only, or just to
 * keep it this execution's until it commits.
 */
const RUN_ROW_LOCKS = {
  update: "UPDATE",
  progress: "NO KEY UPDATE",
  fence: "KEY SHARE",
} as const

type RunRowLock = keyof typeof RUN_ROW_LOCKS

/** `lease_over` is told on the database's clock, the one the lease ends on. */
type HeldDatabaseRow = DatabaseRow & { readonly lease_over: boolean | null }

/** Locks a running run held by the input's token. */
async function requireMaterializationExecution(
  sql: SQLClient,
  input: LockProjectionRunForMaterializationInput,
  lock: RunRowLock = "update"
): Promise<HeldDatabaseRow> {
  const row = await requireRunning(sql, input.projectId, input.id, lock)
  assertProjectionRunAttempt(restoreProjectionRunRow(row), input)
  return row
}

async function requireRunning(
  sql: SQLClient,
  projectId: string,
  id: string,
  lock: RunRowLock
): Promise<HeldDatabaseRow> {
  assertProjectionRunNonEmpty(projectId, "projectId")
  assertProjectionRunNonEmpty(id, "id")

  const [row] = await sql<HeldDatabaseRow[]>`
    SELECT *, execution_lease_expires_at <= clock_timestamp() AS lease_over FROM projection_runs
    WHERE project_id = ${projectId} AND id = ${id}
    FOR ${sql.unsafe(RUN_ROW_LOCKS[lock])}
  `
  if (!row) throw projectionRunNotFound(projectId, id)
  assertProjectionRunRunning(restoreProjectionRunRow(row))
  return row
}

async function assertDatasetVersionIsImmutable(
  sql: SQLClient,
  input: QueueProjectionRunInput
): Promise<void> {
  const [conflict] = await sql<{ readonly id: string }[]>`
    SELECT id FROM projection_runs
    WHERE project_id = ${input.projectId}
      AND id <> ${input.id}
      AND dataset_id = ${input.identity.datasetVersion.datasetId}
      AND dataset_version_id = ${input.identity.datasetVersion.versionId}
      AND dataset_version_created_at <> ${input.identity.datasetVersion.createdAt}
    LIMIT 1
  `
  if (conflict) throw immutableDatasetVersionConflict(input.identity)
}

function projectionRunLockKey(projectId: string, id: string): string {
  return `projection-run:${JSON.stringify([projectId, id])}`
}

function datasetVersionLockKey(projectId: string, datasetId: string, versionId: string): string {
  return `projection-dataset-version:${JSON.stringify([projectId, datasetId, versionId])}`
}

type ProjectionRunClaimRecord = ProjectionRunRecord & { readonly execution?: RunExecution }

/** One replacement run of a projection runs at a time (see `replacementProjectionOf`). */
const ONE_REPLACEMENT_RUN_PER_PROJECTION: PgRunGroup<ProjectionRunClaimRecord> = {
  column: "projection_id",
  member: (alias) => `${alias}.materialization_protocol = 'replacement'`,
  of: replacementProjectionOf,
  lockKey: (projectId, projectionId) =>
    `projection-runs:${JSON.stringify([projectId, projectionId])}`,
}

const PROJECTION_RUNS: PgRunTable<DatabaseRow, ProjectionRunClaimRecord> = {
  name: "projection_runs",
  returning: "*",
  group: ONE_REPLACEMENT_RUN_PER_PROJECTION,
  keepsAttemptError: true,
  neverStale: true,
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

function rowToTelemetryProjectionRunRecord(row: DatabaseRow): TelemetryProjectionRunRecord {
  return requireTelemetryProjectionRun(rowToProjectionRunRecord(row))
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
    inputExhausted: row.input_exhausted ?? undefined,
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

function optionalDatabaseSafeInteger(
  value: number | string | null,
  fieldName: string
): number | undefined {
  return value === null ? undefined : databaseSafeInteger(value, fieldName)
}

function databaseSafeInteger(value: number | string | null, fieldName: string): number {
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new ProjectionRunError(
      `[SixbPg] Projection run persisted ${fieldName} is not a non-negative safe integer.`
    )
  }
  return result
}

interface DatabaseRow {
  project_id: string
  id: string
  execution_id: string
  projection_id: string
  projection_kind: ProjectionKind
  dataset_id: string
  dataset_version_id: string
  object_type_id: string | null
  source_object_type_id: string | null
  target_object_type_id: string | null
  status: ProjectionRunStatus
  queued_at: Date | string
  started_at: Date | string | null
  finished_at: Date | string | null
  attempt: number | string
  execution_token: string | null
  execution_lease_expires_at: Date | string | null
  available_at: Date | string | null
  materialization_protocol: "replacement" | "telemetry" | null
  dataset_version_created_at: string | null
  ontology_revision: string | null
  projection_revision: string | null
  ownership_hash: string | null
  fixed_batch_size: number | string | null
  next_batch_ordinal: number | string | null
  next_row_offset: number | string | null
  input_exhausted: boolean | null
  missing_target_object_type_id: string | null
  missing_target_object_id: string | null
  missing_target_batch_ordinal: number | string | null
  missing_target_first_seen_at: Date | string | null
  last_progress_at: Date | string | null
  last_progress_attempt: number | string | null
  source_rows_read: number | string
  source_rows_skipped: number | string
  source_changes_read: number | string | null
  error: JsonValue | null
}

function duplicateProjectionRun(input: { readonly projectId: string; readonly id: string }) {
  return new ProjectionRunError(
    `[SixbPg] Projection run '${input.id}' already exists for project '${input.projectId}'.`
  )
}
