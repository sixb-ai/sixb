import type { JsonValue } from "@sixb/core"
import { parseSixbFailure, serializeSixbFailure } from "@sixb/core/internal/errors"
import { assertPipelineRunExecution } from "@sixb/core/internal/pipeline-run-storage-provider"
import { canFinishPipelineRun, planRunCancel } from "@sixb/core/internal/storage"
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
import type { SqlParameter } from "./pg-client"
import {
  cancelLostPgRun,
  claimNextPgRun,
  handBackPgRun,
  holdsPgRun,
  listLostPgRuns,
  lockHeldPgRun,
  lockPgRun,
  mayFinishPgRun,
  type PgRunExecutionColumns,
  pgRunExecutionFields,
  type PgRunGroup,
  type PgRunTable,
  renewPgRun,
} from "./run-claim-sql"
import { getPgRequestedRun, lockPgJoinKey, lockPgRunId, PgRunJoinStorage } from "./run-joins-sql"
import { appendRunListFilters, hasEmptyStatuses, queryRunList } from "./run-list-query"
import { queryRunSpans, type RunFilters } from "./run-span-query"
import { isUniqueViolation } from "./storage-errors"
import { type PgStoreClient, runPgTransaction } from "./transactions"

/** One run of a Pipeline runs at a time (see `PipelineRunStorage.claimNext`). */
const ONE_RUN_PER_PIPELINE: PgRunGroup<PipelineRunRecord> = {
  column: "pipeline_id",
  of: (run) => run.pipelineId,
  lockKey: (projectId, pipelineId) => `pipeline-runs:${JSON.stringify([projectId, pipelineId])}`,
}

const PIPELINE_RUNS: PgRunTable<PipelineRunDatabaseRow, PipelineRunRecord> = {
  name: "pipeline_runs",
  returning: "*",
  group: ONE_RUN_PER_PIPELINE,
  toRun: rowToPipelineRunRecord,
  notFound: (projectId, id) =>
    new PipelineRunError(`[SixbPg] Pipeline run '${id}' not found for project '${projectId}'.`),
  staleExecution,
}

export class PgPipelineRunStorage implements PipelineRunStorage {
  readonly joins: PgRunJoinStorage

  constructor(
    private readonly sql: PgStoreClient,
    private readonly executions: ExecutionStorage,
    /** Where renewals run: a connection of their own, so they never wait behind work. */
    private readonly leases: PgStoreClient = sql
  ) {
    this.joins = new PgRunJoinStorage(
      sql,
      "pipeline_run_joins",
      (join) =>
        new PipelineRunError(
          `[SixbPg] Pipeline run '${join.runId}' already joined another run in project '${join.projectId}'.`
        )
    )
  }

