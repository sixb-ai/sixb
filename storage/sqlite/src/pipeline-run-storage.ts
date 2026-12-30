import type { Database } from "bun:sqlite"
import { parseSixbFailure, serializeSixbFailure } from "@sixb/core/internal/errors"
import { assertPipelineRunExecution } from "@sixb/core/internal/pipeline-run-storage-provider"
import {
  canFinishPipelineRun,
  holdsRun,
  mayFinishRun,
  planRunCancel,
} from "@sixb/core/internal/storage"
import type { DatasetVersionRef } from "@sixb/core/lake-storage"
import type {
  CancelLostRunInput,
  CancelRunInput,
  CancelRunResult,
  ClaimNextRunInput,
  ExecutionStorage,
  FinishPipelineRunInput,
  FinishPipelineStepRunInput,
  HandBackRunInput,
  ListLatestPipelineRunsInput,
  ListLatestPipelineRunsResult,
  ListLostRunsInput,
  ListPipelineRunsInput,
  ListPipelineRunSpansInput,
  ListPipelineRunsResult,
  ListPipelineStepRunsInput,
  ListPipelineStepRunsResult,
  OldestQueuedPipelineRunInput,
  PipelineRunRecord,
  PipelineRunStorage,
  PipelineStepRunRecord,
  PreparePipelineStepCommitInput,
  QueuePipelineRunInput,
  RenewRunInput,
  RequestedRun,
  RunSpan,
  StartPipelineStepRunInput,
  TakenRun,
} from "@sixb/core/storage"
import { PIPELINE_RUN_FAILURE_CODES, PipelineRunError } from "@sixb/core/storage"
import { queryLatestRunsByOwnerId } from "./latest-run-query"
import {
  cancelLostSqliteRun,
  claimNextSqliteRun,
  handBackSqliteRun,
  listLostSqliteRuns,
  renewSqliteRun,
  requireHeldSqliteRun,
  requireSqliteRun,
  type SqliteRunExecutionColumns,
  sqliteRunExecutionFields,
  type SqliteRunTable,
} from "./run-claim-sql"
import { SqliteRunJoinStorage } from "./run-joins-sql"
import {
  appendRunListFilters,
  hasEmptyStatuses,
  queryRunList,
  type SqliteValue,
} from "./run-list-query"
import { queryRunSpans, type RunFilters } from "./run-span-query"
import { isUniqueConstraintError } from "./storage-errors"
import {
  closeSqliteStoreConnection,
  openSqliteStoreConnection,
  type SqliteStoreConnection,
} from "./transactions"

export interface SqlitePipelineRunStorageOptions {
  /** Execution lookup sharing the same provider transaction. */
  executions: ExecutionStorage
  /** Path to SQLite database file. Defaults to ':memory:' for in-memory database. */
  path?: string
  /** Internal shared connection used by bundled SqliteStorage. */
  connection?: SqliteStoreConnection
}

const PIPELINE_RUNS: SqliteRunTable<PipelineRunDatabaseRow, PipelineRunRecord> = {
  name: "pipeline_runs",
  // One run of a Pipeline runs at a time (see `PipelineRunStorage.claimNext`).
  group: { column: "pipeline_id", of: (run) => run.pipelineId },
  toRun: rowToPipelineRunRecord,
  notFound: (projectId, id) =>
    new PipelineRunError(`[SixbSqlite] Pipeline run '${id}' not found for project '${projectId}'.`),
  staleExecution,
}

export class SqlitePipelineRunStorage implements PipelineRunStorage {
  private readonly connection: SqliteStoreConnection
  private readonly db: Database
  readonly joins: SqliteRunJoinStorage
  private readonly executions: ExecutionStorage

  constructor(options: SqlitePipelineRunStorageOptions) {
    this.connection = openSqliteStoreConnection(options)
    this.db = this.connection.db
    this.joins = new SqliteRunJoinStorage(
      this.db,
      "pipeline_run_joins",
      (join) =>
        new PipelineRunError(
          `[SixbSqlite] Pipeline run '${join.runId}' already joined another run in project '${join.projectId}'.`
        )
    )
    this.executions = options.executions
  }

