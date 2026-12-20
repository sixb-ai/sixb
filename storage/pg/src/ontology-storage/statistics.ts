import { objectPartitionName } from "../objects/partitions"
import { type PgStoreClient, runPgRead } from "../transactions"

/**
 * A table whose statistics commits keep current: a materialized or source table, the rows of one
 * object type, which live in its partition or, until it has one, in `objects_default`, or `objects`
 * itself, whose statistics plan the queries that read across types.
 */
export type PgStatisticsTable =
  | "objects"
  | "links"
  | "object_unique_values"
  | "ontology_source_roots"
  | "ontology_source_rows"
  | `object:${string}`

/** The rows a transaction changed in each table, which the storage counts once it commits. */
export class PgTableChanges {
  readonly rows = new Map<PgStatisticsTable, number>()

  add(table: PgStatisticsTable, rows: number): void {
    if (rows > 0) this.rows.set(table, (this.rows.get(table) ?? 0) + rows)
  }

  addObjects(byType: ReadonlyMap<string, number>): void {
    for (const [objectTypeId, rows] of byType) {
      this.add(`object:${objectTypeId}`, rows)
      this.add("objects", rows)
    }
  }
}

export interface PgStatisticsPolicy {
  /** Changes below this never refresh a table: autovacuum keeps up with them. */
  readonly minimumChanges: number
  /** Changes, as a share of the rows the table held when last analyzed, that refresh it. */
  readonly growth: number
  /** The shortest time between two looks at one table. */
  readonly intervalMs: number
  /** How long a table whose ANALYZE ran out of time is left to autovacuum. */
  readonly timedOutMs: number
}

/**
 * Once a table's changes since its last refresh reach the rows it then held, it has doubled or
 * turned over: plans made on its old statistics may read all of it. Doubling bounds the work to
 * a few ANALYZE a table over a whole backfill.
 */
export const PG_STATISTICS_POLICY: PgStatisticsPolicy = {
  minimumChanges: 1_000,
  growth: 1,
  intervalMs: 5_000,
  timedOutMs: 10 * 60_000,
}

/** What PostgreSQL says of a table as the refresh decides. */
export interface PgTableStatisticsState {
  /** Rows when it was last analyzed: -1 if never, 0 if analyzed empty. */
  readonly rows: number
  /** When autovacuum last analyzed it, in epoch milliseconds. */
  readonly autoanalyzedAt: number | null
  /** Whether a VACUUM or an ANALYZE, autovacuum's or anyone's, is working on it now. */
  readonly busy: boolean
}

interface TableState {
  /** Changes this process committed since the table was last analyzed, as far as it knows. */
  changes: number
  /** Rows the table held when it was last analyzed; unknown until read. */
  analyzedRows: number | null
  /** The last autovacuum ANALYZE of it this process knows of, in database time. */
  autoanalyzedAt: number | null
  /** When this process may look at the table again. */
  nextLookAt: number
}

/**
 * Counts the rows committed transactions changed per table, and says which tables are due a
 * refresh. Pure: the clock and what PostgreSQL says of the tables come from the caller.
 */
export class PgStatisticsTracker {
  private readonly tables = new Map<PgStatisticsTable, TableState>()

  constructor(private readonly policy: PgStatisticsPolicy = PG_STATISTICS_POLICY) {}

  committed(changes: PgTableChanges): void {
    for (const [table, rows] of changes.rows) this.state(table).changes += rows
  }

  /**
   * Tables worth a look: enough changes, looked at long enough ago, and changes past the growth
   * threshold of their last known size. One whose size is unknown is due for it to be read.
   */
  due(now: number): PgStatisticsTable[] {
    const due: PgStatisticsTable[] = []
    for (const [table, state] of this.tables) {
      if (state.changes < this.policy.minimumChanges) continue
      if (now < state.nextLookAt) continue
      if (state.analyzedRows !== null && !this.grown(state, state.analyzedRows)) continue
      due.push(table)
    }
    return due
  }

  /**
   * Whether to analyze `table` now, given what PostgreSQL says of it. Not while a VACUUM or an
   * ANALYZE works on it: it waits for the next look. Not once autovacuum analyzed it since the
   * last time this process looked: its changes then count from that ANALYZE.
   */
  decide(table: PgStatisticsTable, observed: PgTableStatisticsState, now: number): boolean {
    const state = this.state(table)
    if (observed.busy) {
      this.postponed(table, now)
      return false
    }

    const autoanalyzedAt = observed.autoanalyzedAt ?? 0
    const known = state.autoanalyzedAt
    state.autoanalyzedAt = autoanalyzedAt
    if (known !== null && autoanalyzedAt > known) {
      this.reset(state, observed.rows, now)
      return false
    }

    state.analyzedRows = observed.rows
    return this.grown(state, observed.rows)
  }

