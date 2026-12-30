import type { JsonValue } from "@sixb/core"
import { parseSixbFailure, serializeSixbFailure } from "@sixb/core/internal/errors"
import {
  assertCancelSawNodes,
  isLostRun,
  LEGACY_WAIT_REASON,
  newRunExecution,
  parkWakeAt,
  planWake,
  planWorkflowRunResume,
  RUN_LEASE_MS,
  STALE_RUN_AFTER_MS,
  withEarlierError,
  WORKFLOW_NODE_EARLIER_ERRORS_LIMIT,
  WORKFLOW_WAIT_REASONS,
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
  queuedAfter,
  type WorkflowRunClaimInput,
  workflowRunConcurrencyLimit,
} from "@sixb/core/internal/workflow-run-storage-provider"
import type { WorkflowIOSnapshot } from "@sixb/core/internal/workflows"
import type {
  CancelledWorkflowRun,
  CancelLostWorkflowRunInput,
  CancelQueuedWorkflowChildRunsInput,
  CancelWorkflowAgentNodeRunInput,
  CancelWorkflowRunInput,
  ClaimNextRunInput,
  ClaimNextWorkflowRunInput,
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
  ListWorkflowRunSpansInput,
  ListWorkflowRunsResult,
  LostWorkflowRunRecord,
  ParkedWorkflowRun,
  ParkWorkflowRunInput,
  QueueWorkflowChildRunsInput,
  QueueWorkflowRunInput,
  QueueWorkflowRunsInput,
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
  RunSpan,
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
  WorkflowRunSimulation,
  WorkflowRunStorage,
  WorkflowRunWait,
  WorkflowShape,
} from "@sixb/core/storage"
import {
  AGENT_RUN_FAILURE_CODES,
  WORKFLOW_RUN_FAILURE_CODES,
  WorkflowReplacedChildRetriedError,
  WorkflowRunError,
} from "@sixb/core/storage"
import { queryLatestRunsByOwnerId } from "./latest-run-query"
import { renewPgLease } from "./lease-renewal"
import type { SQLClient, SqlParameter } from "./pg-client"
import {
  handBackPgRun,
  holdsPgRun,
  mayFinishPgRun,
  type PgRunExecutionColumns,
  pgRunExecutionFields,
  type PgRunTable,
  renewPgRun,
  takePgRun,
} from "./run-claim-sql"
import { appendRunListFilters, hasEmptyStatuses, queryRunList } from "./run-list-query"
import { queryRunSpans, type RunFilters } from "./run-span-query"
import { asStorageTransactionConflict, isUniqueViolation } from "./storage-errors"
import {
  isWithinPgTransaction,
  lockAdvisoryKeys,
  type PgStoreClient,
  runPgTransaction,
} from "./transactions"

const WORKFLOW_RUNS: PgRunTable<WorkflowRunDatabaseRow, WorkflowRunRecord> = {
  name: "workflow_runs",
  returning: "*",
  wakes: true,
  toRun: rowToWorkflowRunRecord,
  notFound: (projectId, id) =>
    new WorkflowRunError(`[SixbPg] Workflow run '${id}' not found for project '${projectId}'.`),
  staleExecution: (id) =>
    new WorkflowRunError(`[SixbPg] Execution token is no longer current on workflow run '${id}'.`),
}

export class PgWorkflowRunStorage implements WorkflowRunStorage {
  readonly nodes: PgWorkflowNodeRunStorage
  readonly agentNodes: PgWorkflowAgentNodeRunStorage
  readonly definitions: PgWorkflowDefinitionStorage
  readonly joins: PgWorkflowRunJoinStorage
  readonly children: PgWorkflowChildRunStorage

  constructor(
    private readonly sql: PgStoreClient,
    private readonly executions: ExecutionStorage,
    /** Where renewals run: a connection of their own, so they never wait behind work. */
    private readonly leases: PgStoreClient = sql
  ) {
    this.nodes = new PgWorkflowNodeRunStorage(sql)
    this.agentNodes = new PgWorkflowAgentNodeRunStorage(sql, executions, leases)
    this.definitions = new PgWorkflowDefinitionStorage(sql)
    this.joins = new PgWorkflowRunJoinStorage(sql)
    this.children = new PgWorkflowChildRunStorage(sql)
  }

