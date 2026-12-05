import type { Database } from "bun:sqlite"
import type { JsonValue } from "@sixb/core"
import { parseSixbFailure, serializeSixbFailure } from "@sixb/core/internal/errors"
import {
  canFinishSyncRun,
  canRequeueSyncRunAfterEnqueueFailure,
  mayFinishRun,
} from "@sixb/core/internal/storage"
import { assertSyncRunExecution } from "@sixb/core/internal/sync-run-storage-provider"
import type {
  ClaimNextRunInput,
  ClaimRunInput,
  ConfirmRunExecutionInput,
  ExecutionStorage,
  FinishSyncRunInput,
  HandBackRunInput,
  ListLatestSyncConnectionRunsInput,
  ListLatestSyncRunsInput,
  ListLatestSyncRunsResult,
  ListLostRunsInput,
  ListSyncRunsInput,
  ListSyncRunsResult,
  OldestQueuedSyncRunInput,
  PrepareSyncRunCommitInput,
  QueueSyncRunInput,
  ReleaseRunExecutionInput,
  RenewRunInput,
  RequestedRun,
  RunClaim,
  SyncRunRecord,
  SyncRunStorage,
  TakenRun,
} from "@sixb/core/storage"
import { SYNC_RUN_FAILURE_CODES, SyncRunError } from "@sixb/core/storage"
import { queryLatestRunsByOwnerId } from "./latest-run-query"
import {
  claimNextSqliteRun,
  claimSqliteRun,
  confirmSqliteRunExecution,
  handBackSqliteRun,
  listLostSqliteRuns,
  readRunningSqliteSibling,
  releaseSqliteRun,
  renewSqliteRun,
  requireHeldSqliteRun,
  requireSqliteRun,
  type SqliteRunExecutionColumns,
  type SqliteRunTable,
  sqliteRunExecutionFields,
} from "./run-claim-sql"
import { SqliteRunJoinStorage } from "./run-joins-sql"
import {
  appendRunListFilters,
  hasEmptyStatuses,
  queryRunList,
  type SqliteValue,
} from "./run-list-query"
import {
  closeSqliteStoreConnection,
  openSqliteStoreConnection,
  type SqliteStoreConnection,
} from "./transactions"

export interface SqliteSyncRunStorageOptions {
  /** Execution lookup sharing the same provider transaction. */
  executions: ExecutionStorage
  /** Path to SQLite database file. Defaults to ':memory:' for in-memory database. */
  path?: string
  /** Internal shared connection used by bundled SqliteStorage. */
  connection?: SqliteStoreConnection
}

const SYNC_RUNS: SqliteRunTable<DatabaseRow, SyncRunRecord> = {
  name: "sync_runs",
  // One run of a Sync runs at a time (see `SyncRunStorage.claimNext`).
  group: { column: "sync_id", of: (run) => run.syncId },
  toRun: rowToSyncRunRecord,
  notFound: (projectId, id) =>
    new SyncRunError(`[SixbSqlite] Sync run '${id}' not found for project '${projectId}'.`),
  staleExecution,
}

export class SqliteSyncRunStorage implements SyncRunStorage {
  private readonly connection: SqliteStoreConnection
  private readonly db: Database
  readonly joins: SqliteRunJoinStorage
  private readonly executions: ExecutionStorage

  constructor(options: SqliteSyncRunStorageOptions) {
    this.connection = openSqliteStoreConnection(options)
    this.db = this.connection.db
    this.joins = new SqliteRunJoinStorage(
      this.db,
      "sync_run_joins",
      (join) =>
        new SyncRunError(
          `[SixbSqlite] Sync run '${join.runId}' already joined another run in project '${join.projectId}'.`
        )
    )
    this.executions = options.executions
  }

