import type { Database } from "bun:sqlite"
import {
  type ClaimableRun,
  isLostRun,
  matchesWorkerSizes,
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

/** The columns every recoverable run keeps, whichever table holds it. */
export interface SqliteRunExecutionColumns {
  readonly attempt: number
  readonly execution_token: string | null
  readonly execution_lease_expires_at: string | null
}

/** One table of recoverable runs. Only its name, and how a row reads, differ between primitives. */
export interface SqliteRunTable<TRow extends SqliteRunExecutionColumns, TRun> {
  readonly name: "sync_runs" | "pipeline_runs" | "workflow_runs" | "projection_runs"
  /** Set where runs record the size of worker that claims them (syncs, pipelines). */
  readonly sized?: boolean
  /** Runs of one group run one at a time. */
  readonly group?: SqliteRunGroup<TRun>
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
export interface SqliteRunGroup<TRun> {
  readonly column: string
  of(run: TRun): string
}

export function sqliteRunExecutionFields(row: SqliteRunExecutionColumns): {
  readonly attempt: number
  readonly execution: RunExecution | undefined
} {
  return {
    attempt: row.attempt,
    execution:
      row.execution_token && row.execution_lease_expires_at
        ? {
            token: row.execution_token,
            leaseExpiresAt: new Date(row.execution_lease_expires_at),
          }
        : undefined,
  }
}

export function requireSqliteRun<TRow extends SqliteRunExecutionColumns, TRun>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  projectId: string,
  id: string
): TRun {
  const row = db
    .query(`SELECT * FROM ${table.name} WHERE project_id = ? AND id = ?`)
    .get(projectId, id) as TRow | null
  if (!row) throw table.notFound(projectId, id)

  return table.toRun(row)
}

/** How many ready runs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

/**
 * Takes the oldest ready run `planRunClaim` allows. The transaction is immediate, so it holds the
 * database's one write lock from its first read and no other claim can interleave. A run whose
 * group has a running run is not ready: its sibling's lease, even a lapsed one, holds the group
 * until the sibling resumes or ends. A run lost for `STALE_RUN_AFTER_MS` is not: the sweeper ends
 * it. A run with no queue time sorts last, as PostgreSQL sorts it.
 */
export function claimNextSqliteRun<
  TRow extends SqliteRunExecutionColumns,
  TRun extends ClaimableRun,
>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  input: ClaimNextRunInput
): TakenRun<TRun> | null {
  const { projectId, sizes } = input
  if (sizes !== undefined) {
    if (sizes.length === 0) return null
    if (!table.sized && !matchesWorkerSizes(undefined, sizes)) return null
  }
  const bySize = table.sized === true && sizes !== undefined
  const sizePlaceholders = bySize ? sizes.map((_, index) => `?${index + 4}`).join(", ") : ""

  return db
    .transaction((): TakenRun<TRun> | null => {
      const now = new Date()
      const rows = db
        .query(
          `
          SELECT * FROM ${table.name} r
          WHERE project_id = ?1
            AND ${claimableSql(table)}
            ${bySize ? `AND size IN (${sizePlaceholders})` : ""}
          ORDER BY queued_at IS NULL, queued_at, id
          LIMIT ${CLAIM_CANDIDATES}
          `
        )
        .all(
          projectId,
          now.toISOString(),
          new Date(now.getTime() - STALE_RUN_AFTER_MS).toISOString(),
          ...(bySize ? [...sizes] : [])
        ) as TRow[]

      for (const row of rows) {
        const run = table.toRun(row)
        const sibling = readRunningSqliteSibling(db, table, projectId, run)

        const plan = planRunClaim(run, { execution: newRunExecution(now), claimedAt: now }, sibling)
        if (plan.take) return takeSqliteRun(db, table, { projectId, id: run.id }, plan)
      }

      return null
    })
    .immediate()
}

/**
 * What `claimNextSqliteRun` would take now, per size: the same rows, a group counted once. A run
 * became ready at the latest of when it was queued, when its hand-back's delay ended, and when its
 * last lease did; one with none of them counts as ready all along.
 */
export function countReadySqliteRuns<TRow extends SqliteRunExecutionColumns, TRun>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  input: CountReadyInput
): readonly ReadyCount[] {
  const { group } = table
  const counted = `r.${group?.column ?? "id"}`
  const since = readySinceSql(["queued_at", "available_at", "execution_lease_expires_at"])
  const now = new Date()

  const rows = db
    .query(
      `
      SELECT ${table.sized ? "size" : "'small'"} AS size,
        COUNT(DISTINCT ${counted}) AS count,
        COUNT(DISTINCT ${counted}) FILTER (WHERE ${since} <= ?4) AS waited,
        MIN(${since}) AS oldest
      FROM ${table.name} r
      WHERE project_id = ?1 AND ${claimableSql(table)}
      GROUP BY 1
      ORDER BY oldest
      `
    )
    .all(
      input.projectId,
      now.toISOString(),
      new Date(now.getTime() - STALE_RUN_AFTER_MS).toISOString(),
      new Date(now.getTime() - input.waitedMs).toISOString()
    ) as SqliteReadyCountRow[]
  return toReadyCounts(rows)
}

