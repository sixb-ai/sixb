import type {
  RecordRunJoinInput,
  RequestedRun,
  RunJoinRecord,
  RunJoinStorage,
} from "@sixb/core/storage"
import type { PgRunExecutionColumns, PgRunTable } from "./run-claim-sql"
import { isWithinPgTransaction, lockAdvisoryKeys, type PgStoreClient } from "./transactions"

/** Where the requests that joined a run of a table are kept, by the run id each asked for. */
export type PgRunJoinTable = "sync_run_joins" | "pipeline_run_joins"

/** The joins of one kind of run, in its table. */
export class PgRunJoinStorage implements RunJoinStorage {
  /** `alreadyJoined` is the runs' own error, for a run id that has a join already. */
  constructor(
    private readonly sql: PgStoreClient,
    private readonly table: PgRunJoinTable,
    private readonly alreadyJoined: (input: RecordRunJoinInput) => Error
  ) {}

  async record(input: RecordRunJoinInput): Promise<RunJoinRecord> {
    // Inside a transaction a failed insert would abort it: a join that exists is skipped, then
    // refused, and the request's transaction rolls back with its error.
    const [row] = await this.sql.unsafe<RunJoinDatabaseRow[]>(
      `INSERT INTO ${this.table} (
         project_id, run_id, joined_run_id, requested_by, source, correlation_id, joined_at
       ) VALUES ($1, $2, $3, $4::text::jsonb, $5::text::jsonb, $6, $7)
       ON CONFLICT (project_id, run_id) DO NOTHING
       RETURNING *`,
      [
        input.projectId,
        input.runId,
        input.joinedRunId,
        input.requestedBy === undefined ? null : JSON.stringify(input.requestedBy),
        JSON.stringify(input.source),
        input.correlationId,
        input.joinedAt ?? new Date(),
      ]
    )
    if (!row) throw this.alreadyJoined(input)

    return rowToRunJoinRecord(row)
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<RunJoinRecord | null> {
    const [row] = await this.sql.unsafe<RunJoinDatabaseRow[]>(
      `SELECT * FROM ${this.table} WHERE project_id = $1 AND run_id = $2`,
      [params.projectId, params.runId]
    )

    return row ? rowToRunJoinRecord(row) : null
  }
}

/** The run a run id names and the join recorded under it, in one round trip: every request asks. */
export async function getPgRequestedRun<TRow extends PgRunExecutionColumns, TRun>(
  sql: PgStoreClient,
  runs: PgRunTable<TRow, TRun>,
  joins: PgRunJoinTable,
  params: { readonly projectId: string; readonly id: string }
): Promise<RequestedRun<TRun>> {
  const [row] = await sql.unsafe<(TRow & RequestedJoinColumn)[]>(
    `SELECT ${runs.returning},
       (SELECT to_jsonb(joined) FROM ${joins} AS joined
         WHERE joined.project_id = $1 AND joined.run_id = $2) AS requested_join
     FROM (VALUES ($2)) AS requested (requested_id)
     LEFT JOIN ${runs.name} ON ${runs.name}.project_id = $1 AND ${runs.name}.id = $2`,
    [params.projectId, params.id]
  )

  return {
    run: row?.id ? runs.toRun(row) : null,
    join: row?.requested_join ? rowToRunJoinRecord(parseJson(row.requested_join)) : null,
  }
}

/**
 * In a transaction, holds a run id until the transaction ends, so requests for one id are admitted
 * one at a time. Outside one, there is nothing to hold it for.
 */
export async function lockPgRunId(
  sql: PgStoreClient,
  runs: "sync_runs" | "pipeline_runs",
  params: { readonly projectId: string; readonly id: string }
): Promise<void> {
  if (!isWithinPgTransaction(sql)) return

  await lockAdvisoryKeys(sql, [`run-id:${JSON.stringify([runs, params.projectId, params.id])}`])
}

/** The same for the key requests that may join one run share, before reading its oldest run. */
export async function lockPgJoinKey(sql: PgStoreClient, key: string): Promise<void> {
  if (!isWithinPgTransaction(sql)) return

  await lockAdvisoryKeys(sql, [key])
}

interface RequestedJoinColumn {
  readonly id: string | null
  readonly requested_join: RunJoinDatabaseRow | string | null
}

interface RunJoinDatabaseRow {
  project_id: string
  run_id: string
  joined_run_id: string
  requested_by: RunJoinRecord["requestedBy"] | string | null
  source: RunJoinRecord["source"] | string
  correlation_id: string
  joined_at: Date | string
}

function rowToRunJoinRecord(row: RunJoinDatabaseRow): RunJoinRecord {
  return {
    projectId: row.project_id,
    runId: row.run_id,
    joinedRunId: row.joined_run_id,
    ...(row.requested_by === null ? {} : { requestedBy: parseJson(row.requested_by) }),
    source: parseJson(row.source),
    correlationId: row.correlation_id,
    joinedAt: new Date(row.joined_at),
  }
}

function parseJson<T>(value: T | string): T {
  return typeof value === "string" ? (JSON.parse(value) as T) : value
}