  /** Not analyzed now, as something else holds the table: it waits for the next look. */
  postponed(table: PgStatisticsTable, now: number): void {
    this.state(table).nextLookAt = now + this.policy.intervalMs
  }

  /** Too long to analyze now: trying again at each look would only load the server more. */
  timedOut(table: PgStatisticsTable, now: number): void {
    this.state(table).nextLookAt = now + this.policy.timedOutMs
  }

  /** Analyzed now by this process, holding `rows` (unknown when null). */
  refreshed(table: PgStatisticsTable, rows: number | null, now: number): void {
    this.reset(this.state(table), rows, now)
  }

  /** `objects` was analyzed, and every partition with it. */
  partitionsRefreshed(now: number): void {
    for (const [table, state] of this.tables) {
      if (table.startsWith("object:")) this.reset(state, null, now)
    }
  }

  private reset(state: TableState, rows: number | null, now: number): void {
    state.changes = 0
    state.analyzedRows = rows
    state.nextLookAt = now + this.policy.intervalMs
  }

  private grown(state: TableState, analyzedRows: number): boolean {
    return state.changes >= Math.max(this.policy.minimumChanges, analyzedRows * this.policy.growth)
  }

  private state(table: PgStatisticsTable): TableState {
    let state = this.tables.get(table)
    if (!state) {
      state = { changes: 0, analyzedRows: null, autoanalyzedAt: null, nextLookAt: 0 }
      this.tables.set(table, state)
    }
    return state
  }
}

/**
 * Settings of each background ANALYZE, in the implicit transaction of its one round trip. A third
 * of the default sample: a refresh corrects a grown table's size and distinct counts, which keyed
 * lookups plan on, and autovacuum's next ANALYZE restores the full sample. It gives up a lock
 * before `deadlock_timeout` (1 s), past which waiting would cancel autovacuum's own work on the
 * table, and stops at a bound on a starved server instead of holding a connection.
 */
const ANALYZE_SETTINGS = [
  "SET LOCAL default_statistics_target = 30",
  "SET LOCAL lock_timeout = '500ms'",
  "SET LOCAL statement_timeout = '30s'",
].join("; ")

const LOCK_NOT_AVAILABLE = "55P03"
const QUERY_CANCELED = "57014"
/** The pool's scans kept it waiting for too long. */
const NO_CONNECTION_FREE = "storage.unavailable"

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

/**
 * Refreshes the statistics of tables commits grew, after they commit, in the background: one
 * ANALYZE at a time, among the pool's scans, never inside a commit's transaction. It also drops every
 * plan PostgreSQL cached on the table's old statistics, in every session. See README.md,
 * "Statistics".
 */
export class PgStatisticsRefresh {
  private readonly tracker: PgStatisticsTracker
  private running: Promise<void> | null = null
  private stopped = false

  constructor(
    private readonly sql: PgStoreClient,
    policy: PgStatisticsPolicy = PG_STATISTICS_POLICY,
    private readonly clock: () => number = Date.now
  ) {
    this.tracker = new PgStatisticsTracker(policy)
  }

  committed(changes: PgTableChanges): void {
    if (this.stopped || changes.rows.size === 0) return

    this.tracker.committed(changes)
    if (this.running || this.tracker.due(this.clock()).length === 0) return

    this.running = this.refreshDue()
      .catch((error) => {
        // The pool closed under it.
        if (this.stopped) return
        console.warn("[SixbPg] Could not refresh table statistics after a commit.", error)
      })
      .finally(() => {
        this.running = null
      })
  }

  /** Whether a refresh is in progress: until it ends, plans cached on some table are stale. */
  get refreshing(): boolean {
    return this.running !== null
  }

  /** Starts nothing more. Resolves once the table it was on is done. */
  async stop(): Promise<void> {
    this.stopped = true
    await this.running
  }

