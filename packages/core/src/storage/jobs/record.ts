import type { JsonValue } from "../../json"
import type { JobRecord, JobState } from "./types"

/** A `jobs` row as a SQL store reads it: times as `Date` or ISO text, JSON parsed or as text. */
export interface JobRow {
  readonly project_id: string
  readonly kind: string
  readonly key: string
  readonly payload: unknown
  readonly state: string
  readonly available_at: Date | string
  readonly attempt: number | string
  readonly execution_token: string | null
  readonly execution_lease_expires_at: Date | string | null
  readonly replacement: unknown
  readonly replacement_available_at: Date | string | null
  readonly error: string | null
  readonly finished_at: Date | string | null
}

/** The columns of `jobs`, in the order `jobRowValues` gives them. */
export const JOB_COLUMNS = [
  "project_id",
  "kind",
  "key",
  "payload",
  "state",
  "available_at",
  "attempt",
  "execution_token",
  "execution_lease_expires_at",
  "replacement",
  "replacement_available_at",
  "error",
  "finished_at",
] as const

const STATES: readonly string[] = ["waiting", "running", "done", "failed"]

/**
 * Rebuilds a job from its row. `parseJson` reads the JSON columns: PostgreSQL hands them over
 * parsed, and SQLite as text.
 */
export function parseJobRow(row: JobRow, parseJson: (value: unknown) => JsonValue): JobRecord {
  if (!STATES.includes(row.state)) {
    throw new Error(
      `[Sixb] Stored job '${row.kind}' '${row.key}' of project '${row.project_id}' has unknown state '${row.state}'.`
    )
  }

  return {
    projectId: row.project_id,
    kind: row.kind,
    key: row.key,
    payload: parseJson(row.payload),
    state: row.state as JobState,
    availableAt: new Date(row.available_at),
    attempt: Number(row.attempt),
    ...(row.execution_token && row.execution_lease_expires_at
      ? {
          execution: {
            token: row.execution_token,
            leaseExpiresAt: new Date(row.execution_lease_expires_at),
          },
        }
      : {}),
    ...(row.replacement_available_at
      ? {
          replacement: {
            payload: parseJson(row.replacement),
            availableAt: new Date(row.replacement_available_at),
          },
        }
      : {}),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.finished_at ? { finishedAt: new Date(row.finished_at) } : {}),
  }
}

/** A job's column values, in `JOB_COLUMNS` order: times as ISO text, JSON as text. */
export function jobRowValues(job: JobRecord): (string | number | null)[] {
  return [
    job.projectId,
    job.kind,
    job.key,
    JSON.stringify(job.payload),
    job.state,
    job.availableAt.toISOString(),
    job.attempt,
    job.execution?.token ?? null,
    job.execution?.leaseExpiresAt.toISOString() ?? null,
    job.replacement ? JSON.stringify(job.replacement.payload) : null,
    job.replacement?.availableAt.toISOString() ?? null,
    job.error ?? null,
    job.finishedAt?.toISOString() ?? null,
  ]
}
