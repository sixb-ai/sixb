import type { WatchWorkInput, WorkTopic, WorkWakeups, WorkWatch } from "@sixb/core/storage"
import type { PgNotifications } from "./notifications"
import type { SQL } from "./pg-client"

/**
 * The wake-ups of one schema. The tables' triggers notify in the transaction that makes work ready,
 * so a notification arrives once that work can be claimed, and wakes the watchers of its topic. New
 * events are announced by the process that committed them instead, once they are.
 *
 * While notifications are not heard, `nextReadyMs` promises no wait, and workers look every second.
 */
export class PgWorkWakeups implements WorkWakeups {
  constructor(
    private readonly sql: SQL,
    private readonly notifications: PgNotifications
  ) {}

  watch(input: WatchWorkInput): WorkWatch {
    const stop = this.notifications.listen({
      onTopic: (topic) => {
        if (input.topics.includes(topic as WorkTopic)) input.onReady()
      },
      onHearing: () => input.onReady(),
    })

    return {
      nextReadyMs: async () => (this.notifications.hearing ? readNextReadyMs(this.sql, input) : 0),
      stop,
    }
  }
}

/** Until when the runs of a table are held, whose lease ends unless their worker renews it. */
const heldRuns = (table: string) =>
  `SELECT GREATEST(execution_lease_expires_at, available_at) AS ready_at
   FROM ${table}
   WHERE project_id = $1 AND status = 'running' AND execution_lease_expires_at IS NOT NULL`

/**
 * When work of each topic is ready that nothing will notify of: a lease that ends, a delay that
 * passes. Each reads what its table's indexes find at once, never what is merely queued.
 */
const READY_AT: Readonly<Record<Exclude<WorkTopic, `job:${string}`>, readonly string[]>> = {
  sync: [heldRuns("sync_runs")],
  pipeline: [heldRuns("pipeline_runs")],
  projection: [heldRuns("projection_runs")],
  workflow: [
    heldRuns("workflow_runs"),
    // The first to come due, then those that are, which a resume may hold or have handed back.
    `SELECT min(wake_at) AS ready_at FROM workflow_runs
     WHERE project_id = $1 AND status = 'waiting' AND wake_at > now()`,
    `SELECT GREATEST(wake_at, execution_lease_expires_at, available_at) AS ready_at
     FROM workflow_runs
     WHERE project_id = $1 AND status = 'waiting' AND wake_at <= now()`,
  ],
  "agent.node": [heldRuns("workflow_agent_node_runs")],
  // A turn is claimed once: nothing takes up a lost one.
  "agent.turn": [],
  // Announced once committed. A reader looks on its own too, for the one a dead process kept.
  events: [],
}

const JOBS_READY_AT = `
  SELECT next.ready_at
  FROM unnest($2::text[]) AS watched (kind)
  CROSS JOIN LATERAL (
    SELECT min(available_at) AS ready_at FROM jobs
    WHERE project_id = $1 AND jobs.kind = watched.kind AND state = 'waiting'
    UNION ALL
    SELECT min(execution_lease_expires_at) FROM jobs
    WHERE project_id = $1 AND jobs.kind = watched.kind AND state = 'running'
  ) AS next`

/** In how long the first of them is ready, on the database's clock, or null when there is none. */
async function readNextReadyMs(sql: SQL, input: WatchWorkInput): Promise<number | null> {
  const kinds: string[] = []
  const reads: string[] = []
  for (const topic of input.topics) {
    if (isJobTopic(topic)) kinds.push(topic.slice("job:".length))
    else reads.push(...READY_AT[topic])
  }
  if (kinds.length > 0) reads.push(JOBS_READY_AT)
  if (reads.length === 0) return null

  const [next] = await sql.unsafe<{ readonly ms: number | null }[]>(
    `SELECT ceil(extract(epoch FROM min(ready_at) - clock_timestamp()) * 1000)::float8 AS ms
     FROM (${reads.join(" UNION ALL ")}) AS ready`,
    kinds.length > 0 ? [input.projectId, kinds] : [input.projectId]
  )
  return next?.ms ?? null
}

function isJobTopic(topic: WorkTopic): topic is `job:${string}` {
  return topic.startsWith("job:")
}