  private async refreshDue(): Promise<void> {
    while (!this.stopped) {
      const due = this.tracker.due(this.clock())
      if (due.length === 0) return

      if (due.includes("objects") && (await this.refreshObjects())) continue

      const tables = await this.relations(due.filter((table) => table !== "objects"))
      const observed = await this.observe([...new Set(tables.values())])

      // Types without a partition share `objects_default`: one ANALYZE refreshes them all.
      const analyzed = new Map<string, number | null>()
      for (const [table, relation] of tables) {
        if (analyzed.has(relation)) {
          this.tracker.refreshed(table, analyzed.get(relation) ?? null, this.clock())
          continue
        }
        if (this.stopped) return

        if (!(await this.refresh(table, relation, observed.get(relation)))) continue
        analyzed.set(relation, (await this.observe([relation])).get(relation)?.rows ?? null)
        this.tracker.refreshed(table, analyzed.get(relation) ?? null, this.clock())
      }
    }
  }

  /** First, as it analyzes every partition too: those due then need nothing more. */
  private async refreshObjects(): Promise<boolean> {
    const observed = await this.observe(["objects"])
    if (!(await this.refresh("objects", "objects", observed.get("objects")))) return false

    const rows = (await this.observe(["objects"])).get("objects")?.rows ?? null
    this.tracker.refreshed("objects", rows, this.clock())
    this.tracker.partitionsRefreshed(this.clock())
    return true
  }

  /** Analyzes one relation when it is due for it; says whether it did. */
  private async refresh(
    table: PgStatisticsTable,
    relation: string,
    observed: PgTableStatisticsState = { rows: -1, autoanalyzedAt: null, busy: false }
  ): Promise<boolean> {
    if (!this.tracker.decide(table, observed, this.clock())) return false

    try {
      await runPgRead(this.sql, "scan", (sql) =>
        sql.unsafe(`${ANALYZE_SETTINGS}; ANALYZE ${relation}`)
      )
      return true
    } catch (error) {
      const code = errorCode(error)
      if (code === LOCK_NOT_AVAILABLE || code === NO_CONNECTION_FREE)
        this.tracker.postponed(table, this.clock())
      else if (code === QUERY_CANCELED) this.tracker.timedOut(table, this.clock())
      else throw error
      return false
    }
  }

  /** Each table's relation: an object type's partition, or the default one until it has one. */
  private async relations(
    tables: readonly PgStatisticsTable[]
  ): Promise<ReadonlyMap<PgStatisticsTable, string>> {
    const types = tables.filter((table) => table.startsWith("object:"))
    const partitions = new Map(
      types.map((table) => [table, objectPartitionName(table.slice("object:".length))] as const)
    )
    const existing = new Set<string>()
    if (partitions.size > 0) {
      const rows = await this.sql<{ readonly name: string }[]>`
        SELECT name FROM unnest(${[...partitions.values()]}::text[]) AS partition(name)
        WHERE to_regclass(name) IS NOT NULL
      `
      for (const row of rows) existing.add(row.name)
    }

    return new Map(
      tables.map((table) => {
        const partition = partitions.get(table)
        if (partition === undefined) return [table, table] as const
        return [table, existing.has(partition) ? partition : "objects_default"] as const
      })
    )
  }

  /**
   * In one round trip: each relation's rows when last analyzed, autovacuum's last ANALYZE of it,
   * and whether a VACUUM or an ANALYZE runs on it, which ours would wait for.
   */
  private async observe(
    relations: readonly string[]
  ): Promise<ReadonlyMap<string, PgTableStatisticsState>> {
    const rows = await this.sql<
      {
        readonly name: string
        readonly rows: number
        readonly autoanalyzed_at: number | null
        readonly busy: boolean
      }[]
    >`
      SELECT name, pg_class.reltuples::float8 AS rows,
        (extract(epoch FROM stats.last_autoanalyze) * 1000)::float8 AS autoanalyzed_at,
        EXISTS (
          SELECT 1 FROM pg_stat_progress_analyze AS analyzing
          WHERE pg_class.oid IN (analyzing.relid, analyzing.current_child_table_relid)
        ) OR EXISTS (
          SELECT 1 FROM pg_stat_progress_vacuum AS vacuuming WHERE vacuuming.relid = pg_class.oid
        ) AS busy
      FROM unnest(${relations}::text[]) AS relation(name)
      JOIN pg_class ON pg_class.oid = to_regclass(name)
      LEFT JOIN pg_stat_user_tables AS stats ON stats.relid = pg_class.oid
    `
    return new Map(
      rows.map((row) => [
        row.name,
        {
          rows: Number(row.rows),
          autoanalyzedAt: row.autoanalyzed_at === null ? null : Number(row.autoanalyzed_at),
          busy: row.busy,
        },
      ])
    )
  }
}
