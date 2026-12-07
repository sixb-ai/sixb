import {
  type ClaimableRun,
  holdsRun,
  isLostRun,
  newRunExecution,
  planRunClaim,
  RUN_LEASE_MS,
  STALE_RUN_AFTER_MS,
  type TakeRunPlan,
} from "@sixb/core/internal/storage"
import { isWorkerSize } from "@sixb/core/internal/workers"
import type {
  CancelLostRunInput,
  ClaimNextRunInput,
  CountReadyInput,
  HandBackRunInput,
  ListLostRunsInput,
  ReadyCount,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "@sixb/core/storage"
import { type PgStoreClient, runPgTransaction, tryLockAdvisoryKey } from "./transactions"

/** The columns every recoverable run keeps, whichever table holds it. */
export interface PgRunExecutionColumns {
  readonly attempt: number | string
  readonly execution_token: string | null
  readonly execution_lease_expires_at: Date | string | null
}

/** One table of recoverable runs. Only its name, and how a row reads, differ between primitives. */
export interface PgRunTable<TRow extends PgRunExecutionColumns, TRun> {
  readonly name: "sync_runs" | "pipeline_runs" | "workflow_runs" | "projection_runs"
  readonly returning: string
  /** Set where runs record the size of worker that claims them (syncs, pipelines). */
  readonly sized?: boolean
  /** Runs of one group run one at a time. */
  readonly group?: PgRunGroup<TRun>
  /**
   * Set when a running run's `error` says why its last attempt failed, as a projection's does: a
   * claim then keeps it, and only the run's end replaces it.
   */
  readonly keepsAttemptError?: boolean
  /**
   * Set for workflow runs: a claim takes a due waiting run as it waits, so a token holds a run that
   * waits as well as one that runs. Workflow runs are claimed by their own query, not this one.
   */
  readonly wakes?: boolean
  /**
   * Set for projection runs: the sweeper ends only their queued runs, so a claim resumes a running
   * one however long ago its lease lapsed, and releases what it staged.
   */
  readonly resumesLapsedRuns?: boolean
  toRun(row: TRow): TRun
  notFound(projectId: string, id: string): Error
  staleExecution(id: string): Error
}

/** A column whose runs must not overlap, such as one Sync's. */
export interface PgRunGroup<TRun> {
  readonly column: string
  of(run: TRun): string
  /** Serializes claims of one group, which would each see the other not running yet. */
  lockKey(projectId: string, group: string): string
}

export function pgRunExecutionFields(row: PgRunExecutionColumns): {
  readonly attempt: number
  readonly execution: RunExecution | undefined
} {
  return {
    attempt: Number(row.attempt),
    execution:
      row.execution_token && row.execution_lease_expires_at
        ? {
            token: row.execution_token,
            leaseExpiresAt: new Date(row.execution_lease_expires_at),
          }
        : undefined,
  }
}

export async function lockPgRun<TRow extends PgRunExecutionColumns, TRun>(
  tx: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  projectId: string,
  id: string
): Promise<TRun> {
  const [row] = await tx.unsafe<TRow[]>(
    `SELECT ${table.returning} FROM ${table.name} WHERE project_id = $1 AND id = $2 FOR UPDATE`,
    [projectId, id]
  )
  if (!row) throw table.notFound(projectId, id)

  return table.toRun(row)
}

/** How many ready runs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

/**
 * Takes the oldest ready run `planRunClaim` allows, on the database's clock. Each candidate is
 * locked alone and locked rows are skipped, so concurrent claims take different runs. A run whose
 * group has a running run is not ready: its sibling's lease, even a lapsed one, holds the group
 * until the sibling resumes or ends. A run lost for `STALE_RUN_AFTER_MS` is not: the sweeper ends
 * it. `input` narrows it to one size, and to runs no execution has spent an attempt on.
 */
export function claimNextPgRun<TRow extends PgRunExecutionColumns, TRun extends ClaimableRun>(
  sql: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  input: ClaimNextRunInput
): Promise<TakenRun<TRun> | null> {
  const { group } = table
  const { projectId } = input
  const bySize = table.sized && input.size !== undefined

  return runPgTransaction(sql, async (tx) => {
    const passed: string[] = []

    while (passed.length < CLAIM_CANDIDATES) {
      const [row] = await tx.unsafe<(TRow & { readonly claimed_at: Date | string })[]>(
        `SELECT ${table.returning}, clock_timestamp() AS claimed_at FROM ${table.name} r
         WHERE project_id = $1
           AND ${claimableSql(table)}
           ${input.firstTryOnly ? "AND attempt = 0" : ""}
           ${bySize ? "AND size = $4" : ""}
           AND id <> ALL($2::text[])
         ORDER BY queued_at, id
         LIMIT 1
         FOR UPDATE OF r SKIP LOCKED`,
        [projectId, passed, STALE_RUN_AFTER_MS, ...(bySize ? [input.size] : [])]
      )
      if (!row) return null

      const run = table.toRun(row)
      const now = new Date(row.claimed_at)
      passed.push(run.id)

      let sibling: ClaimableRun | undefined
      if (group) {
        if (!(await tryLockAdvisoryKey(tx, group.lockKey(projectId, group.of(run))))) continue
        // Read after the lock, so a run another claim took and committed meanwhile is seen.
        sibling = await readRunningPgSibling(tx, table, projectId, run)
      }

      const plan = planRunClaim(run, { execution: newRunExecution(now), claimedAt: now }, sibling)
      if (plan.take) return takePgRun(tx, table, { projectId, id: run.id }, plan)
    }

    return null
  })
}

/**
 * What `claimNextPgRun` would take now, per size: the same rows, a group counted once. A run became
 * ready at the latest of when it was queued, when its hand-back's delay ended, and when its last
 * lease did; one with none of them counts as ready all along.
 */
export async function countReadyPgRuns<TRow extends PgRunExecutionColumns, TRun>(
  sql: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  input: CountReadyInput
): Promise<readonly ReadyCount[]> {
  const { group } = table
  const counted = `r.${group?.column ?? "id"}`

  const rows = await sql.unsafe<PgReadyCountRow[]>(
    `SELECT ${table.sized ? "size" : "'small'"} AS size,
       COUNT(DISTINCT ${counted}) AS count,
       COUNT(DISTINCT ${counted}) FILTER (WHERE ${READY_SINCE_SQL} <= ${waitedBySql("$2")}) AS waited,
       COUNT(DISTINCT ${counted}) FILTER (WHERE attempt > 0) AS retries,
       MIN(${READY_SINCE_SQL}) AS oldest
     FROM ${table.name} r
     WHERE project_id = $1 AND ${claimableSql(table)}
     GROUP BY 1
     ORDER BY oldest`,
    [input.projectId, input.waitedMs, STALE_RUN_AFTER_MS]
  )
  return toReadyCounts(rows)
}

/**
 * What makes a run one `claimNextPgRun` may take, and `countReadyPgRuns` counts: ready, past its
 * hand-back's delay, and not behind a running run of its group. `$3` is `STALE_RUN_AFTER_MS`.
 */
function claimableSql<TRow extends PgRunExecutionColumns, TRun>(
  table: PgRunTable<TRow, TRun>
): string {
  const { group } = table
  return `${readySql(table)}
    AND (available_at IS NULL OR available_at <= now())
    ${group ? `AND (status = 'running' OR NOT EXISTS (${groupRunningSql(table, group)}))` : ""}`
}

const READY_SINCE_SQL =
  "COALESCE(GREATEST(queued_at, available_at, execution_lease_expires_at), to_timestamp(0))"

/** Ready since before this, `waitedMs` (the parameter named) ago. */
export function waitedBySql(parameter: string): string {
  return `now() - ${parameter} * interval '1 millisecond'`
}

/** A `countReady` query's rows: one per size. */
export interface PgReadyCountRow {
  readonly size: string
  readonly count: number | string
  readonly waited: number | string
  readonly retries: number | string
  readonly oldest: Date | string
}

export function toReadyCounts(rows: readonly PgReadyCountRow[]): readonly ReadyCount[] {
  return rows.map((row) => ({
    size: requireWorkerSize(row.size),
    count: Number(row.count),
    waited: Number(row.waited),
    retries: Number(row.retries),
    oldest: new Date(row.oldest),
  }))
}

function requireWorkerSize(value: string): ReadyCount["size"] {
  if (isWorkerSize(value)) return value
  throw new Error(`[SixbPg] A run has unknown size '${value}'.`)
}

/**
 * Queued, or held by a lease that ended, and not lost for longer than `$3` milliseconds, as the
 * sweeper's `isLostRun` counts it.
 */
function readySql(table: Pick<PgRunTable<never, never>, "resumesLapsedRuns">): string {
  const stale = "now() - $3 * interval '1 millisecond'"
  const leaseEnded = "execution_lease_expires_at <= now()"
  const lapsed = table.resumesLapsedRuns
    ? `(status = 'running' AND ${leaseEnded})`
    : `(status = 'running' AND ${leaseEnded} AND execution_lease_expires_at > ${stale})`

  return `((status = 'queued' AND (queued_at IS NULL OR queued_at > ${stale})) OR ${lapsed})`
}

/** The candidate `r`'s group has a running run that holds a lease. */
function groupRunningSql<TRun>(
  table: Pick<PgRunTable<never, TRun>, "name">,
  group: PgRunGroup<TRun>
): string {
  return `SELECT 1 FROM ${table.name} s
    WHERE s.project_id = r.project_id AND s.${group.column} = r.${group.column}
      AND s.status = 'running' AND s.execution_lease_expires_at IS NOT NULL`
}

/**
 * The running run of `run`'s group that `run` must not overlap. One with no lease was started by an
 * older version, which never promised the rule, so it is left out.
 */
async function readRunningPgSibling<TRow extends PgRunExecutionColumns, TRun extends ClaimableRun>(
  tx: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  projectId: string,
  run: TRun
): Promise<TRun | undefined> {
  const { group } = table
  if (!group) return undefined

  const [row] = await tx.unsafe<TRow[]>(
    `SELECT ${table.returning} FROM ${table.name}
     WHERE project_id = $1 AND ${group.column} = $2 AND id <> $3
       AND status = 'running' AND execution_lease_expires_at IS NOT NULL
     LIMIT 1`,
    [projectId, group.of(run), run.id]
  )
  return row && table.toRun(row)
}

/**
 * What a primitive records on its run beside the shared columns, as a claim takes it: its own
 * columns, by name, typed by its row. An absent value leaves the column as it is.
 */
export type PgRunClaimSet<TRow> = {
  readonly [TColumn in Exclude<keyof TRow & string, keyof PgRunExecutionColumns>]?: Extract<
    TRow[TColumn],
    string | number
  >
}

/** Writes a plan that takes the run, in the transaction that locked it. */
export async function takePgRun<TRow extends PgRunExecutionColumns, TRun>(
  tx: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  input: { readonly projectId: string; readonly id: string },
  plan: TakeRunPlan,
  set: PgRunClaimSet<TRow> = {}
): Promise<TakenRun<TRun>> {
  const recorded = Object.entries(set).filter(
    (entry): entry is [string, string | number] => entry[1] !== undefined
  )
  const recordedSet = recorded.map(([column], index) => `, ${column} = $${index + 8}`).join("")

  const [updated] = await tx.unsafe<TRow[]>(
    `UPDATE ${table.name}
     SET status = $7, started_at = $1, attempt = $2, execution_token = $3,
         execution_lease_expires_at = $4, available_at = NULL
         ${table.keepsAttemptError ? "" : ", error = NULL"}${recordedSet}
     WHERE project_id = $5 AND id = $6
     RETURNING ${table.returning}`,
    [
      plan.startedAt,
      plan.attempt,
      plan.execution.token,
      plan.execution.leaseExpiresAt,
      input.projectId,
      input.id,
      plan.status,
      ...recorded.map(([, value]) => value),
    ]
  )
  if (!updated) throw table.notFound(input.projectId, input.id)

  return { outcome: plan.outcome, run: table.toRun(updated) }
}

/** The statuses a claim's token can hold a run in. */
function heldStatusSql(table: Pick<PgRunTable<never, never>, "wakes">): string {
  return table.wakes ? "status IN ('running', 'waiting')" : "status = 'running'"
}

/**
 * Extends a live lease only. A hand-back ends the lease at `now()`, so a renewal sent before it
 * that lands after finds nothing to hold. `clock_timestamp()`, not `now()`: a renewal blocked on
 * the hand-back's row lock started before it, and its `now()` would still say the lease is live.
 */
export async function renewPgRun(
  sql: PgStoreClient,
  table: Pick<PgRunTable<never, never>, "name" | "wakes">,
  input: RenewRunInput
): Promise<boolean> {
  const rows = await sql.unsafe(
    `UPDATE ${table.name}
     SET execution_lease_expires_at = now() + $1 * interval '1 millisecond'
     WHERE project_id = $2 AND id = $3 AND ${heldStatusSql(table)} AND execution_token = $4
       AND execution_lease_expires_at > clock_timestamp()
     RETURNING id`,
    [RUN_LEASE_MS, input.projectId, input.id, input.executionToken]
  )

  return rows.length > 0
}

export async function handBackPgRun(
  sql: PgStoreClient,
  table: Pick<PgRunTable<never, never>, "name" | "wakes">,
  input: HandBackRunInput
): Promise<boolean> {
  const rows = await sql.unsafe(
    `UPDATE ${table.name}
     SET execution_lease_expires_at = now(),
         available_at = now() + $1 * interval '1 millisecond',
         attempt = attempt - $2
     WHERE project_id = $3 AND id = $4 AND ${heldStatusSql(table)} AND execution_token = $5
     RETURNING id`,
    [
      input.retryAfterMs ?? 0,
      input.spentAttempt ? 0 : 1,
      input.projectId,
      input.id,
      input.executionToken,
    ]
  )

  return rows.length > 0
}

/**
 * `holdsRun` on the database's clock, the one each lease here ends on: a hand-back ends it at
 * `now()`. On this process's clock, a run just handed back would still look held whenever the
 * database's clock runs ahead.
 */
export async function holdsPgRun(
  tx: PgStoreClient,
  run: Pick<ClaimableRun, "execution">,
  token: string | undefined
): Promise<boolean> {
  if (token !== undefined || !run.execution) return holdsRun(run, token)

  const [{ now }] = await tx.unsafe<{ readonly now: Date | string }[]>("SELECT now() AS now")
  return holdsRun(run, undefined, new Date(now))
}

/** `mayFinishRun`, with a write that has no token judged as `holdsPgRun` does. */
export function mayFinishPgRun(
  tx: PgStoreClient,
  run: Pick<ClaimableRun, "execution">,
  input: { readonly status: string; readonly executionToken?: string }
): Promise<boolean> {
  if (input.status === "cancelled" && input.executionToken === undefined) {
    return Promise.resolve(true)
  }
  return holdsPgRun(tx, run, input.executionToken)
}

export async function lockHeldPgRun<TRow extends PgRunExecutionColumns, TRun extends ClaimableRun>(
  tx: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  input: { readonly projectId: string; readonly id: string; readonly executionToken: string }
): Promise<TRun> {
  const run = await lockPgRun(tx, table, input.projectId, input.id)
  if (run.status !== "running" || run.execution?.token !== input.executionToken) {
    throw table.staleExecution(input.id)
  }

  return run
}

/**
 * Runs `cancel` in a transaction that holds the run, only while the sweeper's `isLostRun` still
 * says so: a claim that took the run since it was listed keeps it, and this returns null.
 */
export function cancelLostPgRun<TRow extends PgRunExecutionColumns, TRun extends ClaimableRun, T>(
  sql: PgStoreClient,
  table: PgRunTable<TRow, TRun & { readonly queuedAt?: Date }>,
  input: CancelLostRunInput,
  cancel: (tx: PgStoreClient) => Promise<T>
): Promise<T | null> {
  return runPgTransaction(sql, async (tx) => {
    const run = await lockPgRun(tx, table, input.projectId, input.id)
    return isLostRun(run, input.lost) ? cancel(tx) : null
  })
}

/**
 * Starts from `(project_id, status, ...)`, where queued and running rows are few however long the
 * table's history. Running runs come first, so queued ones waiting for a sibling starve nothing.
 */
export async function listLostPgRuns<TRow extends PgRunExecutionColumns, TRun>(
  sql: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  input: ListLostRunsInput
): Promise<readonly TRun[]> {
  const rows = await sql.unsafe<TRow[]>(
    `SELECT ${table.returning} FROM ${table.name}
     WHERE project_id = $1
       AND status IN ('queued', 'running')
       AND (
         (status = 'queued' AND queued_at <= $2)
         OR (status = 'running' AND execution_lease_expires_at <= $3)
         OR (status = 'running' AND execution_lease_expires_at IS NULL AND started_at <= $4)
       )
     ORDER BY status = 'running' DESC,
       COALESCE(execution_lease_expires_at, started_at, queued_at)
     LIMIT $5`,
    [input.projectId, input.queuedBefore, input.lapsedBy, input.orphanedBefore, input.limit]
  )

  return rows.map(table.toRun)
}
