import type { Database } from "bun:sqlite"
import type { RecordRunJoinInput, RunJoinRecord, RunJoinStorage } from "@sixb/core/storage"

/** Where the requests that joined a run of a table are kept, by the run id each asked for. */
export type SqliteRunJoinTable = "sync_run_joins" | "pipeline_run_joins"

/** The joins of one kind of run, in its table. */
export class SqliteRunJoinStorage implements RunJoinStorage {
  /** `alreadyJoined` is the runs' own error, for a run id that has a join already. */
  constructor(
    private readonly db: Database,
    private readonly table: SqliteRunJoinTable,
    private readonly alreadyJoined: (input: RecordRunJoinInput) => Error
  ) {}

  async record(input: RecordRunJoinInput): Promise<RunJoinRecord> {
    const row = this.db
      .query(
        `
        INSERT INTO ${this.table} (
          project_id, run_id, joined_run_id, requested_by, source, correlation_id, joined_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id, run_id) DO NOTHING
        RETURNING *
      `
      )
      .get(
        input.projectId,
        input.runId,
        input.joinedRunId,
        input.requestedBy === undefined ? null : JSON.stringify(input.requestedBy),
        JSON.stringify(input.source),
        input.correlationId,
        (input.joinedAt ?? new Date()).toISOString()
      ) as RunJoinDatabaseRow | null
    if (!row) throw this.alreadyJoined(input)

    return rowToRunJoinRecord(row)
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<RunJoinRecord | null> {
    const row = this.db
      .query(`SELECT * FROM ${this.table} WHERE project_id = ? AND run_id = ?`)
      .get(params.projectId, params.runId) as RunJoinDatabaseRow | null

    return row ? rowToRunJoinRecord(row) : null
  }
}

interface RunJoinDatabaseRow {
  project_id: string
  run_id: string
  joined_run_id: string
  requested_by: string | null
  source: string
  correlation_id: string
  joined_at: string
}

function rowToRunJoinRecord(row: RunJoinDatabaseRow): RunJoinRecord {
  return {
    projectId: row.project_id,
    runId: row.run_id,
    joinedRunId: row.joined_run_id,
    ...(row.requested_by === null ? {} : { requestedBy: JSON.parse(row.requested_by) }),
    source: JSON.parse(row.source),
    correlationId: row.correlation_id,
    joinedAt: new Date(row.joined_at),
  }
}