/**
 * What makes a run one `claimNextSqliteRun` may take, and `countReadySqliteRuns` counts: ready,
 * past its hand-back's delay, and not behind a running run of its group. `?2` is now, `?3` the
 * stale bound.
 */
function claimableSql<TRow extends SqliteRunExecutionColumns, TRun>(
  table: SqliteRunTable<TRow, TRun>
): string {
  const { group } = table
  return `${readySql(table)}
    AND (available_at IS NULL OR available_at <= ?2)
    ${group ? `AND (status = 'running' OR NOT EXISTS (${groupRunningSql(table, group)}))` : ""}`
}

/**
 * The latest of these times, as SQL. SQLite's `MAX` is null when any argument is, and times are ISO
 * strings, which sort as they read; with none, the start of time.
 */
export function readySinceSql(columns: readonly string[]): string {
  const latest = `MAX(${columns.map((column) => `COALESCE(${column}, '')`).join(", ")})`
  return `COALESCE(NULLIF(${latest}, ''), '1970-01-01T00:00:00.000Z')`
}

/** A `countReady` query's rows: one per size. */
export interface SqliteReadyCountRow {
  readonly size: string
  readonly count: number
  readonly waited: number
  readonly oldest: string
}

export function toReadyCounts(rows: readonly SqliteReadyCountRow[]): readonly ReadyCount[] {
  return rows.map((row) => {
    if (!isWorkerSize(row.size))
      throw new Error(`[SixbSqlite] A run has unknown size '${row.size}'.`)
    return { size: row.size, count: row.count, waited: row.waited, oldest: new Date(row.oldest) }
  })
}

/**
 * Queued, or held by a lease that ended, and not lost since before `?3`, as the sweeper's
 * `isLostRun` counts it.
 */
function readySql(table: Pick<SqliteRunTable<never, never>, "resumesLapsedRuns">): string {
  const leaseEnded = "execution_lease_expires_at <= ?2"
  const lapsed = table.resumesLapsedRuns
    ? `(status = 'running' AND ${leaseEnded})`
    : `(status = 'running' AND ${leaseEnded} AND execution_lease_expires_at > ?3)`

  return `((status = 'queued' AND (queued_at IS NULL OR queued_at > ?3)) OR ${lapsed})`
}

/** The candidate `r`'s group has a running run that holds a lease. */
function groupRunningSql<TRun>(
  table: Pick<SqliteRunTable<never, TRun>, "name">,
  group: SqliteRunGroup<TRun>
): string {
  return `SELECT 1 FROM ${table.name} s
    WHERE s.project_id = r.project_id AND s.${group.column} = r.${group.column}
      AND s.status = 'running' AND s.execution_lease_expires_at IS NOT NULL`
}

/**
 * The running run of `run`'s group that `run` must not overlap. One with no lease was started by an
 * older version, which never promised the rule, so it is left out.
 */
export function readRunningSqliteSibling<
  TRow extends SqliteRunExecutionColumns,
  TRun extends ClaimableRun,
>(db: Database, table: SqliteRunTable<TRow, TRun>, projectId: string, run: TRun): TRun | undefined {
  const { group } = table
  if (!group) return undefined

  const row = db
    .query(
      `
      SELECT * FROM ${table.name}
      WHERE project_id = ? AND ${group.column} = ? AND id <> ?
        AND status = 'running' AND execution_lease_expires_at IS NOT NULL
      LIMIT 1
      `
    )
    .get(projectId, group.of(run), run.id) as TRow | null
  return row ? table.toRun(row) : undefined
}

/**
 * What a primitive records on its run beside the shared columns, as a claim takes it: its own
 * columns, by name, typed by its row. An absent value leaves the column as it is.
 */
export type SqliteRunClaimSet<TRow> = {
  readonly [TColumn in Exclude<keyof TRow & string, keyof SqliteRunExecutionColumns>]?: Extract<
    TRow[TColumn],
    string | number
  >
}

