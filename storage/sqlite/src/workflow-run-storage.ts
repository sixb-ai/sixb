import type { Database } from "bun:sqlite"
import { parseSixbFailure, serializeSixbFailure } from "@sixb/core/internal/errors"
import {
  assertCancelSawNodes,
  holdsRun,
  isLostRun,
  LEGACY_WAIT_REASON,
  mayFinishRun,
  newRunExecution,
  parkWakeAt,
  planWake,
  planWorkflowRunResume,
  RUN_LEASE_MS,
  STALE_RUN_AFTER_MS,
  WORKFLOW_NODE_EARLIER_ERRORS_LIMIT,
  WORKFLOW_WAIT_REASONS,
  withEarlierError,
} from "@sixb/core/internal/storage"
import {
  assertMayRetryRun,
  assertQueuesChildren,
  assertWorkflowAgentNodeRunExecution,
  assertWorkflowRunExecution,
  countWorkflowChildren,
  isInLine,
  lostWorkflowRunCandidate,
  planWorkflowRunClaim,
  type WorkflowRunClaimInput,
  workflowRunConcurrencyLimit,
} from "@sixb/core/internal/workflow-run-storage-provider"
import type { WorkflowIOSnapshot } from "@sixb/core/internal/workflows"
import type {
  CancelLostWorkflowRunInput,
  CancelledWorkflowRun,
  CancelQueuedWorkflowChildRunsInput,
  CancelWorkflowAgentNodeRunInput,
  CancelWorkflowRunInput,
  ClaimNextRunInput,
  ClaimNextWorkflowRunInput,
  CountReadyInput,
  CountReadyWorkflowRunsInput,
  CreateWorkflowAgentNodeRunInput,
  ExecutionStorage,
  FinishWorkflowAgentNodeRunInput,
  FinishWorkflowNodeRunInput,
  FinishWorkflowRunInput,
  HandBackRunInput,
  HandBackWorkflowAgentNodeRunInput,
  ListDueWorkflowRunsInput,
  ListLatestWorkflowRunsInput,
  ListLatestWorkflowRunsResult,
  ListLostWorkflowRunsInput,
  ListWorkflowAgentNodeRunsInput,
  ListWorkflowAgentNodeRunsResult,
  ListWorkflowNodeRunsInput,
  ListWorkflowNodeRunsResult,
  ListWorkflowRunsInput,
  ListWorkflowRunsResult,
  LostWorkflowRunRecord,
  ParkedWorkflowRun,
  ParkWorkflowRunInput,
  QueueWorkflowChildRunsInput,
  QueueWorkflowRunInput,
  ReadyCount,
  RecordWorkflowRunDefinitionInput,
  RecordWorkflowRunJoinInput,
  RegisterWorkflowDefinitionsInput,
  RenewRunInput,
  RenewWorkflowAgentNodeRunInput,
  RestartWorkflowNodeRunInput,
  ResumedWorkflowRun,
  ResumeWorkflowNodeRunInput,
  ResumeWorkflowRunInput,
  RetryWorkflowNodeRunInput,
  RetryWorkflowRunInput,
  StartWorkflowNodeRunInput,
  TakenRun,
  WakeWorkflowRunInput,
  WokenWorkflowRun,
  WorkflowAgentNodeRunRecord,
  WorkflowAgentNodeRunStorage,
  WorkflowChildRunCounts,
  WorkflowChildRunStorage,
  WorkflowConcurrencyKeyInput,
  WorkflowDefinitionRecord,
  WorkflowDefinitionStorage,
  WorkflowNodeRunRecord,
  WorkflowNodeRunStorage,
  WorkflowRunJoinRecord,
  WorkflowRunJoinStorage,
  WorkflowRunRecord,
  WorkflowRunStorage,
  WorkflowRunWait,
} from "@sixb/core/storage"
import {
  AGENT_RUN_FAILURE_CODES,
  WORKFLOW_RUN_FAILURE_CODES,
  WorkflowReplacedChildRetriedError,
  WorkflowRunError,
} from "@sixb/core/storage"
import { queryLatestRunsByOwnerId } from "./latest-run-query"
import {
  handBackSqliteRun,
  readySinceSql,
  renewSqliteRun,
  requireSqliteRun,
  type SqliteReadyCountRow,
  type SqliteRunExecutionColumns,
  type SqliteRunTable,
  sqliteRunExecutionFields,
  takeSqliteRun,
  toReadyCounts,
} from "./run-claim-sql"
import {
  appendRunListFilters,
  hasEmptyStatuses,
  queryRunList,
  type SqliteValue,
} from "./run-list-query"
import { isUniqueConstraintError } from "./storage-errors"
import {
  closeSqliteStoreConnection,
  openSqliteStoreConnection,
  type SqliteStoreConnection,
} from "./transactions"

export interface SqliteWorkflowRunStorageOptions {
  /** Execution lookup sharing the same provider transaction. */
  executions: ExecutionStorage
  /** Path to SQLite database file. Defaults to ':memory:' for in-memory database. */
  path?: string
  /** Internal shared connection used by bundled SqliteStorage. */
  connection?: SqliteStoreConnection
}

/** How many ready runs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

/**
 * The `full_keys` and `ready` CTEs: every run `claimNext` may take, as it describes them, for
 * `countReady`. A claim stops at the first of them, so it reads its own way. `ready_at` with
 * `available_at` and `lease_expires_at` says since when each has been ready. Their parameters are
 * `readyWorkflowRunsParams`.
 */
const READY_WORKFLOW_RUNS_SQL = `
  full_keys AS MATERIALIZED (
    SELECT active.workflow_id, active.concurrency_key
    FROM workflow_runs AS active
    WHERE active.project_id = ?1
      AND active.workflow_id IN (SELECT value FROM json_each(?2))
      AND active.concurrency_key IS NOT NULL
      AND active.status IN ('running', 'waiting')
    GROUP BY active.workflow_id, active.concurrency_key
    HAVING count(*) >= coalesce(json_extract(?4, '$."' || active.workflow_id || '"'), 2147483647)
  ),
  ready AS (
    SELECT run.id, run.queued_at AS ready_at, coalesce(run.item_index, 0) AS item,
      run.available_at, run.execution_lease_expires_at AS lease_expires_at,
      run.attempt > 0 AS retry
    FROM workflow_runs AS run
    WHERE run.project_id = ?1
      AND run.workflow_id IN (SELECT value FROM json_each(?2))
      AND run.status = 'queued'
      AND run.concurrency_key IS NULL
      AND (run.sibling_limit IS NULL OR run.admitted_at IS NOT NULL)
      AND (run.available_at IS NULL OR run.available_at <= ?3)
      AND coalesce(
        CASE WHEN run.sibling_limit IS NULL THEN run.queued_at ELSE run.admitted_at END
          > ?6,
        1
      )
      AND (run.parent_run_id IS NULL OR EXISTS (
        SELECT 1 FROM workflow_runs AS parent
        WHERE parent.project_id = run.project_id AND parent.id = run.parent_run_id
          AND parent.status IN ('running', 'waiting')
      ))
    UNION ALL
    SELECT head.id, head.queued_at, coalesce(head.item_index, 0), head.available_at,
      head.execution_lease_expires_at, head.attempt > 0
    FROM (
      SELECT queued.*, row_number() OVER (
        PARTITION BY queued.workflow_id, queued.concurrency_key
        ORDER BY queued.queued_at, coalesce(queued.item_index, 0), queued.id
      ) AS place
      FROM workflow_runs AS queued
      WHERE queued.project_id = ?1
        AND queued.workflow_id IN (SELECT value FROM json_each(?2))
        AND queued.concurrency_key IS NOT NULL
        AND (queued.sibling_limit IS NULL OR queued.admitted_at IS NOT NULL)
        AND queued.status = 'queued'
    ) AS head
    WHERE head.place = 1
      AND (head.available_at IS NULL OR head.available_at <= ?3)
      AND (head.parent_run_id IS NULL OR EXISTS (
        SELECT 1 FROM workflow_runs AS parent
        WHERE parent.project_id = head.project_id AND parent.id = head.parent_run_id
          AND parent.status IN ('running', 'waiting')
      ))
      AND (head.workflow_id, head.concurrency_key) NOT IN (
        SELECT workflow_id, concurrency_key FROM full_keys
      )
      -- Counted from when its key last had room, as the sweeper counts a keyed run lost.
      AND coalesce((
        SELECT max(head.queued_at, coalesce(head.admitted_at, head.queued_at),
          coalesce(max(ended.finished_at), head.queued_at))
        FROM workflow_runs AS ended
        WHERE ended.project_id = head.project_id
          AND ended.workflow_id = head.workflow_id
          AND ended.concurrency_key = head.concurrency_key
          AND ended.finished_at IS NOT NULL
      ) > ?6, 1)
    UNION ALL
    SELECT run.id, run.execution_lease_expires_at, 0, run.available_at,
      run.execution_lease_expires_at, run.attempt > 0
    FROM workflow_runs AS run
    WHERE run.project_id = ?1
      AND run.workflow_id IN (SELECT value FROM json_each(?2))
      AND run.status = 'running'
      AND run.execution_lease_expires_at <= ?3
      AND run.execution_lease_expires_at > ?6
      AND (run.available_at IS NULL OR run.available_at <= ?3)
      AND (?7 = 0 OR run.attempt = 0)
    UNION ALL
    -- A due run is on its first try until a claim of it is handed back spent, as isRetry says.
    SELECT run.id, run.wake_at, 0, run.available_at, run.execution_lease_expires_at,
      run.execution_token IS NOT NULL AND run.attempt > 0
    FROM workflow_runs AS run
    WHERE run.project_id = ?1
      AND run.workflow_id IN (SELECT value FROM json_each(?2))
      AND run.status = 'waiting'
      AND run.wake_at <= ?3
      AND run.wake_at > ?6
      AND run.wait_reason IN (SELECT value FROM json_each(?5))
      AND (run.execution_lease_expires_at IS NULL
        OR run.execution_lease_expires_at <= ?3)
      AND (run.available_at IS NULL OR run.available_at <= ?3)
      AND (?7 = 0 OR run.execution_token IS NULL OR run.attempt = 0)
  )
`

function readyWorkflowRunsParams(
  input: Pick<
    ClaimNextWorkflowRunInput,
    "projectId" | "definitionHashes" | "concurrencyLimits" | "firstTryOnly"
  >,
  now: Date
) {
  return [
    input.projectId,
    JSON.stringify([...input.definitionHashes.keys()]),
    now.toISOString(),
    JSON.stringify(Object.fromEntries(input.concurrencyLimits ?? [])),
    JSON.stringify(WORKFLOW_WAIT_REASONS),
    new Date(now.getTime() - STALE_RUN_AFTER_MS).toISOString(),
    input.firstTryOnly ? 1 : 0,
  ] as const
}