  async queue(input: QueuePipelineRunInput): Promise<PipelineRunRecord> {
    const queuedAt = input.queuedAt ?? new Date()
    await assertPipelineRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      pipelineId: input.pipelineId,
    })

    try {
      this.db
        .query(
          `
          INSERT INTO pipeline_runs (
            project_id,
            id,
            execution_id,
            pipeline_id,
            status,
            queued_at,
            started_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL)
        `
        )
        .run(
          input.projectId,
          input.id,
          input.executionId,
          input.pipelineId,
          "queued",
          queuedAt.toISOString()
        )
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new PipelineRunError(
          `[SixbSqlite] Pipeline run '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }

    const record = await this.getById({ projectId: input.projectId, id: input.id })
    if (!record) {
      throw new PipelineRunError(
        `[SixbSqlite] Failed to load pipeline run '${input.id}' for project '${input.projectId}'.`
      )
    }

    return record
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<PipelineRunRecord> | null> {
    return claimNextSqliteRun(this.db, PIPELINE_RUNS, input.projectId)
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewSqliteRun(this.db, PIPELINE_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackSqliteRun(this.db, PIPELINE_RUNS, input)
  }

  async listLost(input: ListLostRunsInput): Promise<readonly PipelineRunRecord[]> {
    return listLostSqliteRuns(this.db, PIPELINE_RUNS, input)
  }

  async finish(input: FinishPipelineRunInput): Promise<PipelineRunRecord> {
    return this.finishNow(input)
  }

  async cancelLost(input: CancelLostRunInput): Promise<PipelineRunRecord | null> {
    const { projectId, id, error } = input
    return cancelLostSqliteRun(this.db, PIPELINE_RUNS, input, () =>
      this.cancelWithSteps({ projectId, id, error, cancelledAt: new Date() })
    )
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<PipelineRunRecord>> {
    const { projectId, id } = input
    return this.db
      .transaction((): CancelRunResult<PipelineRunRecord> => {
        const run = requireSqliteRun(this.db, PIPELINE_RUNS, projectId, id)
        const saving = this.db
          .query(
            `SELECT commit_prepared_at FROM pipeline_step_runs
             WHERE project_id = ? AND pipeline_run_id = ? AND status = 'running'
               AND commit_prepared_at IS NOT NULL
             LIMIT 1`
          )
          .get(projectId, id) as { readonly commit_prepared_at: string } | null
        const outcome = planRunCancel({
          status: run.status,
          ...(saving ? { commitPreparedAt: new Date(saving.commit_prepared_at) } : {}),
        })
        if (outcome !== "cancelled") return { outcome, run }

        return { outcome, run: this.cancelWithSteps(input) }
      })
      .immediate()
  }

  /** Ends the run's running steps in its transaction: when that fails, neither has ended. */
  private cancelWithSteps({
    projectId,
    id,
    error,
    cancelledAt,
  }: CancelRunInput): PipelineRunRecord {
    this.db
      .query(
        `UPDATE pipeline_step_runs
         SET status = 'cancelled', finished_at = ?, output_version_id = NULL, error = ?
         WHERE project_id = ? AND pipeline_run_id = ? AND status = 'running'`
      )
      .run(
        cancelledAt.toISOString(),
        serializeSixbFailure(error, PIPELINE_RUN_FAILURE_CODES),
        projectId,
        id
      )
    return this.finishNow({ projectId, id, status: "cancelled", error, finishedAt: cancelledAt })
  }

  /** `finish`, inside the caller's transaction when there is one. */
  private finishNow(input: FinishPipelineRunInput): PipelineRunRecord {
    return this.db
      .transaction(() => {
        const existing = requireSqliteRun(this.db, PIPELINE_RUNS, input.projectId, input.id)

        if (!canFinishPipelineRun(existing.status, input)) {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline run '${input.id}' cannot finish from status '${existing.status}'.`
          )
        }

        if (!mayFinishRun(existing, input)) throw staleExecution(input.id)

        this.db
          .query(
            `
          UPDATE pipeline_runs
          SET
            status = ?,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            finished_at = ?,
            output_dataset_id = ?,
            output_version_id = ?,
            error = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            (input.finishedAt ?? new Date()).toISOString(),
            input.status === "succeeded" ? (input.output?.datasetId ?? null) : null,
            input.status === "succeeded" ? (input.output?.versionId ?? null) : null,
            input.status === "succeeded" || input.error === undefined
              ? null
              : serializeSixbFailure(input.error, PIPELINE_RUN_FAILURE_CODES),
            input.projectId,
            input.id
          )

        return requireSqliteRun(this.db, PIPELINE_RUNS, input.projectId, input.id)
      })
      .immediate()
  }

  async startStep(input: StartPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    return this.db
      .transaction(() => {
        const pipelineRun = requireSqliteRun(
          this.db,
          PIPELINE_RUNS,
          input.projectId,
          input.pipelineRunId
        )

        if (pipelineRun.status !== "running") {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline run '${input.pipelineRunId}' for project '${input.projectId}' is already terminal.`
          )
        }

        if (!holdsRun(pipelineRun, input.executionToken)) throw staleExecution(input.pipelineRunId)

        if (pipelineRun.pipelineId !== input.pipelineId) {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline step run '${input.id}' pipeline '${input.pipelineId}' does not match pipeline run '${input.pipelineRunId}' pipeline '${pipelineRun.pipelineId}'.`
          )
        }

        const startedAt = input.startedAt ?? new Date()

        const restarted = this.db
          .query(
            `
          UPDATE pipeline_step_runs SET inputs = ?
          WHERE project_id = ? AND id = ? AND status = ?
        `
          )
          .run(serializeDatasetVersionRefs(input.inputs), input.projectId, input.id, "running")

        try {
          if (restarted.changes === 0) this.insertStep(input, startedAt)
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new PipelineRunError(
              `[SixbSqlite] Pipeline step run '${input.id}' already exists for project '${input.projectId}'.`
            )
          }

          throw error
        }

        const row = this.db
          .query("SELECT * FROM pipeline_step_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as PipelineStepRunDatabaseRow | null

        if (!row) {
          throw new PipelineRunError(
            `[SixbSqlite] Failed to load pipeline step run '${input.id}' for project '${input.projectId}'.`
          )
        }

        return rowToPipelineStepRunRecord(row)
      })
      .immediate()
  }

  private insertStep(input: StartPipelineStepRunInput, startedAt: Date): void {
    this.db
      .query(
        `
            INSERT INTO pipeline_step_runs (
              project_id,
              id,
              pipeline_run_id,
              pipeline_id,
              step_id,
              dataset_id,
              mode,
              status,
              started_at,
              inputs
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
      )
      .run(
        input.projectId,
        input.id,
        input.pipelineRunId,
        input.pipelineId,
        input.stepId,
        input.datasetId,
        input.mode,
        "running",
        startedAt.toISOString(),
        serializeDatasetVersionRefs(input.inputs)
      )
  }

  async prepareStepCommit(input: PreparePipelineStepCommitInput): Promise<PipelineStepRunRecord> {
    const { projectId, id, executionToken } = input
    return this.db
      .transaction(() => {
        const read = () =>
          this.db
            .query("SELECT * FROM pipeline_step_runs WHERE project_id = ? AND id = ?")
            .get(projectId, id) as PipelineStepRunDatabaseRow | null
        const step = read()
        if (!step) {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline step run '${id}' not found for project '${projectId}'.`
          )
        }

        const run = { projectId, id: step.pipeline_run_id, executionToken }
        requireHeldSqliteRun(this.db, PIPELINE_RUNS, run)
        if (step.status !== "running") throw staleExecution(step.pipeline_run_id)

        this.db
          .query(
            "UPDATE pipeline_step_runs SET commit_prepared_at = ? WHERE project_id = ? AND id = ?"
          )
          .run(new Date().toISOString(), projectId, id)
        return rowToPipelineStepRunRecord(read() as PipelineStepRunDatabaseRow)
      })
      .immediate()
  }

  async finishStep(input: FinishPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    assertOptionalNonNegativeInteger(input.rowsWritten, "rowsWritten")

    return this.db
      .transaction(() => {
        const existing = this.db
          .query("SELECT * FROM pipeline_step_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as PipelineStepRunDatabaseRow | null

        if (!existing) {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline step run '${input.id}' not found for project '${input.projectId}'.`
          )
        }

        if (existing.status !== "running") {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline step run '${input.id}' for project '${input.projectId}' is already terminal.`
          )
        }

        const pipelineRun = requireSqliteRun(
          this.db,
          PIPELINE_RUNS,
          input.projectId,
          existing.pipeline_run_id
        )
        if (!holdsRun(pipelineRun, input.executionToken)) {
          throw staleExecution(existing.pipeline_run_id)
        }

        if (input.status === "succeeded" && input.output.datasetId !== existing.dataset_id) {
          throw new PipelineRunError(
            `[SixbSqlite] Pipeline step run '${input.id}' output dataset '${input.output.datasetId}' does not match '${existing.dataset_id}'.`
          )
        }

        this.db
          .query(
            `
          UPDATE pipeline_step_runs
          SET
            status = ?,
            finished_at = ?,
            output_version_id = ?,
            rows_written = ?,
            error = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            (input.finishedAt ?? new Date()).toISOString(),
            input.status === "succeeded" ? input.output.versionId : null,
            input.rowsWritten ?? existing.rows_written ?? null,
            input.status === "succeeded" || input.error === undefined
              ? null
              : serializeSixbFailure(input.error, PIPELINE_RUN_FAILURE_CODES),
            input.projectId,
            input.id
          )

        const updated = this.db
          .query("SELECT * FROM pipeline_step_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as PipelineStepRunDatabaseRow

        return rowToPipelineStepRunRecord(updated)
      })
      .immediate()
  }

  async getById(params: { projectId: string; id: string }): Promise<PipelineRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM pipeline_runs WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as PipelineRunDatabaseRow | null

    return row ? rowToPipelineRunRecord(row) : null
  }

  async list(input: ListPipelineRunsInput): Promise<ListPipelineRunsResult> {
    const filters = pipelineRunFilters(input)
    if (!filters) return { runs: [], hasMore: false, total: 0 }

    const { rows, total, hasMore } = queryRunList<PipelineRunDatabaseRow>({
      db: this.db,
      tableName: "pipeline_runs",
      ...filters,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return {
      runs: rows.map(rowToPipelineRunRecord),
      hasMore,
      total,
    }
  }

  async listSpans(input: ListPipelineRunSpansInput): Promise<readonly RunSpan[]> {
    const filters = pipelineRunFilters(input)
    if (!filters) return []
    return queryRunSpans({
      db: this.db,
      tableName: "pipeline_runs",
      ...filters,
      limit: input.limit,
    })
  }

  async listLatestByPipelineIds(
    input: ListLatestPipelineRunsInput
  ): Promise<ListLatestPipelineRunsResult> {
    const rows = queryLatestRunsByOwnerId<PipelineRunDatabaseRow>({
      db: this.db,
      tableName: "pipeline_runs",
      ownerColumn: "pipeline_id",
      ownerIds: input.pipelineIds,
      projectId: input.projectId,
      ownerIdFor: (row) => row.pipeline_id,
      excludedStatus: input.excludedStatus,
    })

    return {
      runs: rows.map(rowToPipelineRunRecord),
    }
  }

  async oldestQueued(input: OldestQueuedPipelineRunInput): Promise<PipelineRunRecord | null> {
    const row = this.db
      .query(
        `
        SELECT * FROM pipeline_runs
        WHERE project_id = ? AND pipeline_id = ? AND status = 'queued' AND queued_at > ?
        ORDER BY queued_at, id
        LIMIT 1
      `
      )
      .get(
        input.projectId,
        input.pipelineId,
        input.queuedAfter.toISOString()
      ) as PipelineRunDatabaseRow | null

    return row ? rowToPipelineRunRecord(row) : null
  }

  // One write transaction runs at a time here: nothing else can be admitted meanwhile.
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async getRequested(params: {
    projectId: string
    id: string
  }): Promise<RequestedRun<PipelineRunRecord>> {
    return {
      run: await this.getById(params),
      join: await this.joins.get({ projectId: params.projectId, runId: params.id }),
    }
  }

  async listSteps(input: ListPipelineStepRunsInput): Promise<ListPipelineStepRunsResult> {
    if (hasEmptyStatuses(input)) {
      return {
        steps: [],
        hasMore: false,
        total: 0,
      }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.pipelineRunId) {
      whereClauses.push("pipeline_run_id = ?")
      args.push(input.pipelineRunId)
    }

    if (input.pipelineRunIds) {
      const placeholders = input.pipelineRunIds.map(() => "?")
      whereClauses.push(`pipeline_run_id IN (${placeholders.join(", ") || "NULL"})`)
      args.push(...input.pipelineRunIds)
    }

    if (input.pipelineId) {
      whereClauses.push("pipeline_id = ?")
      args.push(input.pipelineId)
    }

    if (input.stepId) {
      whereClauses.push("step_id = ?")
      args.push(input.stepId)
    }

    if (input.datasetId) {
      whereClauses.push("dataset_id = ?")
      args.push(input.datasetId)
    }

    appendRunListFilters(whereClauses, args, input)

    const { rows, total, hasMore } = queryRunList<PipelineStepRunDatabaseRow>({
      db: this.db,
      tableName: "pipeline_step_runs",
      whereClauses,
      args,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return {
      steps: rows.map(rowToPipelineStepRunRecord),
      hasMore,
      total,
    }
  }

  close(): void {
    closeSqliteStoreConnection(this.connection)
  }
}

/** The runs `input` matches, before its page. Null when it can match none. */
function pipelineRunFilters(input: ListPipelineRunsInput): RunFilters | null {
  if (hasEmptyStatuses(input) || input.pipelineIds?.length === 0) {
    return null
  }

  const whereClauses = ["project_id = ?"]
  const args: SqliteValue[] = [input.projectId]

  if (input.pipelineId) {
    whereClauses.push("pipeline_id = ?")
    args.push(input.pipelineId)
  }

  if (input.pipelineIds) {
    whereClauses.push(`pipeline_id IN (${input.pipelineIds.map(() => "?").join(", ")})`)
    args.push(...input.pipelineIds)
  }

  appendRunListFilters(whereClauses, args, input, "COALESCE(started_at, queued_at)")

  return { whereClauses, args }
}

function serializeDatasetVersionRefs(refs: readonly DatasetVersionRef[]): string {
  return JSON.stringify(refs)
}

function parseDatasetVersionRefs(value: string): readonly DatasetVersionRef[] {
  return JSON.parse(value) as readonly DatasetVersionRef[]
}

function staleExecution(id: string): PipelineRunError {
  return new PipelineRunError(
    `[SixbSqlite] Execution token is no longer current on pipeline run '${id}'.`
  )
}

function rowToPipelineRunRecord(row: PipelineRunDatabaseRow): PipelineRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    pipelineId: row.pipeline_id,
    status: row.status,
    ...sqliteRunExecutionFields(row),
    availableAt: row.available_at ? new Date(row.available_at) : undefined,
    queuedAt: new Date(row.queued_at),
    startedAt: row.started_at ? new Date(row.started_at) : undefined,
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    output:
      row.output_dataset_id && row.output_version_id
        ? {
            datasetId: row.output_dataset_id,
            versionId: row.output_version_id,
          }
        : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, PIPELINE_RUN_FAILURE_CODES),
  }
}