/** Writes a plan that takes the run, in the transaction that read it. */
export function takeSqliteRun<TRow extends SqliteRunExecutionColumns, TRun>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  input: { readonly projectId: string; readonly id: string },
  plan: TakeRunPlan,
  set: SqliteRunClaimSet<TRow> = {}
): TakenRun<TRun> {
  const recorded = Object.entries(set).filter(
    (entry): entry is [string, string | number] => entry[1] !== undefined
  )
  const recordedSet = recorded.map(([column]) => `, ${column} = ?`).join("")

  db.query(
    `
    UPDATE ${table.name}
    SET status = ?, started_at = ?, attempt = ?, execution_token = ?,
        execution_lease_expires_at = ?, available_at = NULL
        ${table.keepsAttemptError ? "" : ", error = NULL"}${recordedSet}
    WHERE project_id = ? AND id = ?
  `
  ).run(
    plan.status,
    plan.startedAt.toISOString(),
    plan.attempt,
    plan.execution.token,
    plan.execution.leaseExpiresAt.toISOString(),
    ...recorded.map(([, value]) => value),
    input.projectId,
    input.id
  )

  return { outcome: plan.outcome, run: requireSqliteRun(db, table, input.projectId, input.id) }
}

/** The statuses a claim's token can hold a run in. */
function heldStatusSql(table: Pick<SqliteRunTable<never, never>, "wakes">): string {
  return table.wakes ? "status IN ('running', 'waiting')" : "status = 'running'"
}

/** Extends a live lease only: a hand-back ends it, so a renewal that lands after finds nothing. */
export function renewSqliteRun(
  db: Database,
  table: Pick<SqliteRunTable<never, never>, "name" | "wakes">,
  input: RenewRunInput
): boolean {
  const now = Date.now()
  const { changes } = db
    .query(
      `
      UPDATE ${table.name} SET execution_lease_expires_at = ?
      WHERE project_id = ? AND id = ? AND ${heldStatusSql(table)} AND execution_token = ?
        AND execution_lease_expires_at > ?
    `
    )
    .run(
      new Date(now + RUN_LEASE_MS).toISOString(),
      input.projectId,
      input.id,
      input.executionToken,
      new Date(now).toISOString()
    )

  return changes > 0
}

export function handBackSqliteRun(
  db: Database,
  table: Pick<SqliteRunTable<never, never>, "name" | "wakes">,
  input: HandBackRunInput
): boolean {
  const now = Date.now()
  const { changes } = db
    .query(
      `
    UPDATE ${table.name}
    SET execution_lease_expires_at = ?, available_at = ?, attempt = attempt - ?
    WHERE project_id = ? AND id = ? AND ${heldStatusSql(table)} AND execution_token = ?
  `
    )
    .run(
      new Date(now).toISOString(),
      new Date(now + (input.retryAfterMs ?? 0)).toISOString(),
      input.spentAttempt ? 0 : 1,
      input.projectId,
      input.id,
      input.executionToken
    )

  return changes > 0
}

export function requireHeldSqliteRun<
  TRow extends SqliteRunExecutionColumns,
  TRun extends ClaimableRun,
>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  input: { readonly projectId: string; readonly id: string; readonly executionToken: string }
): TRun {
  const run = requireSqliteRun(db, table, input.projectId, input.id)
  if (run.status !== "running" || run.execution?.token !== input.executionToken) {
    throw table.staleExecution(input.id)
  }

  return run
}

/**
 * Runs `cancel` in an immediate transaction, only while the sweeper's `isLostRun` still says so: a
 * claim that took the run since it was listed keeps it, and this returns null.
 */
export function cancelLostSqliteRun<
  TRow extends SqliteRunExecutionColumns,
  TRun extends ClaimableRun,
  T,
>(
  db: Database,
  table: SqliteRunTable<TRow, TRun & { readonly queuedAt?: Date }>,
  input: CancelLostRunInput,
  cancel: () => T
): T | null {
  return db
    .transaction((): T | null => {
      const run = requireSqliteRun(db, table, input.projectId, input.id)
      return isLostRun(run, input.lost) ? cancel() : null
    })
    .immediate()
}

/** Running runs come first, so queued ones waiting for a sibling starve nothing. */
export function listLostSqliteRuns<TRow extends SqliteRunExecutionColumns, TRun>(
  db: Database,
  table: SqliteRunTable<TRow, TRun>,
  input: ListLostRunsInput
): readonly TRun[] {
  const rows = db
    .query(
      `
      SELECT * FROM ${table.name}
      WHERE project_id = ?
        AND status IN ('queued', 'running')
        AND (
          (status = 'queued' AND queued_at <= ?)
          OR (status = 'running' AND execution_lease_expires_at <= ?)
          OR (status = 'running' AND execution_lease_expires_at IS NULL AND started_at <= ?)
        )
      ORDER BY status = 'running' DESC,
        COALESCE(execution_lease_expires_at, started_at, queued_at)
      LIMIT ?
      `
    )
    .all(
      input.projectId,
      input.queuedBefore.toISOString(),
      input.lapsedBy.toISOString(),
      input.orphanedBefore.toISOString(),
      input.limit
    ) as TRow[]

  return rows.map(table.toRun)
}
