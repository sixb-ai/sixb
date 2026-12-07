import type { Database } from "bun:sqlite"
import type { JsonValue } from "@sixb/core"
import {
  claimedJob,
  holdsJob,
  JOB_COLUMNS,
  JOB_PURGE_BATCH,
  JOB_RETENTION_MS,
  type JobRelease,
  type JobRow,
  jobLeaseFrom,
  jobRowValues,
  parseJobRow,
  planJobClaim,
  planJobPut,
  planJobRelease,
} from "@sixb/core/internal/storage"
import type {
  ClaimedJob,
  ClaimNextJobInput,
  CountReadyJobsInput,
  JobLeaseInput,
  JobRecord,
  JobRef,
  JobStorage,
  PutJobInput,
  ReadyCount,
  RetryJobInput,
} from "@sixb/core/storage"
import { readySinceSql, type SqliteReadyCountRow, toReadyCounts } from "./run-claim-sql"
import type { SqliteStoreConnection } from "./transactions"

/** How many ready jobs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

/**
 * Jobs on this process's clock. Each decision runs in an immediate transaction, which holds the
 * database's one write lock from its first read, and `@sixb/core`'s job plans decide what to write.
 */
export class SqliteJobStorage implements JobStorage {
  private readonly db: Database

  constructor(connection: SqliteStoreConnection) {
    this.db = connection.db
  }

  async put(input: PutJobInput): Promise<void> {
    this.db
      .transaction(() => {
        const next = planJobPut(this.read(input), input, new Date())
        if (next) this.write(next)
      })
      .immediate()
  }

  async get(input: JobRef): Promise<JobRecord | null> {
    return this.read(input)
  }

  async claimNext(input: ClaimNextJobInput): Promise<ClaimedJob | null> {
    if (input.kinds.length === 0) return null

    return this.db
      .transaction((): ClaimedJob | null => {
        const now = new Date()
        const at = now.toISOString()
        const rows = this.db
          .query(
            `SELECT * FROM jobs
             WHERE project_id = ? AND kind IN (${input.kinds.map(() => "?").join(", ")})
               AND state IN ('waiting', 'running')
               AND ((state = 'waiting' AND available_at <= ?)
                 OR (state = 'running' AND execution_lease_expires_at <= ?))
               ${input.firstTryOnly ? "AND attempt = 0" : ""}
             ORDER BY available_at, kind, key
             LIMIT ${CLAIM_CANDIDATES}`
          )
          .all(input.projectId, ...input.kinds, at, at) as JobRow[]

        for (const row of rows) {
          const plan = planJobClaim(parseRow(row), now)
          this.write(plan.job)
          if (plan.take) return claimedJob(plan.job)
        }
        return null
      })
      .immediate()
  }

  async countReady(input: CountReadyJobsInput): Promise<readonly ReadyCount[]> {
    if (input.kinds.length === 0) return []

    const since = readySinceSql(["available_at", "execution_lease_expires_at"])
    const now = new Date()
    const at = now.toISOString()
    const rows = this.db
      .query(
        `SELECT 'small' AS size, COUNT(*) AS count,
           COUNT(*) FILTER (WHERE ${since} <= ?) AS waited,
           COUNT(*) FILTER (WHERE attempt > 0) AS retries,
           MIN(${since}) AS oldest
         FROM jobs
         WHERE project_id = ? AND kind IN (${input.kinds.map(() => "?").join(", ")})
           AND ((state = 'waiting' AND available_at <= ?)
             OR (state = 'running' AND execution_lease_expires_at <= ?))
         HAVING COUNT(*) > 0`
      )
      .all(
        new Date(now.getTime() - input.waitedMs).toISOString(),
        input.projectId,
        ...input.kinds,
        at,
        at
      ) as SqliteReadyCountRow[]
    return toReadyCounts(rows)
  }

  async renew(input: JobLeaseInput): Promise<boolean> {
    const now = new Date()
    const renewed = this.db
      .query(
        `UPDATE jobs SET execution_lease_expires_at = ?
         WHERE project_id = ? AND kind = ? AND key = ? AND state = 'running' AND execution_token = ?
           AND execution_lease_expires_at > ?`
      )
      .run(
        jobLeaseFrom(now).toISOString(),
        input.projectId,
        input.kind,
        input.key,
        input.executionToken,
        now.toISOString()
      )
    return renewed.changes > 0
  }

  complete(input: JobLeaseInput): Promise<boolean> {
    return this.release(input, { type: "complete" })
  }

  retry(input: RetryJobInput): Promise<boolean> {
    return this.release(input, { type: "retry", error: input.error, delayMs: input.delayMs })
  }

  handBack(input: JobLeaseInput): Promise<boolean> {
    return this.release(input, { type: "handBack" })
  }

  async purge(input: { readonly projectId: string }): Promise<number> {
    const before = new Date(Date.now() - JOB_RETENTION_MS).toISOString()
    const batch = this.db.query(
      `DELETE FROM jobs WHERE rowid IN (
         SELECT rowid FROM jobs
         WHERE project_id = ? AND state IN ('done', 'failed') AND finished_at <= ?
         LIMIT ?
       )`
    )
    let purged = 0
    // In batches, each its own write: a day of finished jobs never holds the writer for long. The
    // statements run on this thread, so it yields between them for the work waiting on it.
    for (;;) {
      const { changes } = batch.run(input.projectId, before, JOB_PURGE_BATCH)
      purged += changes
      if (changes < JOB_PURGE_BATCH) return purged
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  private async release(input: JobLeaseInput, release: JobRelease): Promise<boolean> {
    return this.db
      .transaction((): boolean => {
        const job = this.read(input)
        if (!job || !holdsJob(job, input.executionToken)) return false

        this.write(planJobRelease(job, release, new Date()))
        return true
      })
      .immediate()
  }

  private read(ref: JobRef): JobRecord | null {
    const row = this.db
      .query("SELECT * FROM jobs WHERE project_id = ? AND kind = ? AND key = ?")
      .get(ref.projectId, ref.kind, ref.key) as JobRow | null
    return row ? parseRow(row) : null
  }

  private write(job: JobRecord): void {
    const updates = JOB_COLUMNS.slice(3)
      .map((column) => `${column} = excluded.${column}`)
      .join(", ")
    this.db
      .query(
        `INSERT INTO jobs (${JOB_COLUMNS.join(", ")})
         VALUES (${JOB_COLUMNS.map(() => "?").join(", ")})
         ON CONFLICT (project_id, kind, key) DO UPDATE SET ${updates}`
      )
      .run(...jobRowValues(job))
  }
}

function parseRow(row: JobRow): JobRecord {
  return parseJobRow(row, (value) => JSON.parse(String(value)) as JsonValue)
}