  async queue(input: QueueSyncRunInput): Promise<SyncRunRecord> {
    const queuedAt = input.queuedAt ?? new Date()
    await assertSyncRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      syncId: input.syncId,
    })

    try {
      this.db
        .query(
          `
          INSERT INTO sync_runs (
            project_id,
            id,
            execution_id,
            sync_id,
            connection_id,
            dataset_id,
            mode,
            status,
            queued_at,
            started_at,
            expected_latest_version_id,
            commit_message
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        `
        )
        .run(
          input.projectId,
          input.id,
          input.executionId,
          input.syncId,
          input.connectionId ?? null,
          input.datasetId,
          input.mode,
          "queued",
          queuedAt.toISOString(),
          input.expectedLatestVersionId ?? null,
          input.commitMessage ?? null
        )
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return this.requeueAfterEnqueueFailure(input, queuedAt)
      }

      throw error
    }

    const record = await this.getById({ projectId: input.projectId, id: input.id })
    if (!record) {
      throw new SyncRunError(
        `[SixbSqlite] Failed to load sync run '${input.id}' for project '${input.projectId}'.`
      )
    }

    return record
  }

  private async requeueAfterEnqueueFailure(
    input: QueueSyncRunInput,
    queuedAt: Date
  ): Promise<SyncRunRecord> {
    return this.db.transaction(() => {
      const existing = this.db
        .query("SELECT * FROM sync_runs WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.id) as DatabaseRow | null
      if (!existing || !canRequeueSyncRunAfterEnqueueFailure(rowToSyncRunRecord(existing), input)) {
        throw new SyncRunError(
          `[SixbSqlite] Sync run '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      this.db
        .query(
          `
          UPDATE sync_runs
          SET status = ?, queued_at = ?, attempt = 0, execution_token = NULL,
              execution_queue_lease_expires_at = NULL, available_at = NULL,
              commit_prepared_at = NULL,
              started_at = NULL, finished_at = NULL,
              rows_read = NULL, output_version_id = NULL, error = NULL, checkpoint = NULL
          WHERE project_id = ? AND id = ?
        `
        )
        .run("queued", queuedAt.toISOString(), input.projectId, input.id)

      const updated = this.db
        .query("SELECT * FROM sync_runs WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.id) as DatabaseRow
      return rowToSyncRunRecord(updated)
    })()
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<SyncRunRecord> | null> {
    return claimNextSqliteRun(this.db, SYNC_RUNS, input.projectId)
  }

  async startOrReclaim(input: ClaimRunInput): Promise<RunClaim<SyncRunRecord>> {
    return this.db.transaction((): RunClaim<SyncRunRecord> => {
      const run = requireSqliteRun(this.db, SYNC_RUNS, input.projectId, input.id)
      const sibling = readRunningSqliteSibling(this.db, SYNC_RUNS, input.projectId, run)

      return claimSqliteRun(this.db, SYNC_RUNS, input, sibling)
    })()
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewSqliteRun(this.db, SYNC_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<void> {
    handBackSqliteRun(this.db, SYNC_RUNS, input)
  }

  async confirmExecutionOwnership(input: ConfirmRunExecutionInput): Promise<SyncRunRecord> {
    return this.db.transaction(() => confirmSqliteRunExecution(this.db, SYNC_RUNS, input))()
  }

  async listLost(input: ListLostRunsInput): Promise<readonly SyncRunRecord[]> {
    return listLostSqliteRuns(this.db, SYNC_RUNS, input)
  }

  async releaseExecution(input: ReleaseRunExecutionInput): Promise<void> {
    releaseSqliteRun(this.db, SYNC_RUNS, input)
  }

  async prepareCommit(input: PrepareSyncRunCommitInput): Promise<SyncRunRecord> {
    return this.db.transaction(() => {
      requireHeldSqliteRun(this.db, SYNC_RUNS, input)

      this.db
        .query(
          `
          UPDATE sync_runs SET rows_read = ?, checkpoint = ?, commit_prepared_at = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(
          input.rowsRead,
          serializeCheckpoint(input.checkpoint),
          (input.preparedAt ?? new Date()).toISOString(),
          input.projectId,
          input.id
        )

      return requireSqliteRun(this.db, SYNC_RUNS, input.projectId, input.id)
    })()
  }

  async finish(input: FinishSyncRunInput): Promise<SyncRunRecord> {
    return this.db.transaction(() => {
      const existing = requireSqliteRun(this.db, SYNC_RUNS, input.projectId, input.id)

      if (!canFinishSyncRun(existing.status, input)) {
        throw new SyncRunError(
          `[SixbSqlite] Sync run '${input.id}' cannot finish from status '${existing.status}'.`
        )
      }

      if (!mayFinishRun(existing, input)) throw staleExecution(input.id)

      if (input.status === "succeeded") {
        if (input.output && input.output.datasetId !== existing.datasetId) {
          throw new SyncRunError(
            `[SixbSqlite] Sync run '${input.id}' output dataset '${input.output.datasetId}' does not match '${existing.datasetId}'.`
          )
        }
        if (!input.output && input.rowsRead !== 0 && existing.mode !== "merge") {
          throw new SyncRunError(
            `[SixbSqlite] Sync run '${input.id}' may omit its output with rows read only for an initial merge no-op.`
          )
        }
      }

      this.db
        .query(
          `
          UPDATE sync_runs
          SET
            status = ?,
            execution_token = NULL,
            execution_queue_lease_expires_at = NULL,
            finished_at = ?,
            rows_read = ?,
            output_version_id = ?,
            error = ?,
            checkpoint = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(
          input.status,
          (input.finishedAt ?? new Date()).toISOString(),
          input.status === "succeeded"
            ? input.rowsRead
            : (input.rowsRead ?? existing.rowsRead ?? null),
          input.status === "succeeded" ? (input.output?.versionId ?? null) : null,
          input.status === "succeeded" || input.error === undefined
            ? null
            : serializeSixbFailure(input.error, SYNC_RUN_FAILURE_CODES),
          input.status === "succeeded" ? serializeCheckpoint(input.checkpoint) : null,
          input.projectId,
          input.id
        )

      return requireSqliteRun(this.db, SYNC_RUNS, input.projectId, input.id)
    })()
  }

  async getById(params: { projectId: string; id: string }): Promise<SyncRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM sync_runs WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as DatabaseRow | null

    return row ? rowToSyncRunRecord(row) : null
  }

  async list(input: ListSyncRunsInput): Promise<ListSyncRunsResult> {
    if (hasEmptyStatuses(input) || input.syncIds?.length === 0) {
      return {
        runs: [],
        hasMore: false,
        total: 0,
      }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.syncId) {
      whereClauses.push("sync_id = ?")
      args.push(input.syncId)
    }

    if (input.syncIds) {
      whereClauses.push(`sync_id IN (${input.syncIds.map(() => "?").join(", ")})`)
      args.push(...input.syncIds)
    }

    if (input.connectionId === null) {
      whereClauses.push("connection_id IS NULL")
    } else if (input.connectionId !== undefined) {
      whereClauses.push("connection_id = ?")
      args.push(input.connectionId)
    }

    if (input.visibleConnectionIds) {
      const visible = visibleConnectionsFilter(input.visibleConnectionIds)
      whereClauses.push(visible.clause)
      args.push(...visible.args)
    }

    if (input.datasetId) {
      whereClauses.push("dataset_id = ?")
      args.push(input.datasetId)
    }

    appendRunListFilters(whereClauses, args, input, "COALESCE(started_at, queued_at)")

    const { rows, total, hasMore } = queryRunList<DatabaseRow>({
      db: this.db,
      tableName: "sync_runs",
      whereClauses,
      args,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return {
      runs: rows.map(rowToSyncRunRecord),
      hasMore,
      total,
    }
  }

  async oldestQueued(input: OldestQueuedSyncRunInput): Promise<SyncRunRecord | null> {
    const row = this.db
      .query(
        `
        SELECT * FROM sync_runs
        WHERE project_id = ? AND sync_id = ? AND connection_id IS ? AND status = 'queued'
        ORDER BY queued_at, id
        LIMIT 1
      `
      )
      .get(input.projectId, input.syncId, input.connectionId ?? null) as DatabaseRow | null

    return row ? rowToSyncRunRecord(row) : null
  }

  // One write transaction runs at a time here: nothing else can be admitted meanwhile.
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async getRequested(params: {
    projectId: string
    id: string
  }): Promise<RequestedRun<SyncRunRecord>> {
    return {
      run: await this.getById(params),
      join: await this.joins.get({ projectId: params.projectId, runId: params.id }),
    }
  }

  async listLatestBySyncIds(input: ListLatestSyncRunsInput): Promise<ListLatestSyncRunsResult> {
    const rows = queryLatestRunsByOwnerId<DatabaseRow>({
      db: this.db,
      tableName: "sync_runs",
      ownerColumn: "sync_id",
      ownerIds: input.syncIds,
      projectId: input.projectId,
      ownerIdFor: (row) => row.sync_id,
      ...(input.visibleConnectionIds === undefined
        ? {}
        : { filter: visibleConnectionsFilter(input.visibleConnectionIds) }),
    })

    return {
      runs: rows.map(rowToSyncRunRecord),
    }
  }

  async listLatestByConnection(
    input: ListLatestSyncConnectionRunsInput
  ): Promise<ListLatestSyncRunsResult> {
    if (input.syncIds.length === 0 || input.connectionIds?.length === 0) return { runs: [] }

    const marks = (values: readonly string[]) => values.map(() => "?").join(", ")
    const connectionFilter =
      input.connectionIds === undefined
        ? "connection_id IS NOT NULL"
        : `connection_id IN (${marks(input.connectionIds)})`
    const rows = this.db
      .query(
        `
          SELECT * FROM (
            SELECT
              *,
              ROW_NUMBER() OVER (
                PARTITION BY sync_id, connection_id
                ORDER BY COALESCE(started_at, queued_at) DESC, id DESC
              ) AS sixb_latest_rank
            FROM sync_runs
            WHERE project_id = ? AND sync_id IN (${marks(input.syncIds)}) AND ${connectionFilter}
          )
          WHERE sixb_latest_rank = 1
        `
      )
      .all(input.projectId, ...input.syncIds, ...(input.connectionIds ?? [])) as DatabaseRow[]

    return { runs: rows.map(rowToSyncRunRecord) }
  }

  close(): void {
    closeSqliteStoreConnection(this.connection)
  }
}

/** `visibleConnectionIds` as a condition: runs of those connections, and runs that read none. */
function visibleConnectionsFilter(connectionIds: readonly string[]) {
  const clause =
    connectionIds.length === 0
      ? "connection_id IS NULL"
      : `(connection_id IS NULL OR connection_id IN (${connectionIds.map(() => "?").join(", ")}))`

  return { clause, args: connectionIds }
}

function staleExecution(id: string): SyncRunError {
  return new SyncRunError(`[SixbSqlite] Execution token is no longer current on sync run '${id}'.`)
}

function serializeCheckpoint(checkpoint: JsonValue | undefined): string | null {
  return checkpoint !== undefined ? JSON.stringify(checkpoint) : null
}

function parseCheckpoint(value: string | null | undefined): JsonValue | undefined {
  return value != null ? (JSON.parse(value) as JsonValue) : undefined
}

function rowToSyncRunRecord(row: DatabaseRow): SyncRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    syncId: row.sync_id,
    ...(row.connection_id === null ? {} : { connectionId: row.connection_id }),
    datasetId: row.dataset_id,
    mode: row.mode,
    status: row.status,
    ...sqliteRunExecutionFields(row),
    availableAt: row.available_at ? new Date(row.available_at) : undefined,
    commitPreparedAt: row.commit_prepared_at ? new Date(row.commit_prepared_at) : undefined,
    queuedAt: new Date(row.queued_at),
    startedAt: row.started_at ? new Date(row.started_at) : undefined,
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    rowsRead: row.rows_read ?? undefined,
    output: row.output_version_id
      ? {
          datasetId: row.dataset_id,
          versionId: row.output_version_id,
        }
      : undefined,
    expectedLatestVersionId: row.expected_latest_version_id ?? undefined,
    commitMessage: row.commit_message ?? undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, SYNC_RUN_FAILURE_CODES),
    checkpoint: parseCheckpoint(row.checkpoint),
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed")
}

interface DatabaseRow extends SqliteRunExecutionColumns {
  project_id: string
  id: string
  execution_id: string
  sync_id: string
  connection_id: string | null
  dataset_id: string
  mode: SyncRunRecord["mode"]
  status: SyncRunRecord["status"]
  available_at: string | null
  commit_prepared_at: string | null
  queued_at: string
  started_at: string | null
  finished_at: string | null
  rows_read: number | null
  output_version_id: string | null
  expected_latest_version_id: string | null
  commit_message: string | null
  error: string | null
  checkpoint: string | null
}