function rowToPipelineStepRunRecord(row: PipelineStepRunDatabaseRow): PipelineStepRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    pipelineRunId: row.pipeline_run_id,
    pipelineId: row.pipeline_id,
    stepId: row.step_id,
    datasetId: row.dataset_id,
    mode: row.mode,
    status: row.status,
    startedAt: new Date(row.started_at),
    commitPreparedAt: row.commit_prepared_at ? new Date(row.commit_prepared_at) : undefined,
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    inputs: parseDatasetVersionRefs(row.inputs),
    output: row.output_version_id
      ? {
          datasetId: row.dataset_id,
          versionId: row.output_version_id,
        }
      : undefined,
    rowsWritten: row.rows_written ?? undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, PIPELINE_RUN_FAILURE_CODES),
  }
}

function assertOptionalNonNegativeInteger(value: number | undefined, fieldName: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new PipelineRunError(
      `[SixbSqlite] Pipeline run ${fieldName} must be a non-negative integer.`
    )
  }
}

interface PipelineRunDatabaseRow extends SqliteRunExecutionColumns {
  project_id: string
  id: string
  execution_id: string
  pipeline_id: string
  status: PipelineRunRecord["status"]
  available_at: string | null
  queued_at: string
  started_at: string | null
  finished_at: string | null
  output_dataset_id: string | null
  output_version_id: string | null
  error: string | null
}

interface PipelineStepRunDatabaseRow {
  project_id: string
  id: string
  pipeline_run_id: string
  pipeline_id: string
  step_id: string
  dataset_id: string
  mode: PipelineStepRunRecord["mode"]
  status: PipelineStepRunRecord["status"]
  started_at: string
  commit_prepared_at: string | null
  finished_at: string | null
  inputs: string
  output_version_id: string | null
  rows_written: number | null
  error: string | null
}