  async queue(input: QueuePipelineRunInput): Promise<PipelineRunRecord> {
    await assertPipelineRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      pipelineId: input.pipelineId,
    })
    try {
      const [row] = await this.sql<PipelineRunDatabaseRow[]>`
        INSERT INTO pipeline_runs (
          project_id,
          id,
          execution_id,
          pipeline_id,
          status,
          queued_at,
          started_at
        ) VALUES (
          ${input.projectId},
          ${input.id},
          ${input.executionId},
          ${input.pipelineId},
          ${"queued"},
          ${input.queuedAt ?? new Date()},
          ${null}
        )
        RETURNING *
      `

      return rowToPipelineRunRecord(row)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline run '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<PipelineRunRecord> | null> {
    return claimNextPgRun(this.sql, PIPELINE_RUNS, input.projectId)
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewPgRun(this.leases, PIPELINE_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackPgRun(this.sql, PIPELINE_RUNS, input)
  }

  async listLost(input: ListLostRunsInput): Promise<readonly PipelineRunRecord[]> {
    return listLostPgRuns(this.sql, PIPELINE_RUNS, input)
  }

  async finish(input: FinishPipelineRunInput): Promise<PipelineRunRecord> {
    return this.finishOn(this.sql, input)
  }

  async cancelLost(input: CancelLostRunInput): Promise<PipelineRunRecord | null> {
    const { projectId, id, error } = input
    return cancelLostPgRun(this.sql, PIPELINE_RUNS, input, (tx) =>
      this.cancelWithSteps(tx, { projectId, id, error, cancelledAt: new Date() })
    )
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<PipelineRunRecord>> {
    const { projectId, id } = input
    return runPgTransaction(this.sql, async (tx) => {
      const run = await lockPgRun(tx, PIPELINE_RUNS, projectId, id)
      const [saving] = await tx<Pick<PipelineStepRunDatabaseRow, "commit_prepared_at">[]>`
        SELECT commit_prepared_at FROM pipeline_step_runs
        WHERE project_id = ${projectId} AND pipeline_run_id = ${id} AND status = 'running'
          AND commit_prepared_at IS NOT NULL
        LIMIT 1
      `
      const outcome = planRunCancel({
        status: run.status,
        ...(saving?.commit_prepared_at
          ? { commitPreparedAt: new Date(saving.commit_prepared_at) }
          : {}),
      })
      if (outcome !== "cancelled") return { outcome, run }

      return { outcome, run: await this.cancelWithSteps(tx, input) }
    })
  }

  /** Ends the run's running steps in its transaction: when that fails, neither has ended. */
  private async cancelWithSteps(
    tx: PgStoreClient,
    { projectId, id, error, cancelledAt }: CancelRunInput
  ): Promise<PipelineRunRecord> {
    await tx`
      UPDATE pipeline_step_runs
      SET status = 'cancelled', finished_at = ${cancelledAt}, output_version_id = ${null},
        error = ${serializeSixbFailure(error, PIPELINE_RUN_FAILURE_CODES)}::text::jsonb
      WHERE project_id = ${projectId} AND pipeline_run_id = ${id} AND status = 'running'
    `
    return this.finishOn(tx, {
      projectId,
      id,
      status: "cancelled",
      error,
      finishedAt: cancelledAt,
    })
  }

  /** `finish`, in the caller's transaction when `client` is one. */
  private finishOn(
    client: PgStoreClient,
    input: FinishPipelineRunInput
  ): Promise<PipelineRunRecord> {
    return runPgTransaction(client, async (tx) => {
      const existing = await lockPgRun(tx, PIPELINE_RUNS, input.projectId, input.id)

      if (!canFinishPipelineRun(existing.status, input)) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline run '${input.id}' cannot finish from status '${existing.status}'.`
        )
      }

      if (!(await mayFinishPgRun(tx, existing, input))) throw staleExecution(input.id)

      const [updated] =
        input.status === "succeeded"
          ? await tx<PipelineRunDatabaseRow[]>`
              UPDATE pipeline_runs
              SET
                status = ${input.status},
                execution_token = ${null},
                execution_lease_expires_at = ${null},
                finished_at = ${input.finishedAt ?? new Date()},
                output_dataset_id = ${input.output?.datasetId ?? null},
                output_version_id = ${input.output?.versionId ?? null},
                error = ${null}
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `
          : await tx<PipelineRunDatabaseRow[]>`
              UPDATE pipeline_runs
              SET
                status = ${input.status},
                execution_token = ${null},
                execution_lease_expires_at = ${null},
                finished_at = ${input.finishedAt ?? new Date()},
                output_dataset_id = ${null},
                output_version_id = ${null},
                error = ${input.error === undefined ? null : serializeSixbFailure(input.error, PIPELINE_RUN_FAILURE_CODES)}::text::jsonb
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `

      return rowToPipelineRunRecord(updated)
    })
  }

  async startStep(input: StartPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const pipelineRun = await lockPgRun(tx, PIPELINE_RUNS, input.projectId, input.pipelineRunId)

      if (pipelineRun.status !== "running") {
        throw new PipelineRunError(
          `[SixbPg] Pipeline run '${input.pipelineRunId}' for project '${input.projectId}' is already terminal.`
        )
      }

      if (!(await holdsPgRun(tx, pipelineRun, input.executionToken))) {
        throw staleExecution(input.pipelineRunId)
      }

      if (pipelineRun.pipelineId !== input.pipelineId) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline step run '${input.id}' pipeline '${input.pipelineId}' does not match pipeline run '${input.pipelineRunId}' pipeline '${pipelineRun.pipelineId}'.`
        )
      }

      const [restarted] = await tx<PipelineStepRunDatabaseRow[]>`
        UPDATE pipeline_step_runs
        SET inputs = ${JSON.stringify(input.inputs)}::text::jsonb
        WHERE project_id = ${input.projectId} AND id = ${input.id} AND status = ${"running"}
        RETURNING *
      `
      if (restarted) return rowToPipelineStepRunRecord(restarted)

      try {
        const [row] = await tx<PipelineStepRunDatabaseRow[]>`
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
          ) VALUES (
            ${input.projectId},
            ${input.id},
            ${input.pipelineRunId},
            ${input.pipelineId},
            ${input.stepId},
            ${input.datasetId},
            ${input.mode},
            ${"running"},
            ${input.startedAt ?? new Date()},
            ${JSON.stringify(input.inputs)}::text::jsonb
          )
          RETURNING *
        `

        return rowToPipelineStepRunRecord(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new PipelineRunError(
            `[SixbPg] Pipeline step run '${input.id}' already exists for project '${input.projectId}'.`
          )
        }

        throw error
      }
    })
  }

  async prepareStepCommit(input: PreparePipelineStepCommitInput): Promise<PipelineStepRunRecord> {
    const { projectId, id, executionToken } = input
    return runPgTransaction(this.sql, async (tx) => {
      const [step] = await tx<PipelineStepRunDatabaseRow[]>`
        SELECT * FROM pipeline_step_runs WHERE project_id = ${projectId} AND id = ${id}
      `
      if (!step) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline step run '${id}' not found for project '${projectId}'.`
        )
      }

      // The run's row is what a cancel holds: whichever has it first decides for both.
      const run = { projectId, id: step.pipeline_run_id, executionToken }
      await lockHeldPgRun(tx, PIPELINE_RUNS, run)

      const [prepared] = await tx<PipelineStepRunDatabaseRow[]>`
        UPDATE pipeline_step_runs SET commit_prepared_at = ${new Date()}
        WHERE project_id = ${projectId} AND id = ${id} AND status = 'running'
        RETURNING *
      `
      if (!prepared) throw staleExecution(step.pipeline_run_id)
      return rowToPipelineStepRunRecord(prepared)
    })
  }

  async finishStep(input: FinishPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    assertOptionalNonNegativeInteger(input.rowsWritten, "rowsWritten")

    return runPgTransaction(this.sql, async (tx) => {
      const [existing] = await tx<PipelineStepRunDatabaseRow[]>`
        SELECT * FROM pipeline_step_runs
        WHERE project_id = ${input.projectId} AND id = ${input.id}
      `

      if (!existing) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline step run '${input.id}' not found for project '${input.projectId}'.`
        )
      }

      if (existing.status !== "running") {
        throw new PipelineRunError(
          `[SixbPg] Pipeline step run '${input.id}' for project '${input.projectId}' is already terminal.`
        )
      }

      const pipelineRun = await lockPgRun(
        tx,
        PIPELINE_RUNS,
        input.projectId,
        existing.pipeline_run_id
      )
      if (!(await holdsPgRun(tx, pipelineRun, input.executionToken))) {
        throw staleExecution(existing.pipeline_run_id)
      }

      if (input.status === "succeeded" && input.output.datasetId !== existing.dataset_id) {
        throw new PipelineRunError(
          `[SixbPg] Pipeline step run '${input.id}' output dataset '${input.output.datasetId}' does not match '${existing.dataset_id}'.`
        )
      }

      const [updated] =
        input.status === "succeeded"
          ? await tx<PipelineStepRunDatabaseRow[]>`
              UPDATE pipeline_step_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output_version_id = ${input.output.versionId},
                rows_written = ${input.rowsWritten ?? existing.rows_written ?? null},
                error = ${null}
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `
          : await tx<PipelineStepRunDatabaseRow[]>`
              UPDATE pipeline_step_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output_version_id = ${null},
                rows_written = ${input.rowsWritten ?? existing.rows_written ?? null},
                error = ${input.error === undefined ? null : serializeSixbFailure(input.error, PIPELINE_RUN_FAILURE_CODES)}::text::jsonb
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `

      return rowToPipelineStepRunRecord(updated)
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<PipelineRunRecord | null> {
    const [row] = await this.sql<PipelineRunDatabaseRow[]>`
      SELECT * FROM pipeline_runs
      WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

    return row ? rowToPipelineRunRecord(row) : null
  }

  async list(input: ListPipelineRunsInput): Promise<ListPipelineRunsResult> {
    const filters = pipelineRunFilters(input)
    if (!filters) return { runs: [], hasMore: false, total: 0 }

    const { rows, total, hasMore } = await queryRunList<PipelineRunDatabaseRow>({
      sql: this.sql,
      tableName: "pipeline_runs",
      ...filters,
      nextIndex: filters.params.length + 1,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })
    const runs = rows.map(rowToPipelineRunRecord)

    return {
      runs,
      hasMore,
      total,
    }
  }

  async listSpans(input: ListPipelineRunSpansInput): Promise<readonly RunSpan[]> {
    const filters = pipelineRunFilters(input)
    if (!filters) return []
    return queryRunSpans({
      sql: this.sql,
      tableName: "pipeline_runs",
      ...filters,
      limit: input.limit,
    })
  }

  async listLatestByPipelineIds(
    input: ListLatestPipelineRunsInput
  ): Promise<ListLatestPipelineRunsResult> {
    const rows = await queryLatestRunsByOwnerId<PipelineRunDatabaseRow>({
      sql: this.sql,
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
    await lockPgJoinKey(
      this.sql,
      `pipeline-run-join:${JSON.stringify([input.projectId, input.pipelineId])}`
    )

    const [row] = await this.sql<PipelineRunDatabaseRow[]>`
      SELECT * FROM pipeline_runs
      WHERE project_id = ${input.projectId} AND pipeline_id = ${input.pipelineId}
        AND status = 'queued' AND queued_at > ${input.queuedAfter}
      ORDER BY queued_at, id
      LIMIT 1
    `

    return row ? rowToPipelineRunRecord(row) : null
  }

  async lockRunId(params: { projectId: string; id: string }): Promise<void> {
    await lockPgRunId(this.sql, "pipeline_runs", params)
  }

  async getRequested(params: {
    projectId: string
    id: string
  }): Promise<RequestedRun<PipelineRunRecord>> {
    return getPgRequestedRun(this.sql, PIPELINE_RUNS, "pipeline_run_joins", params)
  }

  async listSteps(input: ListPipelineStepRunsInput): Promise<ListPipelineStepRunsResult> {
    if (hasEmptyStatuses(input)) {
      return {
        steps: [],
        hasMore: false,
        total: 0,
      }
    }

    const whereClauses = ["project_id = $1"]
    const params: SqlParameter[] = [input.projectId]
    let index = 2

    if (input.pipelineRunId) {
      whereClauses.push(`pipeline_run_id = $${index++}`)
      params.push(input.pipelineRunId)
    }

    if (input.pipelineRunIds) {
      const placeholders = input.pipelineRunIds.map(() => `$${index++}`)
      whereClauses.push(`pipeline_run_id IN (${placeholders.join(", ") || "NULL"})`)
      params.push(...input.pipelineRunIds)
    }

    if (input.pipelineId) {
      whereClauses.push(`pipeline_id = $${index++}`)
      params.push(input.pipelineId)
    }

    if (input.stepId) {
      whereClauses.push(`step_id = $${index++}`)
      params.push(input.stepId)
    }

    if (input.datasetId) {
      whereClauses.push(`dataset_id = $${index++}`)
      params.push(input.datasetId)
    }

    index = appendRunListFilters(whereClauses, params, index, input)

    const { rows, total, hasMore } = await queryRunList<PipelineStepRunDatabaseRow>({
      sql: this.sql,
      tableName: "pipeline_step_runs",
      ...(input.pipelineRunId || input.pipelineRunIds ? { work: "short" as const } : {}),
      whereClauses,
      params,
      nextIndex: index,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })
    const steps = rows.map(rowToPipelineStepRunRecord)

    return {
      steps,
      hasMore,
      total,
    }
  }
}

/** The runs `input` matches, before its page. Null when it can match none. */
function pipelineRunFilters(input: ListPipelineRunsInput): RunFilters | null {
  if (hasEmptyStatuses(input) || input.pipelineIds?.length === 0) {
    return null
  }

  const whereClauses = ["project_id = $1"]
  const params: SqlParameter[] = [input.projectId]
  let index = 2

  if (input.pipelineId) {
    whereClauses.push(`pipeline_id = $${index++}`)
    params.push(input.pipelineId)
  }

  if (input.pipelineIds) {
    const placeholders = input.pipelineIds.map(() => `$${index++}`).join(", ")
    whereClauses.push(`pipeline_id IN (${placeholders})`)
    params.push(...input.pipelineIds)
  }

  appendRunListFilters(whereClauses, params, index, input, "COALESCE(started_at, queued_at)")

  return { whereClauses, params }
}

function staleExecution(id: string): PipelineRunError {
  return new PipelineRunError(
    `[SixbPg] Execution token is no longer current on pipeline run '${id}'.`
  )
}

function rowToPipelineRunRecord(row: PipelineRunDatabaseRow): PipelineRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    pipelineId: row.pipeline_id,
    status: row.status,
    ...pgRunExecutionFields(row),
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
    rowsWritten: row.rows_written != null ? Number(row.rows_written) : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, PIPELINE_RUN_FAILURE_CODES),
  }
}

function parseDatasetVersionRefs(
  value: readonly DatasetVersionRef[] | string
): readonly DatasetVersionRef[] {
  return typeof value === "string" ? (JSON.parse(value) as readonly DatasetVersionRef[]) : value
}

function assertOptionalNonNegativeInteger(value: number | undefined, fieldName: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new PipelineRunError(`[SixbPg] Pipeline run ${fieldName} must be a non-negative integer.`)
  }
}

interface PipelineRunDatabaseRow extends PgRunExecutionColumns {
  project_id: string
  id: string
  execution_id: string
  pipeline_id: string
  status: PipelineRunRecord["status"]
  available_at: Date | string | null
  queued_at: Date | string
  started_at: Date | string | null
  finished_at: Date | string | null
  output_dataset_id: string | null
  output_version_id: string | null
  error: JsonValue | null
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
  started_at: Date | string
  commit_prepared_at: Date | string | null
  finished_at: Date | string | null
  inputs: readonly DatasetVersionRef[] | string
  output_version_id: string | null
  rows_written: number | string | null
  error: JsonValue | null
}