const WORKFLOW_RUNS: SqliteRunTable<WorkflowRunDatabaseRow, WorkflowRunRecord> = {
  name: "workflow_runs",
  wakes: true,
  toRun: rowToWorkflowRunRecord,
  notFound: (projectId, id) =>
    new WorkflowRunError(`[SixbSqlite] Workflow run '${id}' not found for project '${projectId}'.`),
  staleExecution: (id) =>
    new WorkflowRunError(
      `[SixbSqlite] Execution token is no longer current on workflow run '${id}'.`
    ),
}

export class SqliteWorkflowRunStorage implements WorkflowRunStorage {
  readonly nodes: SqliteWorkflowNodeRunStorage
  readonly agentNodes: SqliteWorkflowAgentNodeRunStorage
  readonly definitions: SqliteWorkflowDefinitionStorage
  readonly joins: SqliteWorkflowRunJoinStorage
  readonly children: WorkflowChildRunStorage = {
    queue: async (input) => this.queueChildren(input),
    count: async (params) => this.countChildren(params),
    admitted: async (params) => this.admittedChildren(params),
    cancelQueued: async (input) => this.cancelQueuedChildren(input),
    listOrphaned: async (params) => this.listOrphanedChildren(params),
  }

  private readonly connection: SqliteStoreConnection
  private readonly db: Database
  private readonly executions: ExecutionStorage

  constructor(options: SqliteWorkflowRunStorageOptions) {
    this.connection = openSqliteStoreConnection(options)
    this.db = this.connection.db
    this.executions = options.executions

    this.nodes = new SqliteWorkflowNodeRunStorage(this.db)
    this.agentNodes = new SqliteWorkflowAgentNodeRunStorage(this.db, this.executions)
    this.definitions = new SqliteWorkflowDefinitionStorage(this.db)
    this.joins = new SqliteWorkflowRunJoinStorage(this.db)
  }

