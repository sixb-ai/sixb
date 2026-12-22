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
import type {
  CancelLostRunInput,
  HandBackRunInput,
  ListLostRunsInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "@sixb/core/storage"
import { renewPgLease } from "./lease-renewal"
import type { SQLClient } from "./pg-client"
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
   * Set for projection runs, which no age ends: a run for a newer dataset version supersedes them
   * instead. A claim takes one however long ago it was queued or its lease lapsed, and only its
   * token releases what it staged.
   */
  readonly neverStale?: boolean
  toRun(row: TRow): TRun
  notFound(projectId: string, id: string): Error
  staleExecution(id: string): Error
}

/** A column whose runs must not overlap, such as one Sync's. */
export interface PgRunGroup<TRun> {
  readonly column: string
  /**
   * Set when only some of the table's runs belong to a group: the condition a run meets to belong,
   * on the row named `alias`. `of` leaves out the same runs.
   */
  readonly member?: (alias: string) => string
  /** The group `run` belongs to, or undefined for a run `member` leaves out. */
  of(run: TRun): string | undefined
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
 * it, unless the table's runs are `neverStale`.
 */
export function claimNextPgRun<TRow extends PgRunExecutionColumns, TRun extends ClaimableRun>(
  sql: PgStoreClient,
  table: PgRunTable<TRow, TRun>,
  projectId: string
): Promise<TakenRun<TRun> | null> {
  const { group } = table
  // A never-stale table's query has no age bound, so no `$3` either.
  const staleness = table.neverStale ? [] : [STALE_RUN_AFTER_MS]

  const claim = async (tx: SQLClient) => {
    const passed: string[] = []

    while (passed.length < CLAIM_CANDIDATES) {
      const [row] = await tx.unsafe<(TRow & { readonly claimed_at: Date | string })[]>(
        `SELECT ${table.returning}, clock_timestamp() AS claimed_at FROM ${table.name} r
         WHERE project_id = $1
           AND ${readySql(table)}
           AND (available_at IS NULL OR available_at <= now())
           ${group ? `AND (status = 'running' OR NOT EXISTS (${groupRunningSql(table, group)}))` : ""}
           AND id <> ALL($2::text[])
         ORDER BY queued_at, id
         LIMIT 1
         FOR UPDATE OF r SKIP LOCKED`,
        [projectId, passed, ...staleness]
      )
      if (!row) return null

      const run = table.toRun(row)
      const now = new Date(row.claimed_at)
      passed.push(run.id)

      let sibling: ClaimableRun | undefined
      const runGroup = group?.of(run)
      if (group && runGroup !== undefined) {
        if (!(await tryLockAdvisoryKey(tx, group.lockKey(projectId, runGroup)))) continue
        // Read after the lock, so a run another claim took and committed meanwhile is seen.
        sibling = await readRunningPgSibling(tx, table, projectId, run)
      }

      const plan = planRunClaim(run, { execution: newRunExecution(now), claimedAt: now }, sibling)
      if (plan.take) return takePgRun(tx, table, { projectId, id: run.id }, plan)
    }

    return null
  }

  return runPgTransaction(sql, claim, { work: "short" })
}

/**
 * Queued, or held by a lease that ended, and not lost for longer than `$3` milliseconds, as the
 * sweeper's `isLostRun` counts it. A never-stale table's runs are ready however long ago.
 */
function readySql(table: Pick<PgRunTable<never, never>, "neverStale">): string {
  const leaseEnded = "execution_lease_expires_at <= now()"
  if (table.neverStale) return `(status = 'queued' OR (status = 'running' AND ${leaseEnded}))`

  const stale = "now() - $3 * interval '1 millisecond'"
  return `((status = 'queued' AND (queued_at IS NULL OR queued_at > ${stale}))
    OR (status = 'running' AND ${leaseEnded} AND execution_lease_expires_at > ${stale}))`
}

/** The candidate `r`'s group has a running run that holds a lease. */
function groupRunningSql<TRun>(
  table: Pick<PgRunTable<never, TRun>, "name">,
  group: PgRunGroup<TRun>
): string {
  return `SELECT 1 FROM ${table.name} s
    WHERE s.project_id = r.project_id AND s.${group.column} = r.${group.column}
      AND s.status = 'running' AND s.execution_lease_expires_at IS NOT NULL
      ${group.member ? `AND ${group.member("r")} AND ${group.member("s")}` : ""}`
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
  const runGroup = group?.of(run)
  if (!group || runGroup === undefined) return undefined

  const [row] = await tx.unsafe<TRow[]>(
    `SELECT ${table.returning} FROM ${table.name} s
     WHERE project_id = $1 AND ${group.column} = $2 AND id <> $3
       AND status = 'running' AND execution_lease_expires_at IS NOT NULL
       ${group.member ? `AND ${group.member("s")}` : ""}
     LIMIT 1`,
    [projectId, runGroup, run.id]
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
  leases: PgStoreClient,
  table: Pick<PgRunTable<never, never>, "name" | "wakes">,
  input: RenewRunInput
): Promise<boolean> {
  const rows = await renewPgLease(leases, (sql) =>
    sql.unsafe(
      `UPDATE ${table.name}
       SET execution_lease_expires_at = now() + $1 * interval '1 millisecond'
       WHERE project_id = $2 AND id = $3 AND ${heldStatusSql(table)} AND execution_token = $4
         AND execution_lease_expires_at > clock_timestamp()
       RETURNING id`,
      [RUN_LEASE_MS, input.projectId, input.id, input.executionToken]
    )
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