  async queue(input: QueueWorkflowRunInput): Promise<WorkflowRunRecord> {
    await assertWorkflowRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      workflowId: input.workflowId,
    })

    if (input.queuedAt || input.concurrencyKey === undefined) {
      return insertQueuedRun(this.sql, input, input.queuedAt ?? new Date())
    }

    return runPgTransaction(
      this.sql,
      async (tx) => {
        const [queuedAt = new Date()] = await queueTimes(tx, input.projectId, [input])
        return insertQueuedRun(tx, input, queuedAt)
      },
      { isolation: "readCommitted" }
    )
  }

  /**
   * One statement for the batch, the rows in the order they were given, each checked against its
   * execution as `queue` checks one: a run whose execution does not authorize it fails them all.
   *
   * Each execution is looked up on its own (`LATERAL … LIMIT 1`), by its key. Joined to the batch,
   * before the first `ANALYZE` of `executions`, PostgreSQL reads all of the project's.
   */
  async queueMany(input: QueueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]> {
    if (input.runs.length === 0) return []

    return runPgTransaction(
      this.sql,
      async (tx) => {
        const queuedAt = await queueTimes(tx, input.projectId, input.runs)
        const rows = input.runs.map((run, position) => ({
          position,
          id: run.id,
          execution_id: run.executionId,
          workflow_id: run.workflowId,
          input: run.input,
          simulate: run.simulate ?? null,
          queued_at: queuedAt[position],
          concurrency_key: run.concurrencyKey ?? null,
        }))

        let inserted: WorkflowRunDatabaseRow[]
        try {
          inserted = await tx<WorkflowRunDatabaseRow[]>`
            INSERT INTO workflow_runs (
              project_id, id, execution_id, workflow_id, status, input, simulate, queued_at,
              started_at, attempt, concurrency_key
            )
            SELECT
              ${input.projectId}, run.id, run.execution_id, run.workflow_id, 'queued', run.input,
              run.simulate, run.queued_at, run.queued_at, 0, run.concurrency_key
            FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS run (
              position INTEGER, id TEXT, execution_id TEXT, workflow_id TEXT, input JSONB,
              simulate JSONB, queued_at TIMESTAMPTZ, concurrency_key TEXT
            )
            CROSS JOIN LATERAL (
              SELECT 1 FROM executions AS execution
              WHERE execution.project_id = ${input.projectId}
                AND execution.id = run.execution_id
                AND execution.executor_kind = 'workflow'
                AND execution.executor_id = run.id
                AND execution.authority_kind = 'trustedPrimitive'
                AND execution.authority_primitive_kind = 'workflow'
                AND execution.authority_primitive_id = run.workflow_id
                AND (
                  execution.source_kind = 'execution'
                  OR (execution.source_kind IN ('schedule', 'event')
                    AND execution.requested_by_user_id IS NULL
                    AND execution.requested_by_service_account_id IS NULL)
                )
              LIMIT 1
            ) AS authorizing
            ORDER BY run.position
            RETURNING *
          `
        } catch (error) {
          if (!isUniqueViolation(error)) throw error

          throw new WorkflowRunError(
            `[SixbPg] A workflow run of this batch is already queued for project '${input.projectId}'.`
          )
        }

        if (inserted.length !== input.runs.length) {
          throw new WorkflowRunError(
            `[SixbPg] An execution of this batch of workflow runs does not authorize its run.`
          )
        }
        return inserted.map(rowToWorkflowRunRecord)
      },
      { isolation: "readCommitted" }
    )
  }

  /**
   * One read of both tables for the batch, which finds each id on its own. It is planned each time
   * (`unsafe`): a plan kept from when the tables were almost empty reads every run of the project.
   */
  async findRequested(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<ReadonlySet<string>> {
    if (params.ids.length === 0) return new Set()

    const rows = await this.sql.unsafe<{ id: string }[]>(
      `SELECT asked.id FROM unnest($2::text[]) AS asked (id)
       CROSS JOIN LATERAL (
         SELECT 1 FROM workflow_runs WHERE project_id = $1 AND id = asked.id
         UNION ALL
         SELECT 1 FROM workflow_run_joins WHERE project_id = $1 AND run_id = asked.id
         LIMIT 1
       ) AS answering`,
      [params.projectId, [...params.ids]]
    )
    return new Set(rows.map((row) => row.id))
  }

  /**
   * Takes the first run `workflowRunReadyAt` orders of those a claim may take: a queued run its
   * parent lets start, the head of each key with room under its limit, a running run whose lease
   * ended, and a due waiting run of a reason this version knows. Each candidate is read and locked
   * alone, skipping one another claim holds, and decided under its lock (`planWorkflowRunClaim`). A
   * full key, or the queued children of a parent that ended, never take a candidate's place, nor
   * does a run the sweeper ends: lost for `STALE_RUN_AFTER_MS` as `listLost` counts it, or due that
   * long.
   *
   * A claim must not cost what is queued behind it, so the read walks the queue in order and stops
   * at the first run it may take. The full keys are read once, not looked up for each run it passes:
   * a key with thousands queued behind its running one would cost thousands of lookups.
   *
   * The walk passes over the queued runs other claims hold, so workers claiming at once don't all
   * read the same one. Each candidate has a transaction of its own: one passed over, which another
   * claim may have taken since, isn't kept locked from the worker that runs it.
   *
   * A run starts at `clock_timestamp()`, not `now()`: the read sees what committed since the
   * transaction began, and a run would be recorded as started before the end that let it start.
   *
   * At READ COMMITTED, asked for explicitly: the runs ahead are read after the key's lock, and must
   * include what the claim before committed, which a snapshot taken at the row lock (a server
   * defaulting to REPEATABLE READ) would hide.
   */
  async claimNext(input: ClaimNextWorkflowRunInput): Promise<TakenRun<WorkflowRunRecord> | null> {
    if (input.definitionHashes.size === 0) return null

    const passed: string[] = []

    while (passed.length < CLAIM_CANDIDATES) {
      const candidate = await this.claimCandidate(input, passed)
      if (!candidate) return null
      if (candidate.taken) return candidate.taken
      passed.push(candidate.id)
    }

    return null
  }

  /** The first run a claim may take that it hasn't `passed`, taken if it still may be. */
  private async claimCandidate(
    input: ClaimNextWorkflowRunInput,
    passed: readonly string[]
  ): Promise<{ readonly id: string; readonly taken: TakenRun<WorkflowRunRecord> | null } | null> {
    const workflowIds = [...input.definitionHashes.keys()]
    const limits = JSON.stringify(Object.fromEntries(input.concurrencyLimits ?? []))

    return runPgTransaction(
      this.sql,
      async (tx) => {
        const [candidate] = await tx<{ id: string; now: Date | string }[]>`
          WITH bound AS (
            SELECT now() - ${STALE_RUN_AFTER_MS}::double precision * interval '1 millisecond'
              AS stale
          ),
          full_keys AS MATERIALIZED (
            SELECT active.workflow_id, active.concurrency_key
            FROM workflow_runs AS active
            WHERE active.project_id = ${input.projectId}
              AND active.workflow_id = ANY(${workflowIds}::text[])
              AND active.concurrency_key IS NOT NULL
              AND active.status IN ('running', 'waiting')
            GROUP BY active.workflow_id, active.concurrency_key
            HAVING count(*)
              >= COALESCE((${limits}::text::jsonb ->> active.workflow_id)::integer, 2147483647)
          ),
          next_queued AS (
            SELECT run.id, run.queued_at AS ready_at, COALESCE(run.item_index, 0) AS item
            FROM workflow_runs AS run
            WHERE run.project_id = ${input.projectId}
              AND run.workflow_id = ANY(${workflowIds}::text[])
              AND run.id <> ALL(${[...passed]}::text[])
              AND run.status = 'queued'
              AND (run.sibling_limit IS NULL OR run.admitted_at IS NOT NULL)
              AND (run.available_at IS NULL OR run.available_at <= now())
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
                    AND (ahead.queued_at, COALESCE(ahead.item_index, 0), ahead.id)
                      < (run.queued_at, COALESCE(run.item_index, 0), run.id)
                )
              ))
              -- A keyed run counts from when its key last had room, as the sweeper counts it lost.
              AND CASE
                WHEN run.concurrency_key IS NULL THEN COALESCE(
                  CASE WHEN run.sibling_limit IS NULL THEN run.queued_at ELSE run.admitted_at END
                    > (SELECT stale FROM bound),
                  true
                )
                WHEN GREATEST(run.queued_at, run.admitted_at) > (SELECT stale FROM bound) THEN true
                ELSE COALESCE(
                  GREATEST(run.queued_at, run.admitted_at, (
                    SELECT max(ended.finished_at) FROM workflow_runs AS ended
                    WHERE ended.project_id = run.project_id
                      AND ended.workflow_id = run.workflow_id
                      AND ended.concurrency_key = run.concurrency_key
                      AND ended.finished_at IS NOT NULL
                  )) > (SELECT stale FROM bound),
                  true
                )
              END
              AND (run.parent_run_id IS NULL OR EXISTS (
                SELECT 1 FROM workflow_runs AS parent
                WHERE parent.project_id = run.project_id AND parent.id = run.parent_run_id
                  AND parent.status IN ('running', 'waiting')
              ))
            ORDER BY run.queued_at, COALESCE(run.item_index, 0), run.id
            LIMIT 1
            FOR UPDATE OF run SKIP LOCKED
          ),
          ready AS (
            SELECT id, ready_at, item FROM next_queued
            UNION ALL
            SELECT run.id, run.execution_lease_expires_at, 0
            FROM workflow_runs AS run
            WHERE run.project_id = ${input.projectId}
              AND run.workflow_id = ANY(${workflowIds}::text[])
              AND run.id <> ALL(${[...passed]}::text[])
              AND run.status = 'running'
              AND run.execution_lease_expires_at <= now()
              AND run.execution_lease_expires_at > (SELECT stale FROM bound)
              AND (run.available_at IS NULL OR run.available_at <= now())
            UNION ALL
            SELECT run.id, run.wake_at, 0
            FROM workflow_runs AS run
            WHERE run.project_id = ${input.projectId}
              AND run.workflow_id = ANY(${workflowIds}::text[])
              AND run.id <> ALL(${[...passed]}::text[])
              AND run.status = 'waiting'
              AND run.wake_at <= now()
              AND run.wake_at > (SELECT stale FROM bound)
              AND run.wait_reason = ANY(${[...WORKFLOW_WAIT_REASONS]}::text[])
              AND (run.execution_lease_expires_at IS NULL
                OR run.execution_lease_expires_at <= now())
              AND (run.available_at IS NULL OR run.available_at <= now())
          )
          SELECT id, clock_timestamp() AS now FROM ready ORDER BY ready_at, item, id LIMIT 1
        `
        if (!candidate) return null

        const { id } = candidate
        const [row] = await tx<WorkflowRunDatabaseRow[]>`
          SELECT * FROM workflow_runs
          WHERE project_id = ${input.projectId} AND id = ${id}
          FOR UPDATE SKIP LOCKED
        `
        if (!row) return { id, taken: null }

        const now = new Date(candidate.now)
        const taken = await claimLockedWorkflowRun(tx, rowToWorkflowRunRecord(row), {
          ...input,
          id,
          execution: newRunExecution(now),
          claimedAt: now,
        })
        return { id, taken }
      },
      { isolation: "readCommitted", work: "short" }
    )
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return renewPgRun(this.leases, WORKFLOW_RUNS, input)
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return handBackPgRun(this.sql, WORKFLOW_RUNS, input)
  }

  /**
   * What `listLostPgRuns` lists for running and unkeyed queued runs; of the keyed queued ones, the
   * oldest of each key with room under its limit, from when its key had room. The heads come from
   * the concurrency index in key order, so 13,000 runs held behind 1,000 keys cost one index pass
   * and two probes per key, and a held run never takes a lost one's place in `limit`.
   */
  async listLost(input: ListLostWorkflowRunsInput): Promise<readonly LostWorkflowRunRecord[]> {
    const limits = JSON.stringify(Object.fromEntries(input.concurrencyLimits ?? []))
    const rows = await this.sql<(WorkflowRunDatabaseRow & { room_since: Date | null })[]>`
      WITH lost AS (
        SELECT run.*, NULL::timestamptz AS room_since FROM workflow_runs AS run
        WHERE run.project_id = ${input.projectId}
          AND run.status IN ('queued', 'running')
          AND (
            (run.status = 'queued' AND run.concurrency_key IS NULL AND run.sibling_limit IS NULL
              AND run.queued_at <= ${input.queuedBefore})
            OR (run.status = 'running'
              AND run.execution_lease_expires_at <= ${input.lapsedBy})
            OR (run.status = 'running' AND run.execution_lease_expires_at IS NULL
              AND run.started_at <= ${input.orphanedBefore})
          )
        UNION ALL
        SELECT head.*, room.since AS room_since
        FROM (
          SELECT DISTINCT ON (queued.workflow_id, queued.concurrency_key) queued.*
          FROM workflow_runs AS queued
          WHERE queued.project_id = ${input.projectId}
            AND queued.concurrency_key IS NOT NULL
            AND (queued.sibling_limit IS NULL OR queued.admitted_at IS NOT NULL)
            AND queued.status = 'queued'
          ORDER BY queued.workflow_id, queued.concurrency_key, queued.queued_at,
            COALESCE(queued.item_index, 0), queued.id
        ) AS head
        CROSS JOIN LATERAL (
          SELECT GREATEST(head.queued_at, head.admitted_at, max(ended.finished_at)) AS since
          FROM workflow_runs AS ended
          WHERE ended.project_id = head.project_id
            AND ended.workflow_id = head.workflow_id
            AND ended.concurrency_key = head.concurrency_key
            AND ended.finished_at IS NOT NULL
        ) AS room
        WHERE room.since <= ${input.queuedBefore}
          AND (
            SELECT count(*) FROM workflow_runs AS active
            WHERE active.project_id = head.project_id
              AND active.workflow_id = head.workflow_id
              AND active.concurrency_key = head.concurrency_key
              AND active.status IN ('running', 'waiting')
          ) < COALESCE((${limits}::text::jsonb ->> head.workflow_id)::int, 1)
        UNION ALL
        -- A child its node admitted, with no key to wait for: lost from when it was admitted.
        SELECT child.*, child.admitted_at AS room_since FROM workflow_runs AS child
        WHERE child.project_id = ${input.projectId}
          AND child.status = 'queued'
          AND child.sibling_limit IS NOT NULL
          AND child.concurrency_key IS NULL
          AND child.admitted_at <= ${input.queuedBefore}
      )
      SELECT * FROM lost
      ORDER BY status = 'running' DESC,
        COALESCE(execution_lease_expires_at, room_since, started_at, queued_at)
      LIMIT ${input.limit}
    `

    return rows.map((row) => ({
      ...rowToWorkflowRunRecord(row),
      ...(row.room_since === null ? {} : { roomSince: new Date(row.room_since) }),
    }))
  }

  async oldestQueued(
    input: WorkflowConcurrencyKeyInput & { readonly joinable?: boolean }
  ): Promise<WorkflowRunRecord | null> {
    // Outside a transaction, nothing follows the read for the lock to cover.
    if (isWithinPgTransaction(this.sql)) await lockConcurrencyKeys(this.sql, [input])

    const [row] = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT * FROM workflow_runs
      WHERE project_id = ${input.projectId}
        AND workflow_id = ${input.workflowId}
        AND concurrency_key = ${input.concurrencyKey}
        AND status = 'queued'
        AND (sibling_limit IS NULL OR admitted_at IS NOT NULL)
        AND (${input.joinable !== true} OR (
          parent_run_id IS NULL AND current_node_index IS NULL AND simulate IS NULL
          -- From when its key last had room, as the claim and the sweeper count it.
          AND COALESCE(GREATEST(queued_at, admitted_at, (
            SELECT max(ended.finished_at) FROM workflow_runs AS ended
            WHERE ended.project_id = ${input.projectId}
              AND ended.workflow_id = ${input.workflowId}
              AND ended.concurrency_key = ${input.concurrencyKey}
          )) > now() - ${STALE_RUN_AFTER_MS}::double precision * interval '1 millisecond', true)
        ))
      ORDER BY queued_at, COALESCE(item_index, 0), id
      LIMIT 1
    `

    return row ? rowToWorkflowRunRecord(row) : null
  }

  /** One round trip for both: every request asks it. */
  async getRequested(params: { projectId: string; id: string }) {
    const [row] = await this.sql<
      { run: WorkflowRunDatabaseRow | null; joined: WorkflowRunJoinDatabaseRow | null }[]
    >`
      SELECT
        (SELECT to_jsonb(run) FROM workflow_runs AS run
          WHERE run.project_id = ${params.projectId} AND run.id = ${params.id}) AS run,
        (SELECT to_jsonb(joined) FROM workflow_run_joins AS joined
          WHERE joined.project_id = ${params.projectId} AND joined.run_id = ${params.id}) AS joined
    `

    return {
      run: row?.run ? rowToWorkflowRunRecord(parseJson(row.run)) : null,
      join: row?.joined ? rowToWorkflowRunJoinRecord(parseJson(row.joined)) : null,
    }
  }

  async lockRunId(params: { projectId: string; id: string }): Promise<void> {
    if (!isWithinPgTransaction(this.sql)) return

    await lockAdvisoryKeys(this.sql, [
      `workflow-run-id:${JSON.stringify([params.projectId, params.id])}`,
    ])
  }

  async countAhead(params: { projectId: string; id: string }): Promise<number> {
    const [row] = await this.sql<{ ahead: number | string }[]>`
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
            AND (other.queued_at, COALESCE(other.item_index, 0), other.id)
              < (run.queued_at, COALESCE(run.item_index, 0), run.id))
        )
      WHERE run.project_id = ${params.projectId}
        AND run.id = ${params.id}
        AND run.status = ${"queued"}
    `

    return Number(row?.ahead ?? 0)
  }

  async recordDefinition(input: RecordWorkflowRunDefinitionInput): Promise<WorkflowRunRecord> {
    const [updated] = await this.sql<WorkflowRunDatabaseRow[]>`
      UPDATE workflow_runs SET definition_hash = ${input.definitionHash}
      WHERE project_id = ${input.projectId}
        AND id = ${input.id}
        AND status = ${"running"}
        AND execution_token = ${input.executionToken}
      RETURNING *
    `
    if (!updated) throw WORKFLOW_RUNS.staleExecution(input.id)

    return rowToWorkflowRunRecord(updated)
  }

  /** A deadlock's victim says so as a transaction would: its worker writes the end again. */
  async finish(input: FinishWorkflowRunInput): Promise<WorkflowRunRecord> {
    return this.finishOnce(this.sql, input).catch((error: unknown) => {
      throw asStorageTransactionConflict(error)
    })
  }

  /**
   * Locks the run, then a queued run's key, as a claim does, and ends the run with its running
   * nodes only while `listLost` would still list it.
   */
  async cancelLost(input: CancelLostWorkflowRunInput): Promise<WorkflowRunRecord | null> {
    const { projectId, id, error } = input

    return runPgTransaction(
      this.sql,
      async (tx) => {
        const run = rowToWorkflowRunRecord(await lockWorkflowRun(tx, projectId, id))
        const candidate = lostWorkflowRunCandidate(run, await readLostKey(tx, run, input))

        if (!candidate || !isLostRun(candidate, input.lost)) return null

        const finishedAt = new Date()
        await tx`
          UPDATE workflow_node_runs
          SET status = 'cancelled', finished_at = ${finishedAt}, output = ${null},
            error = ${serializeSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES)}::text::jsonb
          WHERE project_id = ${projectId} AND workflow_run_id = ${id} AND status = 'running'
        `
        return this.finishOnce(tx, { projectId, id, status: "cancelled", error, finishedAt })
      },
      { isolation: "readCommitted" }
    )
  }

  /** `finish`, in the caller's transaction when `client` is one. */
  private async finishOnce(
    client: PgStoreClient,
    input: FinishWorkflowRunInput
  ): Promise<WorkflowRunRecord> {
    return runPgTransaction(
      client,
      async (tx) => {
        const [existing] = await tx<WorkflowRunDatabaseRow[]>`
        SELECT * FROM workflow_runs
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        FOR UPDATE
      `

        if (!existing) {
          throw new WorkflowRunError(
            `[SixbPg] Workflow run '${input.id}' not found for project '${input.projectId}'.`
          )
        }

        if (!canFinishWorkflowRun(existing.status, input.status)) {
          throw new WorkflowRunError(
            `[SixbPg] Workflow run '${input.id}' for project '${input.projectId}' cannot be finished from status '${existing.status}'.`
          )
        }
        if (!(await mayFinishPgRun(tx, rowToWorkflowRunRecord(existing), input))) {
          throw WORKFLOW_RUNS.staleExecution(input.id)
        }

        const [updated] =
          input.status === "succeeded"
            ? await tx<WorkflowRunDatabaseRow[]>`
              UPDATE workflow_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output = ${serializeRecord(input.output)}::text::jsonb,
                error = ${null},
                execution_token = ${null},
                execution_lease_expires_at = ${null},
                wait_reason = ${null},
                wait_node_run_id = ${null},
                wake_at = ${null}
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `
            : await tx<WorkflowRunDatabaseRow[]>`
              UPDATE workflow_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output = ${null},
                error = ${input.error === undefined ? null : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)}::text::jsonb,
                execution_token = ${null},
                execution_lease_expires_at = ${null},
                wait_reason = ${null},
                wait_node_run_id = ${null},
                wake_at = ${null}
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `

        await settleEndedChild(tx, updated)
        return rowToWorkflowRunRecord(updated)
      },
      { isolation: "readCommitted" }
    )
  }

  async park(input: ParkWorkflowRunInput): Promise<ParkedWorkflowRun> {
    return runPgTransaction(this.sql, async (tx) => {
      // The node, then the run: the order every writer of both takes them in, a resume included.
      const [parked] = await tx<WorkflowNodeRunDatabaseRow[]>`
        SELECT * FROM workflow_node_runs
        WHERE project_id = ${input.projectId}
          AND id = ${input.nodeRunId}
          AND workflow_run_id = ${input.id}
          AND status = ${"running"}
        FOR UPDATE
      `
      if (!parked) {
        throw new WorkflowRunError(
          `[SixbPg] Workflow run '${input.id}' can only park on one of its running node runs, not '${input.nodeRunId}'.`
        )
      }

      const existing = await lockWorkflowRun(tx, input.projectId, input.id)
      if (existing.status !== "running") {
        throw new WorkflowRunError(
          `[SixbPg] Workflow run '${input.id}' for project '${input.projectId}' must be running to park.`
        )
      }
      await assertWorkflowRunExecutionOwnership(tx, existing, input.executionToken)

      const [node] = await tx<WorkflowNodeRunDatabaseRow[]>`
        UPDATE workflow_node_runs
        SET status = ${"waiting"}, finished_at = ${null}, output = ${null}
        WHERE project_id = ${input.projectId} AND id = ${input.nodeRunId}
        RETURNING *
      `

      const wakeAt = parkWakeAt(keptWake(existing), input)
      const [run] = await tx<WorkflowRunDatabaseRow[]>`
        UPDATE workflow_runs
        SET
          status = ${"waiting"},
          finished_at = ${null},
          error = ${null},
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          available_at = ${null},
          wait_reason = ${input.reason},
          wait_node_run_id = ${input.nodeRunId},
          wake_at = ${wakeAt ?? null}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

      return { run: rowToWorkflowRunRecord(run), node: rowToWorkflowNodeRunRecord(node) }
    })
  }

  async wake(input: WakeWorkflowRunInput): Promise<WokenWorkflowRun | null> {
    return runPgTransaction(this.sql, async (tx) =>
      wakeLockedRun(tx, await lockWorkflowRun(tx, input.projectId, input.id), input)
    )
  }

  async cancel(input: CancelWorkflowRunInput): Promise<CancelledWorkflowRun> {
    return runPgTransaction(
      this.sql,
      async (tx) => {
        // The nodes, then the run: the order every writer of both takes them in.
        const active = await tx<{ id: string }[]>`
        SELECT id FROM workflow_node_runs
        WHERE project_id = ${input.projectId}
          AND workflow_run_id = ${input.id}
          AND status IN ('running', 'waiting')
        ORDER BY node_index
        FOR UPDATE
      `

        const existing = await lockWorkflowRun(tx, input.projectId, input.id)
        if (!["queued", "running", "waiting"].includes(existing.status)) {
          throw new WorkflowRunError(
            `[SixbPg] Workflow run '${input.id}' for project '${input.projectId}' cannot be cancelled from status '${existing.status}'.`
          )
        }

        // A node that started or parked between the two locks is not locked here, and its worker
        // may hold it: the cancel refuses, and the caller's next try waits for it at the first lock.
        const now = await tx<{ id: string }[]>`
        SELECT id FROM workflow_node_runs
        WHERE project_id = ${input.projectId}
          AND workflow_run_id = ${input.id}
          AND status IN ('running', 'waiting')
      `
        const locked = active.map((node) => node.id)
        assertCancelSawNodes(
          { id: input.id, nodeRunIds: locked },
          now.map((node) => node.id)
        )
        assertCancelSawNodes(input, locked)

        const cancelledAt = input.cancelledAt ?? new Date()
        const error =
          input.error === undefined
            ? null
            : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)

        const [run] = await tx<WorkflowRunDatabaseRow[]>`
        UPDATE workflow_runs
        SET
          status = ${"cancelled"},
          finished_at = ${cancelledAt},
          output = ${null},
          error = ${error}::text::jsonb,
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          wait_reason = ${null},
          wait_node_run_id = ${null},
          wake_at = ${null}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

        const nodes = await tx<WorkflowNodeRunDatabaseRow[]>`
        UPDATE workflow_node_runs
        SET status = ${"cancelled"}, finished_at = ${cancelledAt}, output = ${null},
          error = ${error}::text::jsonb,
          earlier_errors = CASE WHEN error IS NULL THEN earlier_errors ELSE (
            -- The error it had joins its earlier ones, as at every other end of a node.
            SELECT jsonb_agg(kept.item ORDER BY kept.position) FROM (
              SELECT item, position
              FROM jsonb_array_elements(COALESCE(earlier_errors, '[]'::jsonb) || jsonb_build_array(error))
                WITH ORDINALITY AS appended(item, position)
              ORDER BY position DESC
              LIMIT ${WORKFLOW_NODE_EARLIER_ERRORS_LIMIT}
            ) AS kept
          ) END
        WHERE project_id = ${input.projectId}
          AND id = ANY(${locked}::text[])
        RETURNING *
      `

        await settleEndedChild(tx, run)

        return {
          run: rowToWorkflowRunRecord(run),
          nodes: nodes.map(rowToWorkflowNodeRunRecord).sort((a, b) => a.nodeIndex - b.nodeIndex),
        }
      },
      { isolation: "readCommitted" }
    )
  }

  /**
   * At READ COMMITTED, as a child's end: the run, then its parent's node, whose counters a child
   * that goes back takes up again, then the parent. A refusal rolls all of it back.
   */
  async retry(input: RetryWorkflowRunInput): Promise<WorkflowRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")

    return runPgTransaction(
      this.sql,
      async (tx) => {
        const existing = await lockWorkflowRun(tx, input.projectId, input.id)
        const nodeRunId = existing.parent_node_run_id

        const [parentNode] =
          nodeRunId === null
            ? [undefined]
            : await tx<{ status: WorkflowNodeRunRecord["status"]; children_active: number }[]>`
              UPDATE workflow_node_runs SET children_active = children_active + 1
              WHERE project_id = ${input.projectId} AND id = ${nodeRunId}
              RETURNING status, children_active
            `
        const parent =
          existing.parent_run_id === null
            ? undefined
            : // Held, as an admitted child's claim holds it: the parent can't end meanwhile.
              await readParentStatus(tx, input.projectId, existing.parent_run_id, true)

        // `idx_workflow_runs_project_parent`: only the runs it started, by status.
        const [active] = await tx<{ count: number | string }[]>`
          SELECT count(*) AS count FROM workflow_runs
          WHERE project_id = ${input.projectId}
            AND parent_run_id = ${input.id}
            AND status IN ('queued', 'running', 'waiting')
        `

        assertMayRetryRun({
          run: rowToWorkflowRunRecord(existing),
          parent,
          parentNode: nodeRunId === null ? undefined : (parentNode ?? null),
          // Its node's counter, under the node's lock, less the one this retry just added.
          siblingsActive: parentNode ? Number(parentNode.children_active) - 1 : 0,
          activeChildren: Number(active?.count ?? 0),
        })

        const retriedAt = input.retriedAt ?? new Date()
        const [retried] = await tx<WorkflowRunDatabaseRow[]>`
          UPDATE workflow_runs
          SET
            status = ${"queued"},
            queued_at = ${retriedAt},
            finished_at = ${null},
            output = ${null},
            error = ${null},
            attempt = ${0},
            execution_token = ${null},
            execution_lease_expires_at = ${null},
            wait_reason = ${null},
            wait_node_run_id = ${null},
            wake_at = ${null},
            current_node_index = ${input.nodeIndex},
            admitted_at = ${null},
            available_at = ${null}
          WHERE project_id = ${input.projectId} AND id = ${input.id}
          RETURNING *
        `

        // The mark a worker restarts the node by: nothing else makes a failed node run again.
        await tx`
          UPDATE workflow_node_runs SET restart_requested_at = ${retriedAt}
          WHERE project_id = ${input.projectId}
            AND workflow_run_id = ${input.id}
            AND node_index = ${input.nodeIndex}
            AND status IN ('failed', 'cancelled')
        `

        // A `.forEach()` child takes its turn among its node's children again.
        if (nodeRunId === null || retried.sibling_limit === null) {
          return rowToWorkflowRunRecord(retried)
        }

        await admitChildren(
          tx,
          input.projectId,
          nodeRunId,
          Number(retried.sibling_limit),
          retriedAt
        )
        return rowToWorkflowRunRecord(await lockWorkflowRun(tx, input.projectId, input.id))
      },
      { isolation: "readCommitted" }
    )
  }

  /** Reads `idx_workflow_runs_project_wake`, which holds only waiting runs with a wake time. */
  async listDue(input: ListDueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]> {
    const rows = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT * FROM workflow_runs
      WHERE project_id = ${input.projectId}
        AND status = ${"waiting"}
        AND wake_at IS NOT NULL
        AND wake_at <= ${input.dueBy}
      ORDER BY wake_at
      LIMIT ${input.limit}
    `

    return rows.map(rowToWorkflowRunRecord)
  }

  async resume(input: ResumeWorkflowRunInput): Promise<ResumedWorkflowRun> {
    return runPgTransaction(this.sql, async (tx) => {
      // The node, then the run, as every writer of both: the worker moves the node on in this
      // transaction, and a cancel or a park that took the node first would wait on the run here.
      if (input.nodeRunId !== undefined) {
        await tx`
          SELECT 1 FROM workflow_node_runs
          WHERE project_id = ${input.projectId} AND id = ${input.nodeRunId}
          FOR UPDATE
        `
      }

      const existing = rowToWorkflowRunRecord(await lockWorkflowRun(tx, input.projectId, input.id))

      const plan = planWorkflowRunResume(existing, input)
      if (plan.outcome !== "resume") return plan

      const [updated] = await tx<WorkflowRunDatabaseRow[]>`
        UPDATE workflow_runs
        SET
          status = ${"running"},
          finished_at = ${null},
          error = ${null},
          attempt = ${1},
          execution_token = ${input.execution?.token ?? null},
          execution_lease_expires_at = ${input.execution?.leaseExpiresAt ?? null},
          available_at = ${null},
          wait_reason = ${null},
          wait_node_run_id = ${null},
          wake_at = ${null},
          definition_hash = COALESCE(${input.definitionHash ?? null}, definition_hash)
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

      return { outcome: "resumed", run: rowToWorkflowRunRecord(updated) }
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowRunRecord | null> {
    const [row] = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT * FROM workflow_runs
      WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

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

    const rows = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT *
      FROM workflow_runs
      WHERE project_id = ${params.projectId}
        AND execution_id = ANY(${executionIds}::text[])
    `

    const byExecution = new Map(rows.map((row) => [row.execution_id, row]))
    return executionIds.flatMap((executionId) => {
      const row = byExecution.get(executionId)
      return row ? [rowToWorkflowRunRecord(row)] : []
    })
  }

  async list(input: ListWorkflowRunsInput): Promise<ListWorkflowRunsResult> {
    const filters = workflowRunFilters(input)
    if (!filters) return { runs: [], hasMore: false, total: 0 }

    const { rows, total, hasMore } = await queryRunList<WorkflowRunDatabaseRow>({
      sql: this.sql,
      tableName: "workflow_runs",
      ...(input.parentNodeRunId === undefined ? {} : { orderColumn: "item_index" as const }),
      ...filters,
      nextIndex: filters.params.length + 1,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })
    const runs = rows.map(rowToWorkflowRunRecord)

    return {
      runs,
      hasMore,
      total,
    }
  }

  async listSpans(input: ListWorkflowRunSpansInput): Promise<readonly RunSpan[]> {
    const filters = workflowRunFilters(input)
    if (!filters) return []
    return queryRunSpans({
      sql: this.sql,
      tableName: "workflow_runs",
      ...filters,
      limit: input.limit,
    })
  }

  async listLatestByWorkflowIds(
    input: ListLatestWorkflowRunsInput
  ): Promise<ListLatestWorkflowRunsResult> {
    const rows = await queryLatestRunsByOwnerId<WorkflowRunDatabaseRow>({
      sql: this.sql,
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
}

/** The runs `input` matches, before its page. Null when it can match none. */
function workflowRunFilters(input: ListWorkflowRunsInput): RunFilters | null {
  if (hasEmptyStatuses(input) || input.workflowIds?.length === 0) {
    return null
  }

  const whereClauses = ["project_id = $1"]
  const params: SqlParameter[] = [input.projectId]
  let index = 2

  if (input.workflowId) {
    whereClauses.push(`workflow_id = $${index++}`)
    params.push(input.workflowId)
  }

  if (input.parentRunId === null) {
    whereClauses.push("parent_run_id IS NULL")
  } else if (input.parentRunId !== undefined) {
    whereClauses.push(`parent_run_id = $${index++}`)
    params.push(input.parentRunId)
  }

  if (input.parentNodeRunId !== undefined) {
    whereClauses.push(`parent_node_run_id = $${index++}`)
    params.push(input.parentNodeRunId)
  }

  if (input.workflowIds) {
    const placeholders = input.workflowIds.map(() => `$${index++}`)
    whereClauses.push(`workflow_id IN (${placeholders.join(", ")})`)
    params.push(...input.workflowIds)
  }

  if (input.excludeWorkflowIds && input.excludeWorkflowIds.length > 0) {
    whereClauses.push(`workflow_id <> ALL($${index++}::text[])`)
    params.push([...input.excludeWorkflowIds])
  }

  appendRunListFilters(whereClauses, params, index, input)

  return { whereClauses, params }
}

export class PgWorkflowChildRunStorage implements WorkflowChildRunStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async queue(input: QueueWorkflowChildRunsInput): Promise<readonly WorkflowRunRecord[]> {
    return runPgTransaction(
      this.sql,
      async (tx) => {
        // The children it replaces, the node, then the run, as every writer of them: a child's end
        // and its retry take the child before its parent's node. The node's counters, then the
        // parent's token, held until the children commit, so a cancel waits for them, then ends them.
        const replaced = replacedChildIds(input)
        if (replaced.length > 0) {
          await tx`
            SELECT 1 FROM workflow_runs
            WHERE project_id = ${input.projectId} AND id = ANY(${replaced}::text[])
            ORDER BY id
            FOR UPDATE
          `
        }
        await tx`
          SELECT 1 FROM workflow_node_runs
          WHERE project_id = ${input.projectId} AND id = ${input.parentNodeRunId}
          FOR UPDATE
        `
        const [parent] = await tx<WorkflowRunDatabaseRow[]>`
          SELECT * FROM workflow_runs
          WHERE project_id = ${input.projectId} AND id = ${input.parentRunId}
          FOR UPDATE
        `
        assertQueuesChildren(parent ? rowToWorkflowRunRecord(parent) : null, input)
        await assertChildExecutions(tx, input)
        await detachReplacedChildren(tx, input)

        const queuedAt = input.queuedAt ?? new Date()
        const rows = input.runs.map((run, position) => ({
          position,
          id: run.id,
          execution_id: run.executionId,
          workflow_id: run.workflowId,
          input: run.input,
          simulate: run.simulate ?? null,
          concurrency_key: run.concurrencyKey ?? null,
          item_index: run.itemIndex ?? null,
        }))

        try {
          // One statement for the batch, the rows in the order they were given.
          await tx`
            INSERT INTO workflow_runs (
              project_id, id, execution_id, workflow_id, status, input, simulate, queued_at,
              started_at, attempt, concurrency_key, parent_run_id, parent_node_run_id, item_index,
              sibling_limit
            )
            SELECT
              ${input.projectId}, child.id, child.execution_id, child.workflow_id, 'queued',
              child.input, child.simulate, ${queuedAt}, ${queuedAt}, 0, child.concurrency_key,
              ${input.parentRunId}, ${input.parentNodeRunId}, child.item_index,
              ${input.siblingLimit ?? null}::integer
            FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS child (
              position INTEGER, id TEXT, execution_id TEXT, workflow_id TEXT, input JSONB,
              simulate JSONB, concurrency_key TEXT, item_index INTEGER
            )
            ORDER BY child.position
          `
        } catch (error) {
          if (!isUniqueViolation(error)) throw error

          throw new WorkflowRunError(
            `[SixbPg] A child of workflow run '${input.parentRunId}' is already queued for project '${input.projectId}'.`
          )
        }

        await tx`
          UPDATE workflow_node_runs SET children_active = children_active + ${input.runs.length}
          WHERE project_id = ${input.projectId} AND id = ${input.parentNodeRunId}
        `
        if (input.siblingLimit !== undefined) {
          await admitChildren(
            tx,
            input.projectId,
            input.parentNodeRunId,
            input.siblingLimit,
            queuedAt
          )
        }

        const queued = await tx<WorkflowRunDatabaseRow[]>`
          SELECT * FROM workflow_runs
          WHERE project_id = ${input.projectId} AND id = ANY(${input.runs.map((run) => run.id)}::text[])
        `
        const byId = new Map(queued.map((row) => [row.id, rowToWorkflowRunRecord(row)]))
        return input.runs.flatMap((run) => byId.get(run.id) ?? [])
      },
      { isolation: "readCommitted" }
    )
  }

  /** Reads `idx_workflow_runs_project_parent_node`, statuses only. */
  async count(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
  }): Promise<WorkflowChildRunCounts> {
    const rows = await this.sql<{ status: WorkflowRunRecord["status"]; count: number | string }[]>`
      SELECT status, count(*) AS count FROM workflow_runs
      WHERE project_id = ${params.projectId} AND parent_node_run_id = ${params.parentNodeRunId}
      GROUP BY status
    `

    return countWorkflowChildren(
      rows.map((row) => ({ status: row.status, count: Number(row.count) }))
    )
  }

  async admitted(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
    readonly admittedAt: Date
  }): Promise<readonly WorkflowRunRecord[]> {
    const rows = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT * FROM workflow_runs
      WHERE project_id = ${params.projectId}
        AND parent_node_run_id = ${params.parentNodeRunId}
        AND status = 'queued'
        AND admitted_at = ${params.admittedAt}
      ORDER BY item_index
    `

    return rows.map(rowToWorkflowRunRecord)
  }

  async cancelQueued(
    input: CancelQueuedWorkflowChildRunsInput
  ): Promise<readonly WorkflowRunRecord[]> {
    return runPgTransaction(
      this.sql,
      async (tx) => {
        const cancelledAt = input.cancelledAt ?? new Date()
        const error =
          input.error === undefined
            ? null
            : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)

        // Materialized, so the limit holds: a subquery the planner may run again could pick more.
        // A queued run has no nodes: its row is all there is to end.
        const cancelled = await tx<WorkflowRunDatabaseRow[]>`
          WITH queued AS MATERIALIZED (
            SELECT id FROM workflow_runs
            WHERE project_id = ${input.projectId}
              AND parent_run_id = ${input.parentRunId}
              AND status = 'queued'
            ORDER BY item_index
            LIMIT ${input.limit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE workflow_runs AS run
          SET status = 'cancelled', finished_at = ${cancelledAt}, output = NULL,
            error = ${error}::text::jsonb
          FROM queued
          WHERE run.project_id = ${input.projectId} AND run.id = queued.id
            AND run.status = 'queued'
          RETURNING run.*
        `

        const byNode = new Map<string, WorkflowRunDatabaseRow[]>()
        for (const row of cancelled) {
          if (row.parent_node_run_id === null) continue
          byNode.set(row.parent_node_run_id, [...(byNode.get(row.parent_node_run_id) ?? []), row])
        }
        for (const rows of byNode.values()) await settleEndedChildren(tx, rows, cancelledAt)

        return cancelled
          .map(rowToWorkflowRunRecord)
          .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
      },
      { isolation: "readCommitted" }
    )
  }

  async listOrphaned(params: {
    readonly projectId: string
    readonly limit: number
  }): Promise<readonly WorkflowRunRecord[]> {
    const rows = await this.sql<WorkflowRunDatabaseRow[]>`
      SELECT child.* FROM workflow_runs AS child
      LEFT JOIN workflow_runs AS parent
        ON parent.project_id = child.project_id AND parent.id = child.parent_run_id
      WHERE child.project_id = ${params.projectId}
        AND child.parent_run_id IS NOT NULL
        AND child.status IN ('queued', 'running', 'waiting')
        AND (parent.id IS NULL OR parent.status NOT IN ('queued', 'running', 'waiting'))
      LIMIT ${params.limit}
    `

    return rows.map(rowToWorkflowRunRecord)
  }
}

export class PgWorkflowDefinitionStorage implements WorkflowDefinitionStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async register(input: RegisterWorkflowDefinitionsInput): Promise<void> {
    if (input.definitions.length === 0) return

    const registeredAt = input.registeredAt ?? new Date()
    const rows = input.definitions.map((definition) => ({
      project_id: input.projectId,
      hash: definition.hash,
      workflow_id: definition.workflowId,
      shape: definition.shape,
      registered_at: registeredAt,
    }))

    // One statement for every shape: a known shape keeps it, and only moves its last registration.
    await this.sql`
      INSERT INTO workflow_definitions (
        project_id, hash, workflow_id, shape, registered_at, last_registered_at
      )
      SELECT project_id, hash, workflow_id, shape, registered_at, registered_at
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS registered (
        project_id TEXT, hash TEXT, workflow_id TEXT, shape JSONB, registered_at TIMESTAMPTZ
      )
      ON CONFLICT (project_id, hash) DO UPDATE
        SET last_registered_at = EXCLUDED.last_registered_at
        WHERE workflow_definitions.last_registered_at < EXCLUDED.last_registered_at
    `
  }

  async get(params: {
    readonly projectId: string
    readonly hash: string
  }): Promise<WorkflowDefinitionRecord | null> {
    const [row] = await this.sql<WorkflowDefinitionDatabaseRow[]>`
      SELECT * FROM workflow_definitions
      WHERE project_id = ${params.projectId} AND hash = ${params.hash}
    `

    return row
      ? {
          projectId: row.project_id,
          hash: row.hash,
          workflowId: row.workflow_id,
          shape: parseJson(row.shape),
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
  shape: WorkflowShape | string
  registered_at: Date | string
  last_registered_at: Date | string
}

export class PgWorkflowRunJoinStorage implements WorkflowRunJoinStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async record(input: RecordWorkflowRunJoinInput): Promise<WorkflowRunJoinRecord> {
    try {
      const [row] = await this.sql<WorkflowRunJoinDatabaseRow[]>`
        INSERT INTO workflow_run_joins (
          project_id, run_id, workflow_id, joined_run_id, input, requested_by, source,
          correlation_id, joined_at
        ) VALUES (
          ${input.projectId},
          ${input.runId},
          ${input.workflowId},
          ${input.joinedRunId},
          ${serializeRecord(input.input)}::text::jsonb,
          ${input.requestedBy === undefined ? null : JSON.stringify(input.requestedBy)}::text::jsonb,
          ${JSON.stringify(input.source)}::text::jsonb,
          ${input.correlationId},
          ${input.joinedAt ?? new Date()}
        )
        RETURNING *
      `

      return rowToWorkflowRunJoinRecord(row)
    } catch (error) {
      if (!isUniqueViolation(error)) throw error

      throw new WorkflowRunError(
        `[SixbPg] Workflow run '${input.runId}' already joined another run in project '${input.projectId}'.`
      )
    }
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<WorkflowRunJoinRecord | null> {
    const [row] = await this.sql<WorkflowRunJoinDatabaseRow[]>`
      SELECT * FROM workflow_run_joins
      WHERE project_id = ${params.projectId} AND run_id = ${params.runId}
    `

    return row ? rowToWorkflowRunJoinRecord(row) : null
  }
}

interface WorkflowRunJoinDatabaseRow {
  project_id: string
  run_id: string
  workflow_id: string
  joined_run_id: string
  input: WorkflowIOSnapshot | string
  requested_by: WorkflowRunJoinRecord["requestedBy"] | string | null
  source: WorkflowRunJoinRecord["source"] | string
  correlation_id: string
  joined_at: Date | string
}

function rowToWorkflowRunJoinRecord(row: WorkflowRunJoinDatabaseRow): WorkflowRunJoinRecord {
  return {
    projectId: row.project_id,
    runId: row.run_id,
    workflowId: row.workflow_id,
    joinedRunId: row.joined_run_id,
    input: parseRecord(row.input),
    ...(row.requested_by === null ? {} : { requestedBy: parseJson(row.requested_by) }),
    source: parseJson(row.source),
    correlationId: row.correlation_id,
    joinedAt: new Date(row.joined_at),
  }
}

export class PgWorkflowAgentNodeRunStorage implements WorkflowAgentNodeRunStorage {
  constructor(
    private readonly sql: PgStoreClient,
    private readonly executions: ExecutionStorage,
    /** Where renewals run: a connection of their own, so they never wait behind work. */
    private readonly leases: PgStoreClient = sql
  ) {}

  async create(input: CreateWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    const [parent] = await this.sql<{ execution_id: string }[]>`
      SELECT workflow_runs.execution_id
      FROM workflow_node_runs
      JOIN workflow_runs
        ON workflow_runs.project_id = workflow_node_runs.project_id
        AND workflow_runs.id = workflow_node_runs.workflow_run_id
      WHERE workflow_node_runs.project_id = ${input.projectId}
        AND workflow_node_runs.id = ${input.nodeRunId}
        AND workflow_node_runs.node_type = ${"agent"}
    `
    if (!parent) {
      throw new WorkflowRunError(
        `[SixbPg] Agent workflow node run '${input.nodeRunId}' was not found.`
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
      const [row] = await this.sql<WorkflowAgentNodeRunDatabaseRow[]>`
        INSERT INTO workflow_agent_node_runs (
          project_id, node_run_id, execution_id, actor_id, status, prompt, attempt, created_at
        ) VALUES (
          ${input.projectId}, ${input.nodeRunId}, ${input.executionId}, ${input.actorId},
          ${"queued"}, ${input.prompt}, ${0}, ${input.createdAt ?? new Date()}
        ) RETURNING *
      `
      return rowToWorkflowAgentNodeRunRecord(row)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new WorkflowRunError(
          `[SixbPg] Agent execution already exists for workflow node run '${input.nodeRunId}'.`
        )
      }
      throw error
    }
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<WorkflowAgentNodeRunRecord> | null> {
    const claim = async (tx: SQLClient): Promise<TakenRun<WorkflowAgentNodeRunRecord> | null> => {
      const [ready] = await tx<
        (WorkflowAgentNodeRunDatabaseRow & { readonly claimed_at: Date | string })[]
      >`
        SELECT *, clock_timestamp() AS claimed_at FROM workflow_agent_node_runs
        WHERE project_id = ${input.projectId}
          AND status IN ('queued', 'running')
          AND (available_at IS NULL OR available_at <= now())
          AND (status = 'queued' OR execution_lease_expires_at <= now())
        ORDER BY created_at, node_run_id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `
      if (!ready) return null

      const now = new Date(ready.claimed_at)
      const execution = newRunExecution(now)
      const [taken] = await tx<WorkflowAgentNodeRunDatabaseRow[]>`
        UPDATE workflow_agent_node_runs SET
          status = ${"running"},
          attempt = attempt + 1,
          execution_token = ${execution.token},
          execution_lease_expires_at = ${execution.leaseExpiresAt},
          available_at = NULL,
          started_at = COALESCE(started_at, ${now})
        WHERE project_id = ${ready.project_id} AND node_run_id = ${ready.node_run_id}
        RETURNING *
      `
      return {
        outcome: ready.status === "queued" ? "started" : "resumed",
        run: rowToWorkflowAgentNodeRunRecord(taken),
      }
    }

    return runPgTransaction(this.sql, claim, { work: "short" })
  }

  async renew(input: RenewWorkflowAgentNodeRunInput): Promise<boolean> {
    const rows = await renewPgLease(
      this.leases,
      (sql) => sql`
      UPDATE workflow_agent_node_runs
      SET execution_lease_expires_at = now() + ${RUN_LEASE_MS} * interval '1 millisecond'
      WHERE project_id = ${input.projectId} AND node_run_id = ${input.nodeRunId}
        AND status = 'running' AND execution_token = ${input.executionToken}
        AND execution_lease_expires_at > clock_timestamp()
      RETURNING node_run_id
    `
    )
    return rows.length > 0
  }

  async handBack(input: HandBackWorkflowAgentNodeRunInput): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workflow_agent_node_runs
      SET execution_lease_expires_at = now(),
        available_at = now() + ${input.retryAfterMs ?? 0} * interval '1 millisecond',
        attempt = attempt - ${input.spentAttempt ? 0 : 1}
      WHERE project_id = ${input.projectId} AND node_run_id = ${input.nodeRunId}
        AND status = 'running' AND execution_token = ${input.executionToken}
      RETURNING node_run_id
    `
    return rows.length > 0
  }

  async finish(input: FinishWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const row = await lockWorkflowAgentNodeRun(tx, input.projectId, input.nodeRunId, "running")
      assertWorkflowAgentNodeOwnership(row, input.executionToken)
      const [updated] = await tx<WorkflowAgentNodeRunDatabaseRow[]>`
        UPDATE workflow_agent_node_runs SET
          status = ${input.status},
          model_id = COALESCE(${input.modelId ?? null}, model_id),
          finish_reason = ${input.finishReason ?? null},
          trace = ${input.trace ? JSON.stringify(input.trace) : null}::text::jsonb,
          diagnostics = ${input.diagnostics ? JSON.stringify(input.diagnostics) : null}::text::jsonb,
          error = ${input.status === "succeeded" || input.error === undefined ? null : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES)}::text::jsonb,
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          available_at = NULL,
          completed_at = ${input.completedAt ?? new Date()}
        WHERE project_id = ${input.projectId} AND node_run_id = ${input.nodeRunId}
        RETURNING *
      `
      return rowToWorkflowAgentNodeRunRecord(updated)
    })
  }

  async cancel(input: CancelWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const [row] = await tx<WorkflowAgentNodeRunDatabaseRow[]>`
        SELECT * FROM workflow_agent_node_runs
        WHERE project_id = ${input.projectId} AND node_run_id = ${input.nodeRunId}
        FOR UPDATE
      `
      if (!row) {
        throw new WorkflowRunError(
          `[SixbPg] Agent workflow node run '${input.nodeRunId}' not found.`
        )
      }
      // One that ended meanwhile, by its own finish or another cancel, stays as it ended.
      if (row.status !== "queued" && row.status !== "running") {
        return rowToWorkflowAgentNodeRunRecord(row)
      }
      const [updated] = await tx<WorkflowAgentNodeRunDatabaseRow[]>`
        UPDATE workflow_agent_node_runs SET
          status = ${"cancelled"},
          error = ${input.error === undefined ? null : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES)}::text::jsonb,
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          available_at = NULL,
          completed_at = ${input.completedAt ?? new Date()}
        WHERE project_id = ${input.projectId} AND node_run_id = ${input.nodeRunId}
        RETURNING *
      `
      return rowToWorkflowAgentNodeRunRecord(updated)
    })
  }

  async getByNodeRunId(params: {
    projectId: string
    nodeRunId: string
  }): Promise<WorkflowAgentNodeRunRecord | null> {
    const [row] = await this.sql<WorkflowAgentNodeRunDatabaseRow[]>`
      SELECT * FROM workflow_agent_node_runs
      WHERE project_id = ${params.projectId} AND node_run_id = ${params.nodeRunId}
    `
    return row ? rowToWorkflowAgentNodeRunRecord(row) : null
  }

  async list(input: ListWorkflowAgentNodeRunsInput): Promise<ListWorkflowAgentNodeRunsResult> {
    if (hasEmptyStatuses(input)) return { runs: [], total: 0, hasMore: false }
    const whereClauses = ["project_id = $1"]
    const params: SqlParameter[] = [input.projectId]
    let index = 2
    if (input.actorId) {
      whereClauses.push(`actor_id = $${index++}`)
      params.push(input.actorId)
    }
    index = appendRunListFilters(whereClauses, params, index, input)
    const result = await queryRunList<WorkflowAgentNodeRunDatabaseRow>({
      sql: this.sql,
      tableName: "workflow_agent_node_runs",
      whereClauses,
      params,
      nextIndex: index,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })
    return { ...result, runs: result.rows.map(rowToWorkflowAgentNodeRunRecord) }
  }
}