  async queue(input: QueueWorkflowRunInput): Promise<WorkflowRunRecord> {
    const queuedAt = input.queuedAt ?? new Date()
    await assertWorkflowRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      workflowId: input.workflowId,
    })

    try {
      this.db
        .query(
          `
          INSERT INTO workflow_runs (
            project_id,
            id,
            execution_id,
            workflow_id,
            status,
            input,
            queued_at,
            started_at,
            attempt,
            concurrency_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          input.projectId,
          input.id,
          input.executionId,
          input.workflowId,
          "queued",
          serializeRecord(input.input),
          queuedAt.toISOString(),
          queuedAt.toISOString(),
          0,
          input.concurrencyKey ?? null
        )
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new WorkflowRunError(
          `[SixbSqlite] Workflow run '${input.id}' or execution '${input.executionId}' is already linked for project '${input.projectId}'.`
        )
      }

      throw error
    }

    return this.requireWorkflowRun(input.projectId, input.id)
  }

  /**
   * The candidates `PgWorkflowRunStorage.claimNext` reads, in the same order and as lazily, each read
   * and taken in one write transaction: SQLite runs one at a time, so no other claim takes them meanwhile. Like it,
   * it leaves the runs the sweeper ends: lost since before `?6` as `listLost` counts it, or due then.
   */
  async claimNext(input: ClaimNextWorkflowRunInput): Promise<TakenRun<WorkflowRunRecord> | null> {
    const workflowIds = JSON.stringify([...input.definitionHashes.keys()])
    const limits = JSON.stringify(Object.fromEntries(input.concurrencyLimits ?? []))
    const reasons = JSON.stringify(WORKFLOW_WAIT_REASONS)

    return this.db
      .transaction((): TakenRun<WorkflowRunRecord> | null => {
        const now = new Date()
        const passed: string[] = []

        while (passed.length < CLAIM_CANDIDATES) {
          const candidate = this.db
            .query(
              `
              WITH full_keys AS MATERIALIZED (
                SELECT active.workflow_id, active.concurrency_key
                FROM workflow_runs AS active
                WHERE active.project_id = ?1
                  AND active.workflow_id IN (SELECT value FROM json_each(?2))
                  AND active.concurrency_key IS NOT NULL
                  AND active.status IN ('running', 'waiting')
                GROUP BY active.workflow_id, active.concurrency_key
                HAVING count(*)
                  >= coalesce(json_extract(?4, '$."' || active.workflow_id || '"'), 2147483647)
              ),
              next_queued AS (
                SELECT run.id, run.queued_at AS ready_at, coalesce(run.item_index, 0) AS item
                FROM workflow_runs AS run
                WHERE run.project_id = ?1
                  AND run.workflow_id IN (SELECT value FROM json_each(?2))
                  AND run.id NOT IN (SELECT value FROM json_each(?7))
                  AND run.status = 'queued'
                  AND (run.sibling_limit IS NULL OR run.admitted_at IS NOT NULL)
                  AND (run.available_at IS NULL OR run.available_at <= ?3)
                  AND (run.concurrency_key IS NULL OR (
                    (run.workflow_id, run.concurrency_key) NOT IN (
                      SELECT workflow_id, concurrency_key FROM full_keys
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM workflow_runs AS ahead
                      WHERE ahead.project_id = run.project_id
                        AND ahead.workflow_id = run.workflow_id
                        AND ahead.concurrency_key = run.concurrency_key
                        AND ahead.status = 'queued'
                        AND (ahead.sibling_limit IS NULL OR ahead.admitted_at IS NOT NULL)
                        AND ahead.queued_at <= run.queued_at
                        AND (ahead.queued_at, coalesce(ahead.item_index, 0), ahead.id)
                          < (run.queued_at, coalesce(run.item_index, 0), run.id)
                    )
                  ))
                  -- A keyed run counts from when its key last had room, as the sweeper counts it lost.
                  AND CASE
                    WHEN run.concurrency_key IS NULL THEN coalesce(
                      CASE WHEN run.sibling_limit IS NULL THEN run.queued_at ELSE run.admitted_at END
                        > ?6,
                      1
                    )
                    WHEN max(run.queued_at, coalesce(run.admitted_at, run.queued_at)) > ?6 THEN 1
                    ELSE coalesce((
                      SELECT max(run.queued_at, coalesce(run.admitted_at, run.queued_at),
                        coalesce(max(ended.finished_at), run.queued_at))
                      FROM workflow_runs AS ended
                      WHERE ended.project_id = run.project_id
                        AND ended.workflow_id = run.workflow_id
                        AND ended.concurrency_key = run.concurrency_key
                        AND ended.finished_at IS NOT NULL
                    ) > ?6, 1)
                  END
                  AND (run.parent_run_id IS NULL OR EXISTS (
                    SELECT 1 FROM workflow_runs AS parent
                    WHERE parent.project_id = run.project_id AND parent.id = run.parent_run_id
                      AND parent.status IN ('running', 'waiting')
                  ))
                ORDER BY run.queued_at IS NULL, run.queued_at, coalesce(run.item_index, 0), run.id
                LIMIT 1
              ),
              ready AS (
                SELECT id, ready_at, item FROM next_queued
                UNION ALL
                SELECT run.id, run.execution_lease_expires_at, 0
                FROM workflow_runs AS run
                WHERE run.project_id = ?1
                  AND run.workflow_id IN (SELECT value FROM json_each(?2))
                  AND run.id NOT IN (SELECT value FROM json_each(?7))
                  AND run.status = 'running'
                  AND run.execution_lease_expires_at <= ?3
                  AND run.execution_lease_expires_at > ?6
                  AND (run.available_at IS NULL OR run.available_at <= ?3)
                  AND (?8 = 0 OR run.attempt = 0)
                UNION ALL
                SELECT run.id, run.wake_at, 0
                FROM workflow_runs AS run
                WHERE run.project_id = ?1
                  AND run.workflow_id IN (SELECT value FROM json_each(?2))
                  AND run.id NOT IN (SELECT value FROM json_each(?7))
                  AND run.status = 'waiting'
                  AND run.wake_at <= ?3
                  AND run.wake_at > ?6
                  AND run.wait_reason IN (SELECT value FROM json_each(?5))
                  AND (run.execution_lease_expires_at IS NULL
                    OR run.execution_lease_expires_at <= ?3)
                  AND (run.available_at IS NULL OR run.available_at <= ?3)
                  AND (?8 = 0 OR run.execution_token IS NULL OR run.attempt = 0)
              )
              -- A run with no queue time sorts last, as PostgreSQL sorts it.
              SELECT id FROM ready ORDER BY ready_at IS NULL, ready_at, item, id LIMIT 1
            `
            )
            .get(
              input.projectId,
              workflowIds,
              now.toISOString(),
              limits,
              reasons,
              new Date(now.getTime() - STALE_RUN_AFTER_MS).toISOString(),
              JSON.stringify(passed),
              input.firstTryOnly ? 1 : 0
            ) as { id: string } | null
          if (!candidate) return null
          passed.push(candidate.id)

          const existing = requireSqliteRun(this.db, WORKFLOW_RUNS, input.projectId, candidate.id)
          const taken = this.claimRow(existing, {
            ...input,
            id: candidate.id,
            execution: newRunExecution(now),
            claimedAt: now,
          })
          if (taken) return taken
        }

        return null
      })
      .immediate()
  }

  /** The runs `claimNext` may take, counted. */
  async countReady(input: CountReadyWorkflowRunsInput): Promise<readonly ReadyCount[]> {
    const now = new Date()
    const since = readySinceSql(["ready_at", "available_at", "lease_expires_at"])
    const rows = this.db
      .query(
        `
        WITH ${READY_WORKFLOW_RUNS_SQL}
        SELECT 'small' AS size, count(*) AS count,
          count(*) FILTER (WHERE ${since} <= ?8) AS waited,
          count(*) FILTER (WHERE retry) AS retries,
          min(${since}) AS oldest
        FROM ready
        HAVING count(*) > 0
        `
      )
      .all(
        ...readyWorkflowRunsParams(input, now),
        new Date(now.getTime() - input.waitedMs).toISOString()
      ) as SqliteReadyCountRow[]
    return toReadyCounts(rows)
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewSqliteRun(this.db, WORKFLOW_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackSqliteRun(this.db, WORKFLOW_RUNS, input)
  }

  /** Decides a claim of a run, inside the write transaction that read it, and writes it. */
  private claimRow(
    existing: WorkflowRunRecord,
    input: WorkflowRunClaimInput
  ): TakenRun<WorkflowRunRecord> | null {
    // SQLite runs one write transaction at a time: the runs ahead cannot change under it.
    const limit = workflowRunConcurrencyLimit(existing, input)
    const ahead = limit === undefined ? [] : this.readRunsAhead(existing, limit)

    // A child starts only while its parent is active.
    const parent =
      existing.status === "queued" && existing.parentRunId !== undefined
        ? (this.db
            .query("SELECT status FROM workflow_runs WHERE project_id = ? AND id = ?")
            .get(existing.projectId, existing.parentRunId) as Pick<
            WorkflowRunRecord,
            "status"
          > | null)
        : undefined

    const plan = planWorkflowRunClaim(existing, input, ahead, parent)
    if (!plan.take) return null

    return takeSqliteRun(this.db, WORKFLOW_RUNS, input, plan, {
      definition_hash: plan.definitionHash,
    })
  }

  /**
   * What `listLostSqliteRuns` lists for running and unkeyed queued runs; of the keyed queued ones,
   * the oldest of each key with room under its limit, from when its key had room.
   */
  async listLost(input: ListLostWorkflowRunsInput): Promise<readonly LostWorkflowRunRecord[]> {
    const limits = JSON.stringify(Object.fromEntries(input.concurrencyLimits ?? []))
    const rows = this.db
      .query(
        `
        WITH heads AS (
          SELECT head.*, (
            SELECT max(head.queued_at, coalesce(head.admitted_at, head.queued_at),
              coalesce(max(ended.finished_at), head.queued_at))
            FROM workflow_runs AS ended
            WHERE ended.project_id = head.project_id
              AND ended.workflow_id = head.workflow_id
              AND ended.concurrency_key = head.concurrency_key
              AND ended.finished_at IS NOT NULL
          ) AS room_since
          FROM workflow_runs AS head
          WHERE head.project_id = ?
            AND head.concurrency_key IS NOT NULL
            AND (head.sibling_limit IS NULL OR head.admitted_at IS NOT NULL)
            AND head.status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM workflow_runs AS older
              WHERE older.project_id = head.project_id
                AND older.workflow_id = head.workflow_id
                AND older.concurrency_key = head.concurrency_key
                AND older.status = 'queued'
                AND (older.sibling_limit IS NULL OR older.admitted_at IS NOT NULL)
                AND (older.queued_at, coalesce(older.item_index, 0), older.id)
                  < (head.queued_at, coalesce(head.item_index, 0), head.id)
            )
            AND (
              SELECT count(*) FROM workflow_runs AS active
              WHERE active.project_id = head.project_id
                AND active.workflow_id = head.workflow_id
                AND active.concurrency_key = head.concurrency_key
                AND active.status IN ('running', 'waiting')
            ) < coalesce(json_extract(?, '$."' || head.workflow_id || '"'), 1)
        ),
        child_heads AS (
          -- A child its node admitted, with no key to wait for: lost from when it was admitted.
          SELECT child.*, child.admitted_at AS room_since FROM workflow_runs AS child
          WHERE child.project_id = ?
            AND child.status = 'queued'
            AND child.sibling_limit IS NOT NULL
            AND child.concurrency_key IS NULL
            AND child.admitted_at IS NOT NULL
        ),
        lost AS (
          SELECT *, NULL AS room_since FROM workflow_runs
          WHERE project_id = ?
            AND status IN ('queued', 'running')
            AND (
              (status = 'queued' AND concurrency_key IS NULL AND sibling_limit IS NULL
                AND queued_at <= ?)
              OR (status = 'running' AND execution_lease_expires_at <= ?)
              OR (status = 'running' AND execution_lease_expires_at IS NULL AND started_at <= ?)
            )
          UNION ALL
          SELECT * FROM heads WHERE room_since <= ?
          UNION ALL
          SELECT * FROM child_heads WHERE room_since <= ?
        )
        SELECT * FROM lost
        ORDER BY status = 'running' DESC,
          COALESCE(execution_lease_expires_at, room_since, started_at, queued_at)
        LIMIT ?
      `
      )
      .all(
        input.projectId,
        limits,
        input.projectId,
        input.projectId,
        input.queuedBefore.toISOString(),
        input.lapsedBy.toISOString(),
        input.orphanedBefore.toISOString(),
        input.queuedBefore.toISOString(),
        input.queuedBefore.toISOString(),
        input.limit
      ) as (WorkflowRunDatabaseRow & { room_since: string | null })[]

    return rows.map((row) => ({
      ...rowToWorkflowRunRecord(row),
      ...(row.room_since === null ? {} : { roomSince: new Date(row.room_since) }),
    }))
  }

  /** A transaction here holds the database's one write lock, which covers the key. */
  async oldestQueued(
    input: WorkflowConcurrencyKeyInput & { readonly joinable?: boolean }
  ): Promise<WorkflowRunRecord | null> {
    const row = this.db
      .query(
        `
        SELECT * FROM workflow_runs
        WHERE project_id = ? AND workflow_id = ? AND concurrency_key = ? AND status = 'queued'
          AND (sibling_limit IS NULL OR admitted_at IS NOT NULL)
          AND (? = 0 OR (parent_run_id IS NULL AND current_node_index IS NULL))
        ORDER BY queued_at, coalesce(item_index, 0), id
        LIMIT 1
      `
      )
      .get(
        input.projectId,
        input.workflowId,
        input.concurrencyKey,
        input.joinable ? 1 : 0
      ) as WorkflowRunDatabaseRow | null

    return row ? rowToWorkflowRunRecord(row) : null
  }

  async getRequested(params: { projectId: string; id: string }) {
    return {
      run: await this.getById(params),
      join: await this.joins.get({ projectId: params.projectId, runId: params.id }),
    }
  }

  /** A transaction here holds the database's one write lock. */
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async countAhead(params: { projectId: string; id: string }): Promise<number> {
    const row = this.db
      .query(
        `
        SELECT count(*) AS ahead
        FROM workflow_runs AS run
        JOIN workflow_runs AS other
          ON other.project_id = run.project_id
          AND other.workflow_id = run.workflow_id
          AND other.concurrency_key = run.concurrency_key
          AND other.id <> run.id
          AND (
            other.status IN ('running', 'waiting')
            OR (other.status = 'queued'
              AND (other.sibling_limit IS NULL OR other.admitted_at IS NOT NULL)
              AND (other.queued_at, coalesce(other.item_index, 0), other.id)
                < (run.queued_at, coalesce(run.item_index, 0), run.id))
          )
        WHERE run.project_id = ? AND run.id = ? AND run.status = 'queued'
      `
      )
      .get(params.projectId, params.id) as { ahead: number } | null

    return row?.ahead ?? 0
  }

  /** The runs of a queued run's key that come before it: in progress first, at most `limit`. */
  private readRunsAhead(run: WorkflowRunRecord, limit: number): readonly WorkflowRunRecord[] {
    if (run.concurrencyKey === undefined) return []

    const rows = this.db
      .query(
        `
        SELECT * FROM workflow_runs
        WHERE project_id = ? AND workflow_id = ? AND concurrency_key = ? AND id <> ?
          AND (
            status IN ('running', 'waiting')
            OR (status = 'queued'
              AND (sibling_limit IS NULL OR admitted_at IS NOT NULL)
              AND (queued_at, coalesce(item_index, 0), id) < (?, ?, ?))
          )
        ORDER BY status = 'queued', queued_at, coalesce(item_index, 0), id
        LIMIT ?
      `
      )
      .all(
        run.projectId,
        run.workflowId,
        run.concurrencyKey,
        run.id,
        (run.queuedAt ?? run.startedAt).toISOString(),
        run.itemIndex ?? 0,
        run.id,
        limit
      ) as WorkflowRunDatabaseRow[]

    return rows.map(rowToWorkflowRunRecord)
  }

  private queueChildren(input: QueueWorkflowChildRunsInput): Promise<readonly WorkflowRunRecord[]> {
    const parent = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(input.projectId, input.parentRunId) as WorkflowRunDatabaseRow | null
    assertQueuesChildren(parent ? rowToWorkflowRunRecord(parent) : null, input)

    return (async () => {
      this.assertChildExecutions(input)

      const queuedAt = (input.queuedAt ?? new Date()).toISOString()
      const insert = this.db.query(
        `
        INSERT INTO workflow_runs (
          project_id, id, execution_id, workflow_id, status, input, queued_at, started_at,
          attempt, concurrency_key, parent_run_id, parent_node_run_id, item_index, sibling_limit
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?, ?, ?, ?)
      `
      )

      try {
        this.db
          .transaction(() => {
            this.detachReplacedChildren(input)

            for (const run of input.runs) {
              insert.run(
                input.projectId,
                run.id,
                run.executionId,
                run.workflowId,
                serializeRecord(run.input),
                queuedAt,
                queuedAt,
                run.concurrencyKey ?? null,
                input.parentRunId,
                input.parentNodeRunId,
                run.itemIndex ?? null,
                input.siblingLimit ?? null
              )
            }
          })
          .immediate()
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error

        throw new WorkflowRunError(
          `[SixbSqlite] A child of workflow run '${input.parentRunId}' is already queued for project '${input.projectId}'.`
        )
      }

      if (input.siblingLimit !== undefined) {
        this.admitChildren(input.projectId, input.parentNodeRunId, input.siblingLimit, queuedAt)
      }

      return input.runs.map((run) => this.requireWorkflowRun(input.projectId, run.id))
    })()
  }

  /**
   * The ended children of the node a retry restarted that the batch replaces: they leave the node,
   * so its counts and its admission see only the children that replace them.
   */
  private detachReplacedChildren(input: QueueWorkflowChildRunsInput): void {
    const replaced = input.runs.flatMap((run) => (run.replaces === undefined ? [] : [run.replaces]))
    if (replaced.length === 0) return

    // A child a retry of its own took up again since the node read it stays the node's.
    const retried = this.db
      .query(
        `
        SELECT id FROM workflow_runs
        WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))
          AND parent_node_run_id = ? AND status IN ('queued', 'running', 'waiting')
        ORDER BY id
      `
      )
      .all(input.projectId, JSON.stringify(replaced), input.parentNodeRunId) as { id: string }[]
    if (retried.length > 0) {
      throw new WorkflowReplacedChildRetriedError({
        parentNodeRunId: input.parentNodeRunId,
        runIds: retried.map((run) => run.id),
      })
    }

    const detached = this.db
      .query(
        `
        UPDATE workflow_runs SET parent_node_run_id = NULL
        WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))
          AND parent_node_run_id = ? AND status IN ('succeeded', 'failed', 'cancelled')
        RETURNING id
      `
      )
      .all(input.projectId, JSON.stringify(replaced), input.parentNodeRunId)
    if (detached.length === replaced.length) return

    throw new WorkflowRunError(
      `[SixbSqlite] A run a child of '${input.parentRunId}' replaces is not an ended child of node run '${input.parentNodeRunId}'.`
    )
  }

  /**
   * The executions a batch of children runs under, checked in one read: each is the trusted
   * execution of its own run, caused by another execution.
   */
  private assertChildExecutions(input: QueueWorkflowChildRunsInput): void {
    const rows = input.runs.map((run) => ({
      execution_id: run.executionId,
      run_id: run.id,
      workflow_id: run.workflowId,
    }))
    const row = this.db
      .query(
        `
        SELECT count(*) AS valid
        FROM json_each(?) AS child
        JOIN executions AS execution
          ON execution.project_id = ?
          AND execution.id = json_extract(child.value, '$.execution_id')
          AND execution.executor_kind = 'workflow'
          AND execution.executor_id = json_extract(child.value, '$.run_id')
          AND execution.source_kind = 'execution'
          AND execution.authority_kind = 'trustedPrimitive'
          AND execution.authority_primitive_kind = 'workflow'
          AND execution.authority_primitive_id = json_extract(child.value, '$.workflow_id')
      `
      )
      .get(JSON.stringify(rows), input.projectId) as { valid: number }
    if (row.valid === input.runs.length) return

    throw new WorkflowRunError(
      `[SixbSqlite] An execution of a child of workflow run '${input.parentRunId}' does not authorize its run.`
    )
  }

  /** Admits a node's next queued children, in item order, as many as its limit leaves room for. */
  private admitChildren(
    projectId: string,
    nodeRunId: string,
    limit: number,
    admittedAt: string
  ): void {
    this.db
      .query(
        `
        UPDATE workflow_runs SET admitted_at = ?
        WHERE project_id = ? AND id IN (
          SELECT id FROM workflow_runs
          WHERE project_id = ? AND parent_node_run_id = ? AND status = 'queued'
            AND admitted_at IS NULL
          ORDER BY item_index
          LIMIT max(? - (
            SELECT count(*) FROM workflow_runs
            WHERE project_id = ? AND parent_node_run_id = ? AND admitted_at IS NOT NULL
              AND status IN ('queued', 'running', 'waiting')
          ), 0)
        )
      `
      )
      .run(admittedAt, projectId, projectId, nodeRunId, limit, projectId, nodeRunId)
  }

  private countChildren(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
  }): WorkflowChildRunCounts {
    const rows = this.db
      .query(
        `SELECT status, count(*) AS count FROM workflow_runs
         WHERE project_id = ? AND parent_node_run_id = ?
         GROUP BY status`
      )
      .all(params.projectId, params.parentNodeRunId) as {
      status: WorkflowRunRecord["status"]
      count: number
    }[]

    return countWorkflowChildren(rows)
  }

  private admittedChildren(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
    readonly admittedAt: Date
  }): readonly WorkflowRunRecord[] {
    const rows = this.db
      .query(
        `SELECT * FROM workflow_runs
         WHERE project_id = ? AND parent_node_run_id = ? AND status = 'queued' AND admitted_at = ?
         ORDER BY item_index`
      )
      .all(
        params.projectId,
        params.parentNodeRunId,
        params.admittedAt.toISOString()
      ) as WorkflowRunDatabaseRow[]

    return rows.map(rowToWorkflowRunRecord)
  }

  private cancelQueuedChildren(
    input: CancelQueuedWorkflowChildRunsInput
  ): readonly WorkflowRunRecord[] {
    return this.db
      .transaction(() => {
        const error =
          input.error === undefined
            ? null
            : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)

        // A queued run has no nodes: its row is all there is to end.
        const cancelled = this.db
          .query(
            `
          UPDATE workflow_runs
          SET status = 'cancelled', finished_at = ?, output = NULL, error = ?
          WHERE project_id = ? AND id IN (
            SELECT id FROM workflow_runs
            WHERE project_id = ? AND parent_run_id = ? AND status = 'queued'
            ORDER BY item_index
            LIMIT ?
          )
          RETURNING *
        `
          )
          .all(
            (input.cancelledAt ?? new Date()).toISOString(),
            error,
            input.projectId,
            input.projectId,
            input.parentRunId,
            input.limit
          ) as WorkflowRunDatabaseRow[]

        const nodes = new Map(cancelled.map((row) => [row.parent_node_run_id, row]))
        for (const row of nodes.values()) this.settleEndedChild(row)

        return cancelled
          .map(rowToWorkflowRunRecord)
          .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
      })
      .immediate()
  }

  private listOrphanedChildren(params: {
    readonly projectId: string
    readonly limit: number
  }): readonly WorkflowRunRecord[] {
    const rows = this.db
      .query(
        `
        SELECT child.* FROM workflow_runs AS child
        LEFT JOIN workflow_runs AS parent
          ON parent.project_id = child.project_id AND parent.id = child.parent_run_id
        WHERE child.project_id = ?
          AND child.parent_run_id IS NOT NULL
          AND child.status IN ('queued', 'running', 'waiting')
          AND (parent.id IS NULL OR parent.status NOT IN ('queued', 'running', 'waiting'))
        LIMIT ?
      `
      )
      .all(params.projectId, params.limit) as WorkflowRunDatabaseRow[]

    return rows.map(rowToWorkflowRunRecord)
  }

  async recordDefinition(input: RecordWorkflowRunDefinitionInput): Promise<WorkflowRunRecord> {
    const updated = this.db
      .query(
        `
        UPDATE workflow_runs SET definition_hash = ?
        WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?
        RETURNING *
      `
      )
      .get(
        input.definitionHash,
        input.projectId,
        input.id,
        input.executionToken
      ) as WorkflowRunDatabaseRow | null
    if (!updated) throw WORKFLOW_RUNS.staleExecution(input.id)

    return rowToWorkflowRunRecord(updated)
  }

  async finish(input: FinishWorkflowRunInput): Promise<WorkflowRunRecord> {
    return this.finishNow(input)
  }

  /** Ends the run with its running nodes, only while `listLost` would still list it. */
  async cancelLost(input: CancelLostWorkflowRunInput): Promise<WorkflowRunRecord | null> {
    const { projectId, id, error } = input

    return this.db
      .transaction((): WorkflowRunRecord | null => {
        const run = rowToWorkflowRunRecord(this.requireWorkflowRunRow(projectId, id))
        const candidate = lostWorkflowRunCandidate(run, this.readLostKey(run, input))
        if (!candidate || !isLostRun(candidate, input.lost)) return null

        const finishedAt = new Date()
        this.db
          .query(
            `UPDATE workflow_node_runs
             SET status = 'cancelled', finished_at = ?, output = NULL, error = ?
             WHERE project_id = ? AND workflow_run_id = ? AND status = 'running'`
          )
          .run(
            finishedAt.toISOString(),
            serializeSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES),
            projectId,
            id
          )
        return this.finishNow({ projectId, id, status: "cancelled", error, finishedAt })
      })
      .immediate()
  }

  /**
   * What `lostWorkflowRunCandidate` needs of a queued run's key: the runs ahead of it, one past its
   * limit, and the latest end of a run of its key.
   */
  private readLostKey(
    run: WorkflowRunRecord,
    input: Pick<CancelLostWorkflowRunInput, "concurrencyLimits">
  ): Parameters<typeof lostWorkflowRunCandidate>[1] {
    const { concurrencyKey } = run
    if (run.status !== "queued" || concurrencyKey === undefined || !isInLine(run)) return undefined

    const limit = input.concurrencyLimits?.get(run.workflowId) ?? 1
    const ended = this.db
      .query(
        `SELECT max(finished_at) AS last_end FROM workflow_runs
         WHERE project_id = ? AND workflow_id = ? AND concurrency_key = ?
           AND finished_at IS NOT NULL`
      )
      .get(run.projectId, run.workflowId, concurrencyKey) as { last_end: string | null } | null

    return {
      limit,
      ahead: this.readRunsAhead(run, limit + 1),
      ...(ended?.last_end ? { lastEnd: new Date(ended.last_end) } : {}),
    }
  }

  /** `finish`, inside the caller's transaction when there is one. */
  private finishNow(input: FinishWorkflowRunInput): WorkflowRunRecord {
    return this.db
      .transaction(() => {
        const existing = this.db
          .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as WorkflowRunDatabaseRow | null

        if (!existing) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.id}' not found for project '${input.projectId}'.`
          )
        }

        if (!canFinishWorkflowRun(existing.status, input.status)) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.id}' for project '${input.projectId}' cannot be finished from status '${existing.status}'.`
          )
        }
        if (!mayFinishRun(rowToWorkflowRunRecord(existing), input)) {
          throw WORKFLOW_RUNS.staleExecution(input.id)
        }

        this.db
          .query(
            `
          UPDATE workflow_runs
          SET
            status = ?,
            finished_at = ?,
            output = ?,
            error = ?,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            wait_reason = NULL,
            wait_node_run_id = NULL,
            wake_at = NULL
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            (input.finishedAt ?? new Date()).toISOString(),
            input.status === "succeeded" ? serializeRecord(input.output) : null,
            input.status === "succeeded" || input.error === undefined
              ? null
              : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES),
            input.projectId,
            input.id
          )

        const updated = this.db
          .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as WorkflowRunDatabaseRow

        this.settleEndedChild(updated)
        return rowToWorkflowRunRecord(updated)
      })
      .immediate()
  }

  async park(input: ParkWorkflowRunInput): Promise<ParkedWorkflowRun> {
    return this.db
      .transaction(() => {
        const existing = this.requireWorkflowRunRow(input.projectId, input.id)
        if (existing.status !== "running") {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.id}' for project '${input.projectId}' must be running to park.`
          )
        }
        assertSqliteWorkflowRunOwnership(existing, input.executionToken)

        const node = this.db
          .query(
            `
          UPDATE workflow_node_runs
          SET status = 'waiting', finished_at = NULL, output = NULL
          WHERE project_id = ? AND id = ? AND workflow_run_id = ? AND status = 'running'
          RETURNING *
        `
          )
          .get(input.projectId, input.nodeRunId, input.id) as WorkflowNodeRunDatabaseRow | null
        if (!node) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.id}' can only park on one of its running node runs, not '${input.nodeRunId}'.`
          )
        }

        const wakeAt = parkWakeAt(keptWake(existing), input)
        this.db
          .query(
            `
          UPDATE workflow_runs
          SET
            status = 'waiting',
            finished_at = NULL,
            error = NULL,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            available_at = NULL,
            wait_reason = ?,
            wait_node_run_id = ?,
            wake_at = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.reason,
            input.nodeRunId,
            wakeAt?.toISOString() ?? null,
            input.projectId,
            input.id
          )

        return {
          run: this.requireWorkflowRun(input.projectId, input.id),
          node: rowToWorkflowNodeRunRecord(node),
        }
      })
      .immediate()
  }

  async wake(input: WakeWorkflowRunInput): Promise<WokenWorkflowRun | null> {
    return this.db.transaction(() => this.wakeRun(input)).immediate()
  }

  /** `wake`, inside the transaction of its caller. */
  private wakeRun(input: WakeWorkflowRunInput): WokenWorkflowRun | null {
    const existing = this.requireWorkflowRunRow(input.projectId, input.id)

    const plan = planWake({ status: existing.status, ...keptWake(existing) }, input)
    if (!plan) return null

    // A running run keeps the wake with no reason: it is not waiting yet.
    const reason =
      existing.status === "waiting" ? (existing.wait_reason ?? LEGACY_WAIT_REASON) : null
    this.db
      .query(
        `
        UPDATE workflow_runs
        SET wait_reason = ?, wait_node_run_id = ?, wake_at = ?
        WHERE project_id = ? AND id = ?
      `
      )
      .run(reason, input.nodeRunId, plan.wakeAt.toISOString(), input.projectId, input.id)

    return { run: this.requireWorkflowRun(input.projectId, input.id), earlier: plan.earlier }
  }

  /**
   * A child that ended, in the transaction that ended it: while its parent is active, its end
   * admits the node's next queued children it makes room for, and the last child's end wakes the
   * parent. SQLite runs one write transaction at a time, so the counts are exact.
   */
  private settleEndedChild(child: WorkflowRunDatabaseRow): void {
    const { parent_run_id: parentRunId, parent_node_run_id: parentNodeRunId } = child
    if (parentRunId === null || parentNodeRunId === null) return

    const parent = this.db
      .query("SELECT status FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(child.project_id, parentRunId) as Pick<WorkflowRunDatabaseRow, "status"> | null
    if (parent?.status !== "running" && parent?.status !== "waiting") return

    if (child.sibling_limit !== null) {
      this.admitChildren(
        child.project_id,
        parentNodeRunId,
        child.sibling_limit,
        child.finished_at ?? new Date().toISOString()
      )
    }

    const active = this.db
      .query(
        `SELECT 1 FROM workflow_runs
         WHERE project_id = ? AND parent_node_run_id = ? AND status IN ('queued', 'running', 'waiting')
         LIMIT 1`
      )
      .get(child.project_id, parentNodeRunId)
    if (active) return

    this.wakeRun({ projectId: child.project_id, id: parentRunId, nodeRunId: parentNodeRunId })
  }

  async cancel(input: CancelWorkflowRunInput): Promise<CancelledWorkflowRun> {
    return this.db
      .transaction((): CancelledWorkflowRun => {
        const existing = this.requireWorkflowRunRow(input.projectId, input.id)
        if (!["queued", "running", "waiting"].includes(existing.status)) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.id}' for project '${input.projectId}' cannot be cancelled from status '${existing.status}'.`
          )
        }

        const active = this.db
          .query(
            `SELECT id FROM workflow_node_runs
           WHERE project_id = ? AND workflow_run_id = ? AND status IN ('running', 'waiting')`
          )
          .all(input.projectId, input.id) as { id: string }[]
        assertCancelSawNodes(
          input,
          active.map((node) => node.id)
        )

        const cancelledAt = (input.cancelledAt ?? new Date()).toISOString()
        const error =
          input.error === undefined
            ? null
            : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)

        this.db
          .query(
            `
          UPDATE workflow_runs
          SET
            status = 'cancelled',
            finished_at = ?,
            output = NULL,
            error = ?,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            wait_reason = NULL,
            wait_node_run_id = NULL,
            wake_at = NULL
          WHERE project_id = ? AND id = ?
        `
          )
          .run(cancelledAt, error, input.projectId, input.id)

        const nodes = this.db
          .query(
            `
          UPDATE workflow_node_runs
          SET
            status = 'cancelled',
            finished_at = ?,
            output = NULL,
            error = ?,
            earlier_errors = CASE WHEN error IS NULL THEN earlier_errors ELSE (
              -- The error it had joins its earlier ones, as at every other end of a node.
              SELECT json_group_array(json(value)) FROM (
                SELECT value FROM (
                  SELECT value, key
                  FROM json_each(json_insert(COALESCE(earlier_errors, '[]'), '$[#]', json(error)))
                  ORDER BY key DESC
                  LIMIT ?
                )
                ORDER BY key
              )
            ) END
          WHERE project_id = ? AND workflow_run_id = ? AND status IN ('running', 'waiting')
          RETURNING *
        `
          )
          .all(
            cancelledAt,
            error,
            WORKFLOW_NODE_EARLIER_ERRORS_LIMIT,
            input.projectId,
            input.id
          ) as WorkflowNodeRunDatabaseRow[]

        this.settleEndedChild(this.requireWorkflowRunRow(input.projectId, input.id))

        return {
          run: this.requireWorkflowRun(input.projectId, input.id),
          nodes: nodes.map(rowToWorkflowNodeRunRecord).sort((a, b) => a.nodeIndex - b.nodeIndex),
        }
      })
      .immediate()
  }

  async retry(input: RetryWorkflowRunInput): Promise<WorkflowRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")

    return this.db
      .transaction(() => {
        const existing = this.requireWorkflowRun(input.projectId, input.id)
        const { parentRunId, parentNodeRunId } = existing

        const parent =
          parentRunId === undefined
            ? undefined
            : (this.db
                .query("SELECT status FROM workflow_runs WHERE project_id = ? AND id = ?")
                .get(input.projectId, parentRunId) as Pick<WorkflowRunRecord, "status"> | null)
        const parentNode =
          parentNodeRunId === undefined
            ? undefined
            : (this.db
                .query("SELECT status FROM workflow_node_runs WHERE project_id = ? AND id = ?")
                .get(input.projectId, parentNodeRunId) as Pick<
                WorkflowNodeRunRecord,
                "status"
              > | null)
        const active = this.db
          .query(
            `SELECT count(*) AS count FROM workflow_runs
           WHERE project_id = ? AND parent_run_id = ? AND status IN ('queued', 'running', 'waiting')`
          )
          .get(input.projectId, input.id) as { count: number }
        const siblings = this.db
          .query(
            `SELECT count(*) AS count FROM workflow_runs
           WHERE project_id = ? AND parent_node_run_id = ? AND status IN ('queued', 'running', 'waiting')`
          )
          .get(input.projectId, parentNodeRunId ?? null) as { count: number }

        assertMayRetryRun({
          run: existing,
          parent,
          parentNode,
          siblingsActive: siblings.count,
          activeChildren: active.count,
        })

        const retriedAt = (input.retriedAt ?? new Date()).toISOString()
        this.db
          .query(
            `
          UPDATE workflow_runs
          SET
            status = 'queued',
            queued_at = ?,
            finished_at = NULL,
            output = NULL,
            error = NULL,
            attempt = 0,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            wait_reason = NULL,
            wait_node_run_id = NULL,
            wake_at = NULL,
            current_node_index = ?,
            admitted_at = NULL,
            available_at = NULL
          WHERE project_id = ? AND id = ?
        `
          )
          .run(retriedAt, input.nodeIndex, input.projectId, input.id)

        // The mark a worker restarts the node by: nothing else makes a failed node run again.
        this.db
          .query(
            `UPDATE workflow_node_runs SET restart_requested_at = ?
           WHERE project_id = ? AND workflow_run_id = ? AND node_index = ?
             AND status IN ('failed', 'cancelled')`
          )
          .run(retriedAt, input.projectId, input.id, input.nodeIndex)

        // A `.forEach()` child takes its turn among its node's children again.
        if (parentNodeRunId !== undefined && existing.siblingLimit !== undefined) {
          this.admitChildren(input.projectId, parentNodeRunId, existing.siblingLimit, retriedAt)
        }

        return this.requireWorkflowRun(input.projectId, input.id)
      })
      .immediate()
  }

  /** Reads `idx_workflow_runs_project_wake`, which holds only waiting runs with a wake time. */
  async listDue(input: ListDueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]> {
    const rows = this.db
      .query(
        `
        SELECT * FROM workflow_runs
        WHERE project_id = ? AND status = 'waiting' AND wake_at IS NOT NULL AND wake_at <= ?
        ORDER BY wake_at
        LIMIT ?
      `
      )
      .all(input.projectId, input.dueBy.toISOString(), input.limit) as WorkflowRunDatabaseRow[]

    return rows.map(rowToWorkflowRunRecord)
  }

  async resume(input: ResumeWorkflowRunInput): Promise<ResumedWorkflowRun> {
    return this.db
      .transaction((): ResumedWorkflowRun => {
        const existing = this.requireWorkflowRun(input.projectId, input.id)

        const plan = planWorkflowRunResume(existing, input)
        if (plan.outcome !== "resume") return plan

        this.db
          .query(
            `
          UPDATE workflow_runs
          SET
            status = 'running',
            finished_at = NULL,
            error = NULL,
            attempt = 1,
            execution_token = ?,
            execution_lease_expires_at = ?,
            available_at = NULL,
            wait_reason = NULL,
            wait_node_run_id = NULL,
            wake_at = NULL,
            definition_hash = COALESCE(?, definition_hash)
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.execution?.token ?? null,
            input.execution?.leaseExpiresAt.toISOString() ?? null,
            input.definitionHash ?? null,
            input.projectId,
            input.id
          )

        return { outcome: "resumed", run: this.requireWorkflowRun(input.projectId, input.id) }
      })
      .immediate()
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as WorkflowRunDatabaseRow | null

    return row ? rowToWorkflowRunRecord(row) : null
  }

  async getByExecutionIds(params: {
    readonly projectId: string
    readonly executionIds: readonly string[]
  }): Promise<readonly WorkflowRunRecord[]> {
    const executionIds = [...new Set(params.executionIds)]
    if (executionIds.length === 0) {
      return []
    }

    const rows = this.db
      .query(
        `
        SELECT *
        FROM workflow_runs
        WHERE project_id = ?
          AND execution_id IN (SELECT value FROM json_each(?))
      `
      )
      .all(params.projectId, JSON.stringify(executionIds)) as WorkflowRunDatabaseRow[]

    const byExecution = new Map(rows.map((row) => [row.execution_id, row]))
    return executionIds.flatMap((executionId) => {
      const row = byExecution.get(executionId)
      return row ? [rowToWorkflowRunRecord(row)] : []
    })
  }

  async list(input: ListWorkflowRunsInput): Promise<ListWorkflowRunsResult> {
    if (hasEmptyStatuses(input) || input.workflowIds?.length === 0) {
      return {
        runs: [],
        hasMore: false,
        total: 0,
      }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.workflowId) {
      whereClauses.push("workflow_id = ?")
      args.push(input.workflowId)
    }

    if (input.parentRunId === null) {
      whereClauses.push("parent_run_id IS NULL")
    } else if (input.parentRunId !== undefined) {
      whereClauses.push("parent_run_id = ?")
      args.push(input.parentRunId)
    }

    if (input.parentNodeRunId !== undefined) {
      whereClauses.push("parent_node_run_id = ?")
      args.push(input.parentNodeRunId)
    }

    if (input.workflowIds) {
      whereClauses.push(`workflow_id IN (${input.workflowIds.map(() => "?").join(", ")})`)
      args.push(...input.workflowIds)
    }

    if (input.excludeWorkflowIds && input.excludeWorkflowIds.length > 0) {
      const placeholders = input.excludeWorkflowIds.map(() => "?").join(", ")
      whereClauses.push(`workflow_id NOT IN (${placeholders})`)
      args.push(...input.excludeWorkflowIds)
    }

    appendRunListFilters(whereClauses, args, input)

    const { rows, total, hasMore } = queryRunList<WorkflowRunDatabaseRow>({
      db: this.db,
      tableName: "workflow_runs",
      ...(input.parentNodeRunId === undefined ? {} : { orderColumn: "item_index" as const }),
      whereClauses,
      args,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return {
      runs: rows.map(rowToWorkflowRunRecord),
      hasMore,
      total,
    }
  }

  async listLatestByWorkflowIds(
    input: ListLatestWorkflowRunsInput
  ): Promise<ListLatestWorkflowRunsResult> {
    const rows = queryLatestRunsByOwnerId<WorkflowRunDatabaseRow>({
      db: this.db,
      tableName: "workflow_runs",
      ownerColumn: "workflow_id",
      ownerIds: input.workflowIds,
      projectId: input.projectId,
      ownerIdFor: (row) => row.workflow_id,
    })

    return {
      runs: rows.map(rowToWorkflowRunRecord),
    }
  }

  close(): void {
    closeSqliteStoreConnection(this.connection)
  }

  private requireWorkflowRunRow(projectId: string, id: string): WorkflowRunDatabaseRow {
    const row = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(projectId, id) as WorkflowRunDatabaseRow | null
    if (!row) throw WORKFLOW_RUNS.notFound(projectId, id)

    return row
  }

  private requireWorkflowRun(projectId: string, id: string): WorkflowRunRecord {
    const record = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(projectId, id) as WorkflowRunDatabaseRow | null

    if (!record) {
      throw new WorkflowRunError(
        `[SixbSqlite] Failed to load workflow run '${id}' for project '${projectId}'.`
      )
    }

    return rowToWorkflowRunRecord(record)
  }
}

export class SqliteWorkflowRunJoinStorage implements WorkflowRunJoinStorage {
  constructor(private readonly db: Database) {}

  async record(input: RecordWorkflowRunJoinInput): Promise<WorkflowRunJoinRecord> {
    try {
      this.db
        .query(
          `
          INSERT INTO workflow_run_joins (
            project_id, run_id, workflow_id, joined_run_id, input, requested_by, source,
            correlation_id, joined_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          input.projectId,
          input.runId,
          input.workflowId,
          input.joinedRunId,
          serializeRecord(input.input),
          input.requestedBy === undefined ? null : JSON.stringify(input.requestedBy),
          JSON.stringify(input.source),
          input.correlationId,
          (input.joinedAt ?? new Date()).toISOString()
        )
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error

      throw new WorkflowRunError(
        `[SixbSqlite] Workflow run '${input.runId}' already joined another run in project '${input.projectId}'.`
      )
    }

    const recorded = await this.get(input)
    if (!recorded)
      throw new WorkflowRunError(`[SixbSqlite] Join '${input.runId}' was not recorded.`)
    return recorded
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<WorkflowRunJoinRecord | null> {
    const row = this.db
      .query("SELECT * FROM workflow_run_joins WHERE project_id = ? AND run_id = ?")
      .get(params.projectId, params.runId) as WorkflowRunJoinDatabaseRow | null

    return row
      ? {
          projectId: row.project_id,
          runId: row.run_id,
          workflowId: row.workflow_id,
          joinedRunId: row.joined_run_id,
          input: parseRecord(row.input),
          ...(row.requested_by === null ? {} : { requestedBy: JSON.parse(row.requested_by) }),
          source: JSON.parse(row.source),
          correlationId: row.correlation_id,
          joinedAt: new Date(row.joined_at),
        }
      : null
  }
}

interface WorkflowRunJoinDatabaseRow {
  project_id: string
  run_id: string
  workflow_id: string
  joined_run_id: string
  input: string
  requested_by: string | null
  source: string
  correlation_id: string
  joined_at: string
}

export class SqliteWorkflowDefinitionStorage implements WorkflowDefinitionStorage {
  constructor(private readonly db: Database) {}

  async register(input: RegisterWorkflowDefinitionsInput): Promise<void> {
    const registeredAt = (input.registeredAt ?? new Date()).toISOString()
    const insert = this.db.query(
      `
      INSERT INTO workflow_definitions (
        project_id, hash, workflow_id, shape, registered_at, last_registered_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, hash) DO UPDATE
        SET last_registered_at = excluded.last_registered_at
        WHERE workflow_definitions.last_registered_at < excluded.last_registered_at
    `
    )

    this.db
      .transaction(() => {
        for (const definition of input.definitions) {
          insert.run(
            input.projectId,
            definition.hash,
            definition.workflowId,
            JSON.stringify(definition.shape),
            registeredAt,
            registeredAt
          )
        }
      })
      .immediate()
  }

  async get(params: {
    readonly projectId: string
    readonly hash: string
  }): Promise<WorkflowDefinitionRecord | null> {
    const row = this.db
      .query("SELECT * FROM workflow_definitions WHERE project_id = ? AND hash = ?")
      .get(params.projectId, params.hash) as WorkflowDefinitionDatabaseRow | null

    return row
      ? {
          projectId: row.project_id,
          hash: row.hash,
          workflowId: row.workflow_id,
          shape: JSON.parse(row.shape),
          registeredAt: new Date(row.registered_at),
          lastRegisteredAt: new Date(row.last_registered_at),
        }
      : null
  }
}

interface WorkflowDefinitionDatabaseRow {
  project_id: string
  hash: string
  workflow_id: string
  shape: string
  registered_at: string
  last_registered_at: string
}

export class SqliteWorkflowAgentNodeRunStorage implements WorkflowAgentNodeRunStorage {
  constructor(
    private readonly db: Database,
    private readonly executions: ExecutionStorage
  ) {}

  async create(input: CreateWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    const parent = this.db
      .query(
        `
        SELECT workflow_runs.execution_id
        FROM workflow_node_runs
        JOIN workflow_runs
          ON workflow_runs.project_id = workflow_node_runs.project_id
          AND workflow_runs.id = workflow_node_runs.workflow_run_id
        WHERE workflow_node_runs.project_id = ?
          AND workflow_node_runs.id = ?
          AND workflow_node_runs.node_type = 'agent'
      `
      )
      .get(input.projectId, input.nodeRunId) as { execution_id: string } | null
    if (!parent) {
      throw new WorkflowRunError(
        `[SixbSqlite] Agent workflow node run '${input.nodeRunId}' was not found.`
      )
    }
    await assertWorkflowAgentNodeRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      nodeRunId: input.nodeRunId,
      actorId: input.actorId,
      workflowExecutionId: parent.execution_id,
    })

    try {
      this.db
        .query(`
          INSERT INTO workflow_agent_node_runs (
            project_id, node_run_id, execution_id, actor_id, status, prompt, attempt, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.projectId,
          input.nodeRunId,
          input.executionId,
          input.actorId,
          "queued",
          input.prompt,
          0,
          (input.createdAt ?? new Date()).toISOString()
        )
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new WorkflowRunError(
          `[SixbSqlite] Agent execution already exists for workflow node run '${input.nodeRunId}'.`
        )
      }
      throw error
    }
    return this.require(input.projectId, input.nodeRunId)
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<WorkflowAgentNodeRunRecord> | null> {
    // Immediate: the claim holds the one write lock from its first read, so no claim interleaves.
    return this.db
      .transaction((): TakenRun<WorkflowAgentNodeRunRecord> | null => {
        const now = new Date()
        const ready = this.db
          .query(
            `
            SELECT * FROM workflow_agent_node_runs
            WHERE project_id = ?1
              AND status IN ('queued', 'running')
              AND (available_at IS NULL OR available_at <= ?2)
              AND (status = 'queued' OR execution_lease_expires_at <= ?2)
              ${input.firstTryOnly ? "AND attempt = 0" : ""}
            ORDER BY created_at, node_run_id
            LIMIT 1
            `
          )
          .get(input.projectId, now.toISOString()) as WorkflowAgentNodeRunDatabaseRow | null
        if (!ready) return null

        const execution = newRunExecution(now)
        this.db
          .query(`
          UPDATE workflow_agent_node_runs SET
            status = 'running', attempt = attempt + 1, execution_token = ?,
            execution_lease_expires_at = ?, available_at = NULL,
            started_at = COALESCE(started_at, ?)
          WHERE project_id = ? AND node_run_id = ?
        `)
          .run(
            execution.token,
            execution.leaseExpiresAt.toISOString(),
            now.toISOString(),
            ready.project_id,
            ready.node_run_id
          )
        return {
          outcome: ready.status === "queued" ? "started" : "resumed",
          run: this.require(ready.project_id, ready.node_run_id),
        }
      })
      .immediate()
  }

  async countReady(input: CountReadyInput): Promise<readonly ReadyCount[]> {
    const since = readySinceSql(["created_at", "available_at", "execution_lease_expires_at"])
    const now = new Date()
    const rows = this.db
      .query(
        `SELECT 'small' AS size, COUNT(*) AS count,
           COUNT(*) FILTER (WHERE ${since} <= ?3) AS waited,
           COUNT(*) FILTER (WHERE attempt > 0) AS retries,
           MIN(${since}) AS oldest
         FROM workflow_agent_node_runs
         WHERE project_id = ?1
           AND status IN ('queued', 'running')
           AND (available_at IS NULL OR available_at <= ?2)
           AND (status = 'queued' OR execution_lease_expires_at <= ?2)
         HAVING COUNT(*) > 0`
      )
      .all(
        input.projectId,
        now.toISOString(),
        new Date(now.getTime() - input.waitedMs).toISOString()
      ) as SqliteReadyCountRow[]
    return toReadyCounts(rows)
  }

  async renew(input: RenewWorkflowAgentNodeRunInput): Promise<boolean> {
    const now = Date.now()
    const { changes } = this.db
      .query(`
        UPDATE workflow_agent_node_runs SET execution_lease_expires_at = ?
        WHERE project_id = ? AND node_run_id = ? AND status = 'running' AND execution_token = ?
          AND execution_lease_expires_at > ?
      `)
      .run(
        new Date(now + RUN_LEASE_MS).toISOString(),
        input.projectId,
        input.nodeRunId,
        input.executionToken,
        new Date(now).toISOString()
      )
    return changes > 0
  }

  async handBack(input: HandBackWorkflowAgentNodeRunInput): Promise<boolean> {
    const now = Date.now()
    const { changes } = this.db
      .query(`
        UPDATE workflow_agent_node_runs
        SET execution_lease_expires_at = ?, available_at = ?, attempt = attempt - ?
        WHERE project_id = ? AND node_run_id = ? AND status = 'running' AND execution_token = ?
      `)
      .run(
        new Date(now).toISOString(),
        new Date(now + (input.retryAfterMs ?? 0)).toISOString(),
        input.spentAttempt ? 0 : 1,
        input.projectId,
        input.nodeRunId,
        input.executionToken
      )
    return changes > 0
  }

  async finish(input: FinishWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    return this.db
      .transaction(() => {
        const row = this.requireStatus(input.projectId, input.nodeRunId, "running")
        assertSqliteWorkflowAgentNodeOwnership(row, input.executionToken)
        this.db
          .query(`
        UPDATE workflow_agent_node_runs SET
          status = ?, model_id = COALESCE(?, model_id), finish_reason = ?, trace = ?,
          diagnostics = ?, error = ?, execution_token = NULL,
          execution_lease_expires_at = NULL, available_at = NULL, completed_at = ?
        WHERE project_id = ? AND node_run_id = ?
      `)
          .run(
            input.status,
            input.modelId ?? null,
            input.finishReason ?? null,
            input.trace ? JSON.stringify(input.trace) : null,
            input.diagnostics ? JSON.stringify(input.diagnostics) : null,
            input.status === "succeeded" || input.error === undefined
              ? null
              : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES),
            (input.completedAt ?? new Date()).toISOString(),
            input.projectId,
            input.nodeRunId
          )
        return this.require(input.projectId, input.nodeRunId)
      })
      .immediate()
  }

  async cancel(input: CancelWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    return this.db
      .transaction(() => {
        const existing = this.require(input.projectId, input.nodeRunId)
        // One that ended meanwhile, by its own finish or another cancel, stays as it ended.
        if (existing.status !== "queued" && existing.status !== "running") return existing
        this.db
          .query(
            `UPDATE workflow_agent_node_runs SET status = ?, error = ?, execution_token = NULL,
            execution_lease_expires_at = NULL, available_at = NULL, completed_at = ?
           WHERE project_id = ? AND node_run_id = ?`
          )
          .run(
            "cancelled",
            input.error === undefined
              ? null
              : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES),
            (input.completedAt ?? new Date()).toISOString(),
            input.projectId,
            input.nodeRunId
          )
        return this.require(input.projectId, input.nodeRunId)
      })
      .immediate()
  }

  async getByNodeRunId(params: {
    projectId: string
    nodeRunId: string
  }): Promise<WorkflowAgentNodeRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM workflow_agent_node_runs WHERE project_id = ? AND node_run_id = ?")
      .get(params.projectId, params.nodeRunId) as WorkflowAgentNodeRunDatabaseRow | null
    return row ? rowToWorkflowAgentNodeRunRecord(row) : null
  }

  async list(input: ListWorkflowAgentNodeRunsInput): Promise<ListWorkflowAgentNodeRunsResult> {
    if (hasEmptyStatuses(input)) return { runs: [], total: 0, hasMore: false }
    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]
    if (input.actorId) {
      whereClauses.push("actor_id = ?")
      args.push(input.actorId)
    }
    appendRunListFilters(whereClauses, args, input)
    const result = queryRunList<WorkflowAgentNodeRunDatabaseRow>({
      db: this.db,
      tableName: "workflow_agent_node_runs",
      whereClauses,
      args,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })
    return { ...result, runs: result.rows.map(rowToWorkflowAgentNodeRunRecord) }
  }

  private require(projectId: string, nodeRunId: string): WorkflowAgentNodeRunRecord {
    const row = this.db
      .query("SELECT * FROM workflow_agent_node_runs WHERE project_id = ? AND node_run_id = ?")
      .get(projectId, nodeRunId) as WorkflowAgentNodeRunDatabaseRow | null
    if (!row) {
      throw new WorkflowRunError(
        `[SixbSqlite] Agent workflow node run '${nodeRunId}' not found for project '${projectId}'.`
      )
    }
    return rowToWorkflowAgentNodeRunRecord(row)
  }

  private requireStatus(
    projectId: string,
    nodeRunId: string,
    status: WorkflowAgentNodeRunRecord["status"]
  ): WorkflowAgentNodeRunDatabaseRow {
    const row = this.db
      .query("SELECT * FROM workflow_agent_node_runs WHERE project_id = ? AND node_run_id = ?")
      .get(projectId, nodeRunId) as WorkflowAgentNodeRunDatabaseRow | null
    if (!row) {
      throw new WorkflowRunError(
        `[SixbSqlite] Agent workflow node run '${nodeRunId}' not found for project '${projectId}'.`
      )
    }
    if (row.status !== status) {
      throw new WorkflowRunError(
        `[SixbSqlite] Agent workflow node run '${nodeRunId}' must be ${status} (status '${row.status}').`
      )
    }
    return row
  }
}

export class SqliteWorkflowNodeRunStorage implements WorkflowNodeRunStorage {
  constructor(private readonly db: Database) {}

  async start(input: StartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")

    return this.db
      .transaction(() => {
        const workflowRun = this.db
          .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.workflowRunId) as WorkflowRunDatabaseRow | null

        if (!workflowRun) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.workflowRunId}' not found for project '${input.projectId}'.`
          )
        }

        if (workflowRun.status !== "running") {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow run '${input.workflowRunId}' for project '${input.projectId}' must be running.`
          )
        }
        assertSqliteWorkflowRunOwnership(workflowRun, input.executionToken)

        if (workflowRun.workflow_id !== input.workflowId) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow node run '${input.id}' workflow '${input.workflowId}' does not match workflow run '${input.workflowRunId}' workflow '${workflowRun.workflow_id}'.`
          )
        }

        const startedAt = input.startedAt ?? new Date()

        try {
          this.db
            .query(
              `
            INSERT INTO workflow_node_runs (
              project_id,
              id,
              workflow_run_id,
              workflow_id,
              node_index,
              node_type,
              node_id,
              node_key,
              status,
              input,
              started_at,
              finished_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
            )
            .run(
              input.projectId,
              input.id,
              input.workflowRunId,
              input.workflowId,
              input.nodeIndex,
              input.nodeType,
              input.nodeId,
              input.nodeKey,
              input.status ?? "running",
              serializeRecord(input.input),
              startedAt.toISOString(),
              input.status === "skipped" ? startedAt.toISOString() : null
            )
          this.db
            .query(
              "UPDATE workflow_runs SET current_node_index = ? WHERE project_id = ? AND id = ?"
            )
            .run(input.nodeIndex, input.projectId, input.workflowRunId)
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new WorkflowRunError(
              `[SixbSqlite] Workflow node run '${input.id}' already exists for project '${input.projectId}'.`
            )
          }

          throw error
        }

        const row = this.db
          .query("SELECT * FROM workflow_node_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as WorkflowNodeRunDatabaseRow | null

        if (!row) {
          throw new WorkflowRunError(
            `[SixbSqlite] Failed to load workflow node run '${input.id}' for project '${input.projectId}'.`
          )
        }

        return rowToWorkflowNodeRunRecord(row)
      })
      .immediate()
  }

  async finish(input: FinishWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return this.db
      .transaction(() => {
        const existing = this.requireNodeRow(input.projectId, input.id)
        this.assertNodeParentOwnership(existing, input.executionToken)

        if (existing.status !== "running" && existing.status !== "waiting") {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow node run '${input.id}' for project '${input.projectId}' is already terminal.`
          )
        }

        this.db
          .query(
            `
          UPDATE workflow_node_runs
          SET
            status = ?,
            finished_at = ?,
            output = ?,
            error = ?,
            earlier_errors = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            (input.finishedAt ?? new Date()).toISOString(),
            input.status === "succeeded" && input.output ? serializeRecord(input.output) : null,
            input.status === "succeeded" || input.error === undefined
              ? null
              : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES),
            serializeEarlierErrors(existing),
            input.projectId,
            input.id
          )

        const updated = this.db
          .query("SELECT * FROM workflow_node_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as WorkflowNodeRunDatabaseRow

        return rowToWorkflowNodeRunRecord(updated)
      })
      .immediate()
  }

  async retry(input: RetryWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return this.db
      .transaction(() => {
        const existing = this.requireNodeRow(input.projectId, input.id)
        this.assertNodeParentRunning(existing, input.executionToken)

        if (existing.status !== "running") {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow node run '${input.id}' for project '${input.projectId}' must be running to try again.`
          )
        }

        const updated = this.db
          .query(
            `
          UPDATE workflow_node_runs
          SET attempt = attempt + 1, error = ?, earlier_errors = ?
          WHERE project_id = ? AND id = ?
          RETURNING *
        `
          )
          .get(
            serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES),
            serializeEarlierErrors(existing),
            input.projectId,
            input.id
          ) as WorkflowNodeRunDatabaseRow

        return rowToWorkflowNodeRunRecord(updated)
      })
      .immediate()
  }

  async restart(input: RestartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return this.db
      .transaction(() => {
        const existing = this.requireNodeRow(input.projectId, input.id)
        this.assertNodeParentRunning(existing, input.executionToken)

        const updated = this.db
          .query(
            `
          UPDATE workflow_node_runs
          SET status = 'running', input = ?, started_at = ?, finished_at = NULL, output = NULL,
            attempt = attempt + 1, restart_attempt = attempt + 1, restart_requested_at = NULL
          WHERE project_id = ? AND id = ? AND status IN ('failed', 'cancelled')
            AND restart_requested_at IS NOT NULL
          RETURNING *
        `
          )
          .get(
            serializeRecord(input.input),
            (input.startedAt ?? new Date()).toISOString(),
            input.projectId,
            input.id
          ) as WorkflowNodeRunDatabaseRow | null
        if (!updated) {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow node run '${input.id}' for project '${input.projectId}' restarts only once a retry of its run asked for it (it is ${existing.status}).`
          )
        }

        return rowToWorkflowNodeRunRecord(updated)
      })
      .immediate()
  }

  async resume(input: ResumeWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return this.db
      .transaction(() => {
        const existing = this.requireNodeRow(input.projectId, input.id)
        this.assertNodeParentRunning(existing, input.executionToken)

        if (existing.status !== "waiting") {
          throw new WorkflowRunError(
            `[SixbSqlite] Workflow node run '${input.id}' for project '${input.projectId}' must be waiting to resume.`
          )
        }

        const updated = this.db
          .query(
            `
          UPDATE workflow_node_runs SET status = 'running'
          WHERE project_id = ? AND id = ?
          RETURNING *
        `
          )
          .get(input.projectId, input.id) as WorkflowNodeRunDatabaseRow

        return rowToWorkflowNodeRunRecord(updated)
      })
      .immediate()
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowNodeRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM workflow_node_runs WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as WorkflowNodeRunDatabaseRow | null

    return row ? rowToWorkflowNodeRunRecord(row) : null
  }

  async list(input: ListWorkflowNodeRunsInput): Promise<ListWorkflowNodeRunsResult> {
    if (hasEmptyStatuses(input)) {
      return {
        nodes: [],
        hasMore: false,
        total: 0,
      }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.workflowRunId) {
      whereClauses.push("workflow_run_id = ?")
      args.push(input.workflowRunId)
    }

    if (input.workflowId) {
      whereClauses.push("workflow_id = ?")
      args.push(input.workflowId)
    }

    if (input.nodeType) {
      whereClauses.push("node_type = ?")
      args.push(input.nodeType)
    }

    if (input.nodeId) {
      whereClauses.push("node_id = ?")
      args.push(input.nodeId)
    }

    if (input.nodeKey) {
      whereClauses.push("node_key = ?")
      args.push(input.nodeKey)
    }

    appendRunListFilters(whereClauses, args, input)

    const { rows, total, hasMore } = queryRunList<WorkflowNodeRunDatabaseRow>({
      db: this.db,
      tableName: "workflow_node_runs",
      whereClauses,
      args,
      order: input.order,
      ...(input.workflowRunId ? { orderColumn: "node_index" as const } : {}),
      limit: input.limit,
      offset: input.offset,
    })

    return {
      nodes: rows.map(rowToWorkflowNodeRunRecord),
      hasMore,
      total,
    }
  }

  /** What a write to a node reads of it: never its input or output. */
  private requireNodeRow(projectId: string, id: string): WorkflowNodeLockRow {
    const row = this.db
      .query(
        `SELECT project_id, id, workflow_run_id, status, error, earlier_errors
         FROM workflow_node_runs WHERE project_id = ? AND id = ?`
      )
      .get(projectId, id) as WorkflowNodeLockRow | null
    if (!row) {
      throw new WorkflowRunError(
        `[SixbSqlite] Workflow node run '${id}' not found for project '${projectId}'.`
      )
    }

    return row
  }

  /** A node moves between attempts only for the execution that holds its running run. */
  private assertNodeParentRunning(node: WorkflowNodeLockRow, token?: string): void {
    const run = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(node.project_id, node.workflow_run_id) as WorkflowRunDatabaseRow | null
    if (run?.status !== "running") {
      throw new WorkflowRunError(
        `[SixbSqlite] Workflow run '${node.workflow_run_id}' for project '${node.project_id}' must be running.`
      )
    }
    assertSqliteWorkflowRunOwnership(run, token)
  }

  private assertNodeParentOwnership(node: WorkflowNodeLockRow, token?: string): void {
    const run = this.db
      .query("SELECT * FROM workflow_runs WHERE project_id = ? AND id = ?")
      .get(node.project_id, node.workflow_run_id) as WorkflowRunDatabaseRow | null
    if (!run) throw new WorkflowRunError("[SixbSqlite] Parent workflow run was not found.")
    assertSqliteWorkflowRunOwnership(run, token)
  }
}

function serializeRecord(value: WorkflowIOSnapshot): string {
  return JSON.stringify(value)
}

function parseRecord(value: string): WorkflowIOSnapshot {
  return JSON.parse(value) as WorkflowIOSnapshot
}

function rowToWorkflowRunRecord(row: WorkflowRunDatabaseRow): WorkflowRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    workflowId: row.workflow_id,
    status: row.status,
    input: parseRecord(row.input),
    output: row.output ? parseRecord(row.output) : undefined,
    queuedAt: row.queued_at ? new Date(row.queued_at) : undefined,
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES),
    ...sqliteRunExecutionFields(row),
    ...rowToWorkflowRunWait(row),
    ...(row.definition_hash === null ? {} : { definitionHash: row.definition_hash }),
    ...(row.current_node_index === null ? {} : { currentNodeIndex: row.current_node_index }),
    ...(row.concurrency_key === null ? {} : { concurrencyKey: row.concurrency_key }),
    ...(row.parent_run_id === null ? {} : { parentRunId: row.parent_run_id }),
    ...(row.parent_node_run_id === null ? {} : { parentNodeRunId: row.parent_node_run_id }),
    ...(row.item_index === null ? {} : { itemIndex: row.item_index }),
    ...(row.sibling_limit === null ? {} : { siblingLimit: row.sibling_limit }),
    ...(row.admitted_at === null ? {} : { admittedAt: new Date(row.admitted_at) }),
    ...(row.available_at ? { availableAt: new Date(row.available_at) } : {}),
  }
}

/**
 * A waiting run's wait. A reason a newer version recorded is kept as written, and this version
 * leaves that run alone. A running run's kept wake has no reason, and is not a wait.
 */
function rowToWorkflowRunWait(row: WorkflowRunDatabaseRow): { readonly wait?: WorkflowRunWait } {
  if (row.status !== "waiting" || !row.wait_reason || !row.wait_node_run_id) return {}

  return {
    wait: {
      reason: row.wait_reason,
      nodeRunId: row.wait_node_run_id,
      ...(row.wake_at ? { wakeAt: new Date(row.wake_at) } : {}),
    },
  }
}

/** The wake the row keeps: the wait's, or one kept for a running run's next park. */
function keptWake(row: WorkflowRunDatabaseRow): { nodeRunId?: string; wakeAt?: Date } {
  return {
    ...(row.wait_node_run_id ? { nodeRunId: row.wait_node_run_id } : {}),
    ...(row.wake_at ? { wakeAt: new Date(row.wake_at) } : {}),
  }
}

function rowToWorkflowNodeRunRecord(row: WorkflowNodeRunDatabaseRow): WorkflowNodeRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workflowRunId: row.workflow_run_id,
    workflowId: row.workflow_id,
    nodeIndex: row.node_index,
    nodeType: row.node_type,
    nodeId: row.node_id,
    nodeKey: row.node_key,
    status: row.status,
    input: parseRecord(row.input),
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    output: row.output ? parseRecord(row.output) : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES),
    attempt: row.attempt,
    ...(row.earlier_errors === null
      ? {}
      : {
          earlierErrors: (JSON.parse(row.earlier_errors) as unknown[]).map((error) =>
            parseSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES)
          ),
        }),
    ...(row.restart_attempt == null ? {} : { restartAttempt: row.restart_attempt }),
    ...(row.restart_requested_at == null
      ? {}
      : { restartRequestedAt: new Date(row.restart_requested_at) }),
  }
}

/** The node's earlier errors once its latest error, if it has one, joins them. */
function serializeEarlierErrors(row: WorkflowNodeLockRow): string | null {
  const earlier = withEarlierError(
    row.earlier_errors === null
      ? undefined
      : (JSON.parse(row.earlier_errors) as unknown[]).map((error) =>
          parseSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES)
        ),
    row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES)
  )

  return earlier ? JSON.stringify(earlier) : null
}

type WorkflowNodeLockRow = Pick<
  WorkflowNodeRunDatabaseRow,
  "project_id" | "id" | "workflow_run_id" | "status" | "error" | "earlier_errors"
>

function assertNonNegativeInteger(value: number, fieldName: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new WorkflowRunError(
      `[SixbSqlite] Workflow run ${fieldName} must be a non-negative integer.`
    )
  }
}

function canFinishWorkflowRun(
  current: WorkflowRunRecord["status"],
  next: FinishWorkflowRunInput["status"]
): boolean {
  return (
    current === "running" ||
    (current === "waiting" && next !== "succeeded") ||
    (current === "queued" && next !== "succeeded")
  )
}

interface WorkflowRunDatabaseRow extends SqliteRunExecutionColumns {
  project_id: string
  id: string
  execution_id: string
  workflow_id: string
  status: WorkflowRunRecord["status"]
  input: string
  output: string | null
  queued_at: string | null
  started_at: string
  finished_at: string | null
  error: string | null
  wait_reason: string | null
  wait_node_run_id: string | null
  wake_at: string | null
  definition_hash: string | null
  current_node_index: number | null
  concurrency_key: string | null
  parent_run_id: string | null
  parent_node_run_id: string | null
  item_index: number | null
  sibling_limit: number | null
  admitted_at: string | null
  available_at: string | null
}

interface WorkflowNodeRunDatabaseRow {
  project_id: string
  id: string
  workflow_run_id: string
  workflow_id: string
  node_index: number
  node_type: WorkflowNodeRunRecord["nodeType"]
  node_id: string
  node_key: string
  status: WorkflowNodeRunRecord["status"]
  input: string
  started_at: string
  finished_at: string | null
  output: string | null
  error: string | null
  attempt: number
  earlier_errors: string | null
  restart_attempt?: number | null
  restart_requested_at?: string | null
}

interface WorkflowAgentNodeRunDatabaseRow {
  project_id: string
  node_run_id: string
  execution_id: string
  actor_id: string
  status: WorkflowAgentNodeRunRecord["status"]
  prompt: string
  model_id: string | null
  finish_reason: WorkflowAgentNodeRunRecord["finishReason"] | null
  trace: string | null
  diagnostics: string | null
  error: string | null
  attempt: number
  execution_token: string | null
  execution_lease_expires_at: string | null
  available_at: string | null
  created_at: string
  started_at: string | null
  completed_at: string | null
}

function assertSqliteWorkflowAgentNodeOwnership(
  row: WorkflowAgentNodeRunDatabaseRow,
  token: string
): void {
  if (row.execution_token !== token) {
    throw new WorkflowRunError(
      `[SixbSqlite] Execution token is no longer current on agent workflow node run '${row.node_run_id}'.`
    )
  }
}

function rowToWorkflowAgentNodeRunRecord(
  row: WorkflowAgentNodeRunDatabaseRow
): WorkflowAgentNodeRunRecord {
  return {
    projectId: row.project_id,
    nodeRunId: row.node_run_id,
    executionId: row.execution_id,
    actorId: row.actor_id,
    status: row.status,
    prompt: row.prompt,
    ...(row.model_id ? { modelId: row.model_id } : {}),
    ...(row.finish_reason ? { finishReason: row.finish_reason } : {}),
    ...(row.trace ? { trace: JSON.parse(row.trace) } : {}),
    ...(row.diagnostics ? { diagnostics: JSON.parse(row.diagnostics) } : {}),
    ...(row.error ? { error: parseSixbFailure(row.error, AGENT_RUN_FAILURE_CODES) } : {}),
    attempt: row.attempt,
    ...(row.execution_token && row.execution_lease_expires_at
      ? {
          execution: {
            token: row.execution_token,
            leaseExpiresAt: new Date(row.execution_lease_expires_at),
          },
        }
      : {}),
    ...(row.available_at ? { availableAt: new Date(row.available_at) } : {}),
    createdAt: new Date(row.created_at),
    ...(row.started_at ? { startedAt: new Date(row.started_at) } : {}),
    ...(row.completed_at ? { completedAt: new Date(row.completed_at) } : {}),
  }
}

function assertSqliteWorkflowRunOwnership(row: WorkflowRunDatabaseRow, token?: string): void {
  if (!holdsRun(rowToWorkflowRunRecord(row), token)) throw WORKFLOW_RUNS.staleExecution(row.id)
}
