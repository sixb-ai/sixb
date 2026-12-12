import type { JsonValue } from "@sixb/core"
import {
  claimedJob,
  holdsJob,
  JOB_COLUMNS,
  JOB_PURGE_BATCH,
  JOB_RETENTION_MS,
  type JobRelease,
  type JobRow,
  jobRowValues,
  parseJobRow,
  planJobClaim,
  planJobPut,
  planJobRelease,
  RUN_LEASE_MS,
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
import { type PgReadyCountRow, toReadyCounts, waitedBySql } from "./run-claim-sql"
import { type PgStoreClient, runPgTransaction } from "./transactions"

/** How many ready jobs one claim looks at before it gives up. */
const CLAIM_CANDIDATES = 8

type ClockedJobRow = JobRow & { readonly now: Date | string }

/**
 * Jobs on the database's clock: each decision reads `now()` in the transaction that holds the row
 * locked, and `@sixb/core`'s job plans decide what to write.
 */
export class PgJobStorage implements JobStorage {
  constructor(private readonly sql: PgStoreClient) {}

  put(input: PutJobInput): Promise<void> {
    return runPgTransaction(this.sql, async (tx) => {
      // Inserted as if the key held nothing; a row already there is locked and decided on.
      const now = await databaseNow(tx)
      const asked = planJobPut(null, input, now)!
      const inserted = await tx.unsafe(
        `${insertSql()} ON CONFLICT (project_id, kind, key) DO NOTHING RETURNING 1`,
        jobRowValues(asked)
      )
      if (inserted.length > 0) return

      const existing = await lockJob(tx, input)
      const next = planJobPut(existing ? parseRow(existing) : null, input, now)
      if (next) await writeJob(tx, next)
    })
  }

  async get(input: JobRef): Promise<JobRecord | null> {
    const [row] = await this.sql.unsafe<JobRow[]>(
      "SELECT * FROM jobs WHERE project_id = $1 AND kind = $2 AND key = $3",
      [input.projectId, input.kind, input.key]
    )
    return row ? parseRow(row) : null
  }

  /**
   * One candidate at a time, locked alone, skipping rows another claim holds; so concurrent claims
   * take different jobs. A candidate the claim leaves, as failed or as its replacement, no longer
   * matches, and the next one is read.
   */
  claimNext(input: ClaimNextJobInput): Promise<ClaimedJob | null> {
    if (input.kinds.length === 0) return Promise.resolve(null)

    return runPgTransaction(this.sql, async (tx) => {
      for (let looked = 0; looked < CLAIM_CANDIDATES; looked += 1) {
        const [row] = await tx.unsafe<ClockedJobRow[]>(
          `SELECT *, now() AS now FROM jobs
           WHERE project_id = $1 AND kind = ANY($2::text[])
             AND ((state = 'waiting' AND available_at <= now())
               OR (state = 'running' AND execution_lease_expires_at <= now()))
             ${input.firstTryOnly ? "AND attempt = 0" : ""}
           ORDER BY available_at, kind, key
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [input.projectId, [...input.kinds]]
        )
        if (!row) return null

        const plan = planJobClaim(parseRow(row), new Date(row.now))
        await writeJob(tx, plan.job)
        if (plan.take) return claimedJob(plan.job)
      }
      return null
    })
  }

  async countReady(input: CountReadyJobsInput): Promise<readonly ReadyCount[]> {
    if (input.kinds.length === 0) return []

    const since = "GREATEST(available_at, execution_lease_expires_at)"
    const rows = await this.sql.unsafe<PgReadyCountRow[]>(
      `SELECT 'small' AS size, COUNT(*) AS count,
         COUNT(*) FILTER (WHERE ${since} <= ${waitedBySql("$3")}) AS waited,
         COUNT(*) FILTER (WHERE attempt > 0) AS retries,
         MIN(${since}) AS oldest
       FROM jobs
       WHERE project_id = $1 AND kind = ANY($2::text[])
         AND ((state = 'waiting' AND available_at <= now())
           OR (state = 'running' AND execution_lease_expires_at <= now()))
       HAVING COUNT(*) > 0`,
      [input.projectId, [...input.kinds], input.waitedMs]
    )
    return toReadyCounts(rows)
  }

  async renew(input: JobLeaseInput): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `UPDATE jobs SET execution_lease_expires_at = now() + $1 * interval '1 millisecond'
       WHERE project_id = $2 AND kind = $3 AND key = $4
         AND state = 'running' AND execution_token = $5
         AND execution_lease_expires_at > clock_timestamp()
       RETURNING 1`,
      [RUN_LEASE_MS, input.projectId, input.kind, input.key, input.executionToken]
    )
    return rows.length > 0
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
    let purged = 0
    // In batches, each its own statement: a day of finished jobs never holds one long lock.
    for (;;) {
      const deleted = await this.sql.unsafe(
        `DELETE FROM jobs WHERE ctid = ANY(ARRAY(
           SELECT ctid FROM jobs
           WHERE project_id = $1 AND state IN ('done', 'failed')
             AND finished_at <= now() - $2 * interval '1 millisecond'
           LIMIT $3
         ))`,
        [input.projectId, JOB_RETENTION_MS, JOB_PURGE_BATCH]
      )
      purged += deleted.count
      if (deleted.count < JOB_PURGE_BATCH) return purged
    }
  }

  private release(input: JobLeaseInput, release: JobRelease): Promise<boolean> {
    return runPgTransaction(this.sql, async (tx) => {
      const row = await lockJob(tx, input)
      if (!row) return false

      const job = parseRow(row)
      if (!holdsJob(job, input.executionToken)) return false

      await writeJob(tx, planJobRelease(job, release, new Date(row.now)))
      return true
    })
  }
}

async function lockJob(tx: PgStoreClient, ref: JobRef): Promise<ClockedJobRow | undefined> {
  const [row] = await tx.unsafe<ClockedJobRow[]>(
    `SELECT *, now() AS now FROM jobs
     WHERE project_id = $1 AND kind = $2 AND key = $3
     FOR UPDATE`,
    [ref.projectId, ref.kind, ref.key]
  )
  return row
}

async function databaseNow(tx: PgStoreClient): Promise<Date> {
  const [{ now }] = await tx.unsafe<{ readonly now: Date | string }[]>("SELECT now() AS now")
  return new Date(now)
}

function writeJob(tx: PgStoreClient, job: JobRecord): Promise<unknown> {
  const updates = JOB_COLUMNS.slice(3)
    .map((column) => `${column} = EXCLUDED.${column}`)
    .join(", ")
  return tx.unsafe(
    `${insertSql()} ON CONFLICT (project_id, kind, key) DO UPDATE SET ${updates}`,
    jobRowValues(job)
  )
}

/** JSON and times arrive as text, as `jobRowValues` gives them. */
function insertSql(): string {
  return `INSERT INTO jobs (${JOB_COLUMNS.join(", ")})
    VALUES ($1, $2, $3, $4::text::jsonb, $5, $6::timestamptz, $7, $8, $9::timestamptz,
            $10::text::jsonb, $11::timestamptz, $12, $13::timestamptz)`
}

function parseRow(row: JobRow): JobRecord {
  return parseJobRow(row, (value) => value as JsonValue)
}