export class PgWorkflowNodeRunStorage implements WorkflowNodeRunStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async start(input: StartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")
    const startedAt = input.startedAt ?? new Date()

    return runPgTransaction(this.sql, async (tx) => {
      const [workflowRun] = await tx<WorkflowRunDatabaseRow[]>`
        SELECT * FROM workflow_runs
        WHERE project_id = ${input.projectId} AND id = ${input.workflowRunId}
        FOR UPDATE
      `

      if (!workflowRun) {
        throw new WorkflowRunError(
          `[SixbPg] Workflow run '${input.workflowRunId}' not found for project '${input.projectId}'.`
        )
      }

      if (workflowRun.status !== "running") {
        throw new WorkflowRunError(
          `[SixbPg] Workflow run '${input.workflowRunId}' for project '${input.projectId}' must be running.`
        )
      }
      await assertWorkflowRunExecutionOwnership(tx, workflowRun, input.executionToken)

      if (workflowRun.workflow_id !== input.workflowId) {
        throw new WorkflowRunError(
          `[SixbPg] Workflow node run '${input.id}' workflow '${input.workflowId}' does not match workflow run '${input.workflowRunId}' workflow '${workflowRun.workflow_id}'.`
        )
      }

      try {
        // One statement: the run is locked above, so moving its current node costs no round trip.
        const [row] = await tx<WorkflowNodeRunDatabaseRow[]>`
          WITH current_node AS (
            UPDATE workflow_runs SET current_node_index = ${input.nodeIndex}
            WHERE project_id = ${input.projectId} AND id = ${input.workflowRunId}
          )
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
          ) VALUES (
            ${input.projectId},
            ${input.id},
            ${input.workflowRunId},
            ${input.workflowId},
            ${input.nodeIndex},
            ${input.nodeType},
            ${input.nodeId},
            ${input.nodeKey},
            ${input.status ?? "running"},
            ${serializeRecord(input.input)}::text::jsonb,
            ${startedAt},
            ${input.status === "skipped" ? startedAt : null}
          )
          RETURNING *
        `

        return rowToWorkflowNodeRunRecord(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new WorkflowRunError(
            `[SixbPg] Workflow node run '${input.id}' already exists for project '${input.projectId}'.`
          )
        }

        throw error
      }
    })
  }

  async finish(input: FinishWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existing = await lockWorkflowNodeRun(tx, input.projectId, input.id)
      await assertWorkflowNodeParentExecutionOwnership(tx, existing, input.executionToken)

      if (existing.status !== "running" && existing.status !== "waiting") {
        throw new WorkflowRunError(
          `[SixbPg] Workflow node run '${input.id}' for project '${input.projectId}' is already terminal.`
        )
      }

      const earlierErrors = serializeEarlierErrors(existing)

      const [updated] =
        input.status === "succeeded"
          ? await tx<WorkflowNodeRunDatabaseRow[]>`
              UPDATE workflow_node_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output = ${input.output ? serializeRecord(input.output) : null}::text::jsonb,
                error = ${null},
                earlier_errors = ${earlierErrors}::text::jsonb
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `
          : await tx<WorkflowNodeRunDatabaseRow[]>`
              UPDATE workflow_node_runs
              SET
                status = ${input.status},
                finished_at = ${input.finishedAt ?? new Date()},
                output = ${null},
                error = ${input.error === undefined ? null : serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)}::text::jsonb,
                earlier_errors = ${earlierErrors}::text::jsonb
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              RETURNING *
            `

      return rowToWorkflowNodeRunRecord(updated)
    })
  }

  async retry(input: RetryWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existing = await lockWorkflowNodeRun(tx, input.projectId, input.id)
      await assertWorkflowNodeParentRunning(tx, existing, input.executionToken)

      if (existing.status !== "running") {
        throw new WorkflowRunError(
          `[SixbPg] Workflow node run '${input.id}' for project '${input.projectId}' must be running to try again.`
        )
      }

      const [updated] = await tx<WorkflowNodeRunDatabaseRow[]>`
        UPDATE workflow_node_runs
        SET
          attempt = attempt + 1,
          error = ${serializeSixbFailure(input.error, WORKFLOW_RUN_FAILURE_CODES)}::text::jsonb,
          earlier_errors = ${serializeEarlierErrors(existing)}::text::jsonb
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

      return rowToWorkflowNodeRunRecord(updated)
    })
  }

  async restart(input: RestartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existing = await lockWorkflowNodeRun(tx, input.projectId, input.id)
      await assertWorkflowNodeParentRunning(tx, existing, input.executionToken)

      const [updated] = await tx<WorkflowNodeRunDatabaseRow[]>`
        UPDATE workflow_node_runs
        SET
          status = ${"running"},
          input = ${serializeRecord(input.input)}::text::jsonb,
          started_at = ${input.startedAt ?? new Date()},
          finished_at = ${null},
          output = ${null},
          attempt = attempt + 1,
          restart_attempt = attempt + 1,
          restart_requested_at = ${null}
        WHERE project_id = ${input.projectId}
          AND id = ${input.id}
          AND status IN ('failed', 'cancelled')
          AND restart_requested_at IS NOT NULL
        RETURNING *
      `
      if (!updated) {
        throw new WorkflowRunError(
          `[SixbPg] Workflow node run '${input.id}' for project '${input.projectId}' restarts only once a retry of its run asked for it (it is ${existing.status}).`
        )
      }

      return rowToWorkflowNodeRunRecord(updated)
    })
  }

  async resume(input: ResumeWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existing = await lockWorkflowNodeRun(tx, input.projectId, input.id)
      await assertWorkflowNodeParentRunning(tx, existing, input.executionToken)

      if (existing.status !== "waiting") {
        throw new WorkflowRunError(
          `[SixbPg] Workflow node run '${input.id}' for project '${input.projectId}' must be waiting to resume.`
        )
      }

      const [updated] = await tx<WorkflowNodeRunDatabaseRow[]>`
        UPDATE workflow_node_runs
        SET status = ${"running"}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

      return rowToWorkflowNodeRunRecord(updated)
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowNodeRunRecord | null> {
    const [row] = await this.sql<WorkflowNodeRunDatabaseRow[]>`
      SELECT * FROM workflow_node_runs
      WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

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

    const whereClauses = ["project_id = $1"]
    const params: SqlParameter[] = [input.projectId]
    let index = 2

    if (input.workflowRunId) {
      whereClauses.push(`workflow_run_id = $${index++}`)
      params.push(input.workflowRunId)
    }

    if (input.workflowId) {
      whereClauses.push(`workflow_id = $${index++}`)
      params.push(input.workflowId)
    }

    if (input.nodeType) {
      whereClauses.push(`node_type = $${index++}`)
      params.push(input.nodeType)
    }

    if (input.nodeId) {
      whereClauses.push(`node_id = $${index++}`)
      params.push(input.nodeId)
    }

    if (input.nodeKey) {
      whereClauses.push(`node_key = $${index++}`)
      params.push(input.nodeKey)
    }

    index = appendRunListFilters(whereClauses, params, index, input)

    const { rows, total, hasMore } = await queryRunList<WorkflowNodeRunDatabaseRow>({
      sql: this.sql,
      tableName: "workflow_node_runs",
      whereClauses,
      params,
      nextIndex: index,
      order: input.order,
      ...(input.workflowRunId
        ? { orderColumn: "node_index" as const, work: "short" as const }
        : {}),
      limit: input.limit,
      offset: input.offset,
    })
    const nodes = rows.map(rowToWorkflowNodeRunRecord)

    return {
      nodes,
      hasMore,
      total,
    }
  }
}

function serializeRecord(value: WorkflowIOSnapshot): string {
  return JSON.stringify(value)
}

function parseRecord(value: WorkflowIOSnapshot | string): WorkflowIOSnapshot {
  return typeof value === "string" ? (JSON.parse(value) as WorkflowIOSnapshot) : value
}

function parseSimulation(value: WorkflowRunSimulation | string): WorkflowRunSimulation {
  return typeof value === "string" ? (JSON.parse(value) as WorkflowRunSimulation) : value
}

async function insertQueuedRun(
  sql: PgStoreClient,
  input: QueueWorkflowRunInput,
  queuedAt: Date
): Promise<WorkflowRunRecord> {
  try {
    const [row] = await sql<WorkflowRunDatabaseRow[]>`
      INSERT INTO workflow_runs (
        project_id,
        id,
        execution_id,
        workflow_id,
        status,
        input,
        simulate,
        queued_at,
        started_at,
        attempt,
        concurrency_key
      ) VALUES (
        ${input.projectId},
        ${input.id},
        ${input.executionId},
        ${input.workflowId},
        ${"queued"},
        ${serializeRecord(input.input)}::text::jsonb,
        ${input.simulate === undefined ? null : JSON.stringify(input.simulate)}::text::jsonb,
        ${queuedAt},
        ${queuedAt},
        ${0},
        ${input.concurrencyKey ?? null}
      )
      RETURNING *
    `

    return rowToWorkflowRunRecord(row)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkflowRunError(
        `[SixbPg] Workflow run '${input.id}' or execution '${input.executionId}' is already linked for project '${input.projectId}'.`
      )
    }

    throw error
  }
}

/**
 * When the last queued run of each key was queued. For each key, it steps back in
 * `idx_workflow_runs_project_concurrency_key` from where a run queued after all the others would
 * be, and keeps the run it lands on if it is one of the key's.
 *
 * No other index is in that order, so PostgreSQL takes this one, whatever it knows of the table:
 * asked for the last of a key's queued runs, it reads the project's whole queue for each key until
 * the first `ANALYZE`. The project is in the comparison for the same reason: as a condition of its
 * own, it makes the other indexes look as good. Planned each time (`unsafe`), or it would keep a
 * plan made while the table was almost empty.
 */
const LAST_QUEUED_OF_KEYS = `
  SELECT key.workflow_id, key.concurrency_key, nearest.queued_at AS last
  FROM (
    SELECT DISTINCT workflow_id, concurrency_key
    FROM unnest($2::text[], $3::text[]) AS asked (workflow_id, concurrency_key)
  ) AS key
  CROSS JOIN LATERAL (
    SELECT project_id, workflow_id, concurrency_key, status, queued_at
    FROM workflow_runs
    WHERE concurrency_key IS NOT NULL
      AND status IN ('queued', 'running', 'waiting')
      AND (project_id, workflow_id, concurrency_key, status, queued_at)
        <= ($1, key.workflow_id, key.concurrency_key, 'queued', 'infinity')
    ORDER BY project_id DESC, workflow_id DESC, concurrency_key DESC, status DESC, queued_at DESC
    LIMIT 1
  ) AS nearest
  WHERE nearest.project_id = $1
    AND nearest.workflow_id = key.workflow_id
    AND nearest.concurrency_key = key.concurrency_key
    AND nearest.status = 'queued'`

/**
 * When each of these runs is queued, in the order given: at the time it names, or after every run
 * its key has queued. The keys stay locked until the transaction ends, so whoever queues a run of
 * one of them next reads these, and a key's runs line up as they commit.
 */
async function queueTimes(
  tx: PgStoreClient,
  projectId: string,
  runs: readonly Pick<QueueWorkflowRunInput, "workflowId" | "concurrencyKey" | "queuedAt">[]
): Promise<readonly Date[]> {
  const keyOf = (run: (typeof runs)[number]) => JSON.stringify([run.workflowId, run.concurrencyKey])

  const keyed = runs.flatMap(({ workflowId, concurrencyKey, queuedAt }) =>
    queuedAt || concurrencyKey === undefined ? [] : [{ projectId, workflowId, concurrencyKey }]
  )
  const last = new Map<string, Date>()

  if (keyed.length > 0) {
    await lockConcurrencyKeys(tx, keyed)

    // A statement of its own: it must see what the lock waited for.
    const queued = await tx.unsafe<{ workflow_id: string; concurrency_key: string; last: Date }[]>(
      LAST_QUEUED_OF_KEYS,
      [projectId, keyed.map((key) => key.workflowId), keyed.map((key) => key.concurrencyKey)]
    )
    for (const row of queued) {
      const key = { workflowId: row.workflow_id, concurrencyKey: row.concurrency_key }
      last.set(keyOf(key), new Date(row.last))
    }
  }

  return runs.map((run) => {
    if (run.queuedAt) return run.queuedAt
    if (run.concurrencyKey === undefined) return new Date()

    const queuedAt = queuedAfter(last.get(keyOf(run)))
    last.set(keyOf(run), queuedAt)
    return queuedAt
  })
}

/**
 * One lock per key of a workflow: what a claim of its runs, a request joining one, and a run queued
 * behind the others take.
 */
async function lockConcurrencyKeys(
  tx: PgStoreClient,
  keys: readonly WorkflowConcurrencyKeyInput[]
): Promise<void> {
  await lockAdvisoryKeys(
    tx,
    keys.map(
      (key) =>
        `workflow-runs:${JSON.stringify([key.projectId, key.workflowId, key.concurrencyKey])}`
    )
  )
}

async function readStoreNow(tx: PgStoreClient): Promise<Date> {
  const [row] = await tx<{ now: Date | string }[]>`SELECT now() AS now`
  return new Date(row?.now ?? Date.now())
}

/** How many ready runs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

/**
 * Decides a claim of a run this transaction holds, and writes it: the runs ahead of a queued run in
 * its key are read under the key's lock, and a queued child's parent under a share lock.
 */
async function claimLockedWorkflowRun(
  tx: PgStoreClient,
  existing: WorkflowRunRecord,
  input: WorkflowRunClaimInput
): Promise<TakenRun<WorkflowRunRecord> | null> {
  const limit = workflowRunConcurrencyLimit(existing, input)
  const ahead = limit === undefined ? [] : await readRunsAhead(tx, existing, limit)

  // A child starts only while its parent is active: one read, by primary key. An admitted child
  // shares the parent's row until it starts, so a cancel that ends the parent waits, and no child
  // starts after its parent ended. One not admitted never starts here.
  const parent =
    existing.status === "queued" && existing.parentRunId !== undefined
      ? await readParentStatus(tx, existing.projectId, existing.parentRunId, isInLine(existing))
      : undefined

  const plan = planWorkflowRunClaim(existing, input, ahead, parent)
  if (!plan.take) return null

  return takePgRun(tx, WORKFLOW_RUNS, input, plan, { definition_hash: plan.definitionHash })
}

/**
 * The runs of a queued run's key that come before it, under the key's lock: in progress first,
 * then queued before it, at most `limit`. Two runs of a key claimed at once would each see the
 * other still queued; the lock makes the second see the first.
 */
async function readRunsAhead(
  tx: PgStoreClient,
  run: WorkflowRunRecord,
  limit: number
): Promise<readonly WorkflowRunRecord[]> {
  const { concurrencyKey } = run
  if (concurrencyKey === undefined) return []

  await lockConcurrencyKeys(tx, [{ ...run, concurrencyKey }])

  // Two reads, each from an index of its own. As one, with a condition on either status, PostgreSQL
  // reads the workflow's runs to find the key's.
  const rows = await tx<WorkflowRunDatabaseRow[]>`
    (
      SELECT * FROM workflow_runs
      WHERE project_id = ${run.projectId}
        AND workflow_id = ${run.workflowId}
        AND concurrency_key = ${concurrencyKey}
        AND id <> ${run.id}
        AND status IN ('running', 'waiting')
      ORDER BY queued_at, COALESCE(item_index, 0), id
      LIMIT ${limit}
    )
    UNION ALL
    (
      SELECT * FROM workflow_runs
      WHERE project_id = ${run.projectId}
        AND workflow_id = ${run.workflowId}
        AND concurrency_key = ${concurrencyKey}
        AND status = 'queued'
        AND (sibling_limit IS NULL OR admitted_at IS NOT NULL)
        AND queued_at <= ${run.queuedAt ?? run.startedAt}
        AND (queued_at, COALESCE(item_index, 0), id)
          < (${run.queuedAt ?? run.startedAt}, ${run.itemIndex ?? 0}::integer, ${run.id})
      ORDER BY queued_at, COALESCE(item_index, 0), id
      LIMIT ${limit}
    )
    LIMIT ${limit}
  `

  return rows.map(rowToWorkflowRunRecord)
}

/**
 * What `lostWorkflowRunCandidate` needs of a queued run's key, under the key's lock: the runs ahead
 * of it, one past its limit, and the latest end of a run of its key.
 */
async function readLostKey(
  tx: PgStoreClient,
  run: WorkflowRunRecord,
  input: Pick<CancelLostWorkflowRunInput, "concurrencyLimits">
): Promise<Parameters<typeof lostWorkflowRunCandidate>[1]> {
  const { concurrencyKey } = run
  if (run.status !== "queued" || concurrencyKey === undefined || !isInLine(run)) return undefined

  const limit = input.concurrencyLimits?.get(run.workflowId) ?? 1
  const ahead = await readRunsAhead(tx, run, limit + 1)
  const [ended] = await tx<{ last_end: Date | string | null }[]>`
    SELECT max(finished_at) AS last_end FROM workflow_runs
    WHERE project_id = ${run.projectId}
      AND workflow_id = ${run.workflowId}
      AND concurrency_key = ${concurrencyKey}
      AND finished_at IS NOT NULL
  `

  return {
    limit,
    ahead,
    ...(ended?.last_end ? { lastEnd: new Date(ended.last_end) } : {}),
  }
}

function rowToWorkflowRunRecord(row: WorkflowRunDatabaseRow): WorkflowRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    executionId: row.execution_id,
    workflowId: row.workflow_id,
    status: row.status,
    input: parseRecord(row.input),
    ...(row.simulate == null ? {} : { simulate: parseSimulation(row.simulate) }),
    output: row.output ? parseRecord(row.output) : undefined,
    queuedAt: row.queued_at ? new Date(row.queued_at) : undefined,
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES),
    ...pgRunExecutionFields(row),
    ...(row.available_at ? { availableAt: new Date(row.available_at) } : {}),
    ...rowToWorkflowRunWait(row),
    ...(row.definition_hash === null ? {} : { definitionHash: row.definition_hash }),
    ...(row.current_node_index === null
      ? {}
      : { currentNodeIndex: Number(row.current_node_index) }),
    ...(row.concurrency_key === null ? {} : { concurrencyKey: row.concurrency_key }),
    ...(row.parent_run_id === null ? {} : { parentRunId: row.parent_run_id }),
    ...(row.parent_node_run_id === null ? {} : { parentNodeRunId: row.parent_node_run_id }),
    ...(row.item_index === null ? {} : { itemIndex: Number(row.item_index) }),
    ...(row.sibling_limit === null ? {} : { siblingLimit: Number(row.sibling_limit) }),
    ...(row.admitted_at === null ? {} : { admittedAt: new Date(row.admitted_at) }),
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

async function lockWorkflowRun(
  tx: PgStoreClient,
  projectId: string,
  id: string
): Promise<WorkflowRunDatabaseRow> {
  const [row] = await tx<WorkflowRunDatabaseRow[]>`
    SELECT * FROM workflow_runs
    WHERE project_id = ${projectId} AND id = ${id}
    FOR UPDATE
  `
  if (!row) throw WORKFLOW_RUNS.notFound(projectId, id)

  return row
}

/**
 * `wake`, on a run this transaction holds. A wake with no time is due now on the store's clock, the
 * one a claim reads it with: a waker's clock ahead of the store's would leave it not yet due.
 */
async function wakeLockedRun(
  tx: PgStoreClient,
  existing: WorkflowRunDatabaseRow,
  input: WakeWorkflowRunInput
): Promise<WokenWorkflowRun | null> {
  const wakeAt = input.wakeAt ?? (await readStoreNow(tx))
  const plan = planWake({ status: existing.status, ...keptWake(existing) }, { ...input, wakeAt })
  if (!plan) return null

  // A running run keeps the wake with no reason: it is not waiting yet.
  const reason = existing.status === "waiting" ? (existing.wait_reason ?? LEGACY_WAIT_REASON) : null
  const [run] = await tx<WorkflowRunDatabaseRow[]>`
    UPDATE workflow_runs
    SET wait_reason = ${reason}, wait_node_run_id = ${input.nodeRunId}, wake_at = ${plan.wakeAt}
    WHERE project_id = ${input.projectId} AND id = ${input.id}
    RETURNING *
  `

  return { run: rowToWorkflowRunRecord(run), earlier: plan.earlier }
}

/** A child that ended, in the transaction that ended it. */
async function settleEndedChild(tx: PgStoreClient, child: WorkflowRunDatabaseRow): Promise<void> {
  if (child.parent_node_run_id === null) return

  await settleEndedChildren(
    tx,
    [child],
    child.finished_at ? new Date(child.finished_at) : new Date()
  )
}

/**
 * Children of one node that ended, in the transaction that ended them. The node's row holds two
 * counters, its children not ended and its admitted ones not ended: taking them down under the
 * row's lock makes the next writer wait and read what this one wrote, at READ COMMITTED, and fail
 * rather than miscount at a stricter level. The children's end admits as many queued ones as it
 * frees slots for, while the parent is active, and the last child's end wakes the parent.
 */
async function settleEndedChildren(
  tx: PgStoreClient,
  children: readonly WorkflowRunDatabaseRow[],
  endedAt: Date
): Promise<void> {
  const [first] = children
  if (!first?.parent_node_run_id || !first.parent_run_id) return

  const { project_id: projectId, parent_node_run_id: nodeRunId, parent_run_id: parentRunId } = first
  const admitted = children.filter((child) => child.admitted_at !== null).length

  // A child that becomes active again, as a retried run would, takes these back up.
  const [node] = await tx<{ children_active: number; children_admitted: number }[]>`
    UPDATE workflow_node_runs
    SET children_active = children_active - ${children.length},
      children_admitted = children_admitted - ${admitted}
    WHERE project_id = ${projectId} AND id = ${nodeRunId}
    RETURNING children_active, children_admitted
  `
  if (!node) return

  const [parent] = await tx<WorkflowRunDatabaseRow[]>`
    SELECT * FROM workflow_runs WHERE project_id = ${projectId} AND id = ${parentRunId} FOR UPDATE
  `
  if (!parent || (parent.status !== "running" && parent.status !== "waiting")) return

  if (first.sibling_limit !== null) {
    await admitChildren(tx, projectId, nodeRunId, Number(first.sibling_limit), endedAt)
  }

  if (Number(node.children_active) > 0) return

  await wakeLockedRun(tx, parent, { projectId, id: parentRunId, nodeRunId })
}

/**
 * Admits a node's next queued children, in item order, as many as its limit leaves room for, at
 * `admittedAt`. The caller holds the node's row: the counter it reads is the one it writes.
 */
async function admitChildren(
  tx: PgStoreClient,
  projectId: string,
  nodeRunId: string,
  limit: number,
  admittedAt: Date
): Promise<void> {
  const [node] = await tx<{ children_admitted: number }[]>`
    SELECT children_admitted FROM workflow_node_runs
    WHERE project_id = ${projectId} AND id = ${nodeRunId}
  `
  const room = limit - Number(node?.children_admitted ?? 0)
  if (room <= 0) return

  const admitted = await tx<{ id: string }[]>`
    WITH next AS MATERIALIZED (
      SELECT id FROM workflow_runs
      WHERE project_id = ${projectId}
        AND parent_node_run_id = ${nodeRunId}
        AND status = 'queued'
        AND admitted_at IS NULL
      ORDER BY item_index
      LIMIT ${room}
      -- A queued child a cancel holds is skipped: its end admits the next one itself.
      FOR UPDATE SKIP LOCKED
    )
    UPDATE workflow_runs AS run SET admitted_at = ${admittedAt}
    FROM next
    WHERE run.project_id = ${projectId} AND run.id = next.id
    RETURNING run.id
  `
  if (admitted.length === 0) return

  await tx`
    UPDATE workflow_node_runs SET children_admitted = children_admitted + ${admitted.length}
    WHERE project_id = ${projectId} AND id = ${nodeRunId}
  `
}

/**
 * The ended children of the node a retry restarted that the batch replaces: they leave the node,
 * so its counts and its admission see only the children that replace them.
 */
async function detachReplacedChildren(
  tx: PgStoreClient,
  input: QueueWorkflowChildRunsInput
): Promise<void> {
  const replaced = replacedChildIds(input)
  if (replaced.length === 0) return

  // Locked already: a child a retry of its own took up again since the node read it stays its own.
  const retried = await tx<{ id: string }[]>`
    SELECT id FROM workflow_runs
    WHERE project_id = ${input.projectId}
      AND id = ANY(${replaced}::text[])
      AND parent_node_run_id = ${input.parentNodeRunId}
      AND status IN ('queued', 'running', 'waiting')
    ORDER BY id
  `
  if (retried.length > 0) {
    throw new WorkflowReplacedChildRetriedError({
      parentNodeRunId: input.parentNodeRunId,
      runIds: retried.map((run) => run.id),
    })
  }

  const detached = await tx<{ id: string }[]>`
    UPDATE workflow_runs SET parent_node_run_id = NULL
    WHERE project_id = ${input.projectId}
      AND id = ANY(${replaced}::text[])
      AND parent_node_run_id = ${input.parentNodeRunId}
      AND status IN ('succeeded', 'failed', 'cancelled')
    RETURNING id
  `
  if (detached.length === replaced.length) return

  throw new WorkflowRunError(
    `[SixbPg] A run a child of '${input.parentRunId}' replaces is not an ended child of node run '${input.parentNodeRunId}'.`
  )
}

function replacedChildIds(input: QueueWorkflowChildRunsInput): string[] {
  return input.runs.flatMap((run) => (run.replaces === undefined ? [] : [run.replaces]))
}

async function readParentStatus(
  tx: PgStoreClient,
  projectId: string,
  id: string,
  share: boolean
): Promise<Pick<WorkflowRunRecord, "status"> | null> {
  const [row] = share
    ? await tx<{ status: WorkflowRunRecord["status"] }[]>`
        SELECT status FROM workflow_runs WHERE project_id = ${projectId} AND id = ${id} FOR SHARE
      `
    : await tx<{ status: WorkflowRunRecord["status"] }[]>`
        SELECT status FROM workflow_runs WHERE project_id = ${projectId} AND id = ${id}
      `
  return row ?? null
}

/**
 * The executions a batch of children runs under, checked in one read: each is the trusted
 * execution of its own run, caused by another execution. Looked up one by one, as in `queueMany`.
 */
async function assertChildExecutions(
  tx: PgStoreClient,
  input: QueueWorkflowChildRunsInput
): Promise<void> {
  const rows = input.runs.map((run) => ({
    execution_id: run.executionId,
    run_id: run.id,
    workflow_id: run.workflowId,
  }))
  const [row] = await tx<{ valid: number | string }[]>`
    SELECT count(*) AS valid
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
      AS child (execution_id TEXT, run_id TEXT, workflow_id TEXT)
    CROSS JOIN LATERAL (
      SELECT 1 FROM executions AS execution
      WHERE execution.project_id = ${input.projectId}
        AND execution.id = child.execution_id
        AND execution.executor_kind = 'workflow'
        AND execution.executor_id = child.run_id
        AND execution.source_kind = 'execution'
        AND execution.authority_kind = 'trustedPrimitive'
        AND execution.authority_primitive_kind = 'workflow'
        AND execution.authority_primitive_id = child.workflow_id
      LIMIT 1
    ) AS authorizing
  `
  if (Number(row?.valid) === input.runs.length) return

  throw new WorkflowRunError(
    `[SixbPg] An execution of a child of workflow run '${input.parentRunId}' does not authorize its run.`
  )
}

function rowToWorkflowNodeRunRecord(row: WorkflowNodeRunDatabaseRow): WorkflowNodeRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workflowRunId: row.workflow_run_id,
    workflowId: row.workflow_id,
    nodeIndex: Number(row.node_index),
    nodeType: row.node_type,
    nodeId: row.node_id,
    nodeKey: row.node_key,
    status: row.status,
    input: parseRecord(row.input),
    startedAt: new Date(row.started_at),
    finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    output: row.output ? parseRecord(row.output) : undefined,
    error: row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES),
    attempt: Number(row.attempt),
    ...(row.earlier_errors === null
      ? {}
      : {
          earlierErrors: parseJson<JsonValue[]>(row.earlier_errors as JsonValue[] | string).map(
            (error) => parseSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES)
          ),
        }),
    ...(row.restart_attempt == null ? {} : { restartAttempt: Number(row.restart_attempt) }),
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
      : parseJson<JsonValue[]>(row.earlier_errors as JsonValue[] | string).map((error) =>
          parseSixbFailure(error, WORKFLOW_RUN_FAILURE_CODES)
        ),
    row.error === null ? undefined : parseSixbFailure(row.error, WORKFLOW_RUN_FAILURE_CODES)
  )

  return earlier ? JSON.stringify(earlier) : null
}

/** What a write to a node reads of it under its lock: never its input or output. */
type WorkflowNodeLockRow = Pick<
  WorkflowNodeRunDatabaseRow,
  "project_id" | "id" | "workflow_run_id" | "status" | "error" | "earlier_errors"
>

async function lockWorkflowNodeRun(
  tx: PgStoreClient,
  projectId: string,
  id: string
): Promise<WorkflowNodeLockRow> {
  const [row] = await tx<WorkflowNodeLockRow[]>`
    SELECT project_id, id, workflow_run_id, status, error, earlier_errors
    FROM workflow_node_runs
    WHERE project_id = ${projectId} AND id = ${id}
    FOR UPDATE
  `
  if (!row) {
    throw new WorkflowRunError(
      `[SixbPg] Workflow node run '${id}' not found for project '${projectId}'.`
    )
  }

  return row
}

/** A node moves between attempts only for the execution that holds its running run. */
async function assertWorkflowNodeParentRunning(
  tx: PgStoreClient,
  node: Pick<WorkflowNodeRunDatabaseRow, "project_id" | "workflow_run_id">,
  token?: string
): Promise<void> {
  const run = await lockWorkflowRun(tx, node.project_id, node.workflow_run_id)
  if (run.status !== "running") {
    throw new WorkflowRunError(
      `[SixbPg] Workflow run '${run.id}' for project '${run.project_id}' must be running.`
    )
  }
  await assertWorkflowRunExecutionOwnership(tx, run, token)
}

function assertNonNegativeInteger(value: number, fieldName: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new WorkflowRunError(`[SixbPg] Workflow run ${fieldName} must be a non-negative integer.`)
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

interface WorkflowRunDatabaseRow extends PgRunExecutionColumns {
  project_id: string
  id: string
  execution_id: string
  workflow_id: string
  status: WorkflowRunRecord["status"]
  input: WorkflowIOSnapshot | string
  /** Absent when read from a schema before migration 143. */
  simulate?: WorkflowRunSimulation | string | null
  output: WorkflowIOSnapshot | string | null
  queued_at: Date | string | null
  started_at: Date | string
  finished_at: Date | string | null
  error: JsonValue | null
  available_at: Date | string | null
  wait_reason: string | null
  wait_node_run_id: string | null
  wake_at: Date | string | null
  definition_hash: string | null
  current_node_index: number | string | null
  concurrency_key: string | null
  parent_run_id: string | null
  parent_node_run_id: string | null
  item_index: number | string | null
  sibling_limit: number | string | null
  admitted_at: Date | string | null
}

interface WorkflowNodeRunDatabaseRow {
  project_id: string
  id: string
  workflow_run_id: string
  workflow_id: string
  node_index: number | string
  node_type: WorkflowNodeRunRecord["nodeType"]
  node_id: string
  node_key: string
  status: WorkflowNodeRunRecord["status"]
  input: WorkflowIOSnapshot | string
  started_at: Date | string
  finished_at: Date | string | null
  output: WorkflowIOSnapshot | string | null
  error: JsonValue | null
  attempt: number | string
  earlier_errors: JsonValue | string | null
  restart_attempt?: number | string | null
  restart_requested_at?: Date | string | null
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
  trace: WorkflowAgentNodeRunRecord["trace"] | string | null
  diagnostics: WorkflowAgentNodeRunRecord["diagnostics"] | string | null
  error: JsonValue | null
  attempt: number | string
  execution_token: string | null
  execution_lease_expires_at: Date | string | null
  available_at: Date | string | null
  created_at: Date | string
  started_at: Date | string | null
  completed_at: Date | string | null
}

async function lockWorkflowAgentNodeRun(
  sql: PgStoreClient,
  projectId: string,
  nodeRunId: string,
  status: WorkflowAgentNodeRunRecord["status"]
): Promise<WorkflowAgentNodeRunDatabaseRow> {
  const [row] = await sql<WorkflowAgentNodeRunDatabaseRow[]>`
    SELECT * FROM workflow_agent_node_runs
    WHERE project_id = ${projectId} AND node_run_id = ${nodeRunId}
    FOR UPDATE
  `
  if (!row) {
    throw new WorkflowRunError(
      `[SixbPg] Agent workflow node run '${nodeRunId}' not found for project '${projectId}'.`
    )
  }
  if (row.status !== status) {
    throw new WorkflowRunError(
      `[SixbPg] Agent workflow node run '${nodeRunId}' must be ${status} (status '${row.status}').`
    )
  }
  return row
}

function assertWorkflowAgentNodeOwnership(
  row: WorkflowAgentNodeRunDatabaseRow,
  token: string
): void {
  if (row.execution_token !== token) {
    throw new WorkflowRunError(
      `[SixbPg] Execution token is no longer current on agent workflow node run '${row.node_run_id}'.`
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
    ...(row.trace ? { trace: parseJson(row.trace) } : {}),
    ...(row.diagnostics ? { diagnostics: parseJson(row.diagnostics) } : {}),
    ...(row.error ? { error: parseSixbFailure(row.error, AGENT_RUN_FAILURE_CODES) } : {}),
    attempt: Number(row.attempt),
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

function parseJson<T>(value: T | string): T {
  return typeof value === "string" ? (JSON.parse(value) as T) : value
}

async function assertWorkflowRunExecutionOwnership(
  sql: PgStoreClient,
  row: WorkflowRunDatabaseRow,
  token?: string
): Promise<void> {
  if (!(await holdsPgRun(sql, rowToWorkflowRunRecord(row), token))) {
    throw WORKFLOW_RUNS.staleExecution(row.id)
  }
}

async function assertWorkflowNodeParentExecutionOwnership(
  sql: PgStoreClient,
  node: Pick<WorkflowNodeRunDatabaseRow, "project_id" | "workflow_run_id">,
  token?: string
): Promise<void> {
  const [run] = await sql<WorkflowRunDatabaseRow[]>`
    SELECT * FROM workflow_runs
    WHERE project_id = ${node.project_id} AND id = ${node.workflow_run_id}
    FOR UPDATE
  `
  if (!run) throw new WorkflowRunError(`[SixbPg] Parent workflow run was not found.`)
  await assertWorkflowRunExecutionOwnership(sql, run, token)
}
