import { randomUUID } from "node:crypto"
import type { WatchWorkInput, WorkTopic, WorkWakeups, WorkWatch } from "@sixb/core/storage"
import type { SQL } from "./pg-client"

/** The channel migration `148-work-wakeups` notifies on. */
const CHANNEL = "sixb_work"

/** How long a notification sent to itself may take before a listener is taken to hear nothing. */
const PROBE_MS = 10_000

/** How long a listener that could not connect waits before it tries again. */
const RELISTEN_MS = 5_000

/** At most one notification of new events in this long: one tells of every commit since the last. */
const ANNOUNCE_EVENTS_MS = 5

/**
 * The wake-ups of one schema. The tables' triggers notify in the transaction that makes work ready,
 * so a notification arrives once that work can be claimed, and wakes the watchers of its topic. New
 * events are announced by the process that committed them instead, with `announceEvents`.
 *
 * Every watcher of this storage shares one listening connection, open from the first watch to the
 * last. While it hears nothing, as behind a pooler in transaction mode, `nextReadyMs` promises no
 * wait, and workers look every second.
 */
export class PgWorkWakeups implements WorkWakeups {
  private readonly watchers = new Set<WatchWorkInput>()
  private listener: WorkListener | undefined
  private announcing = false
  private eventsCommitted = false
  private closed = false

  constructor(
    private readonly sql: SQL,
    private readonly schemaName: string
  ) {}

  watch(input: WatchWorkInput): WorkWatch {
    this.watchers.add(input)
    this.listener ??= new WorkListener(this.sql, this.schemaName, {
      onTopic: (topic) => this.wake((watcher) => watcher.topics.includes(topic as WorkTopic)),
      // What was notified while nobody heard is lost: every worker looks once.
      onHearing: () => this.wake(() => true),
    })

    return {
      nextReadyMs: async () => (this.listener?.hearing ? readNextReadyMs(this.sql, input) : 0),
      stop: () => {
        this.watchers.delete(input)
        // A listening connection keeps the process alive.
        if (this.watchers.size === 0) this.unwatch()
      },
    }
  }

  /**
   * Says that events were committed. Never waited for, and never told twice: whoever reads the log
   * also looks on its own, so an announcement lost with this process delays the events and loses
   * none.
   */
  announceEvents(): void {
    this.eventsCommitted = true
    if (!this.announcing) void this.announceWhileCommitted()
  }

  close(): void {
    this.closed = true
    this.unwatch()
  }

  private unwatch(): void {
    this.listener?.close()
    this.listener = undefined
  }

  private async announceWhileCommitted(): Promise<void> {
    this.announcing = true
    while (this.eventsCommitted && !this.closed) {
      this.eventsCommitted = false
      try {
        // PostgreSQL queues the notifications of the whole server one commit at a time: this one
        // does not wait for the disk.
        await this.sql`
          SELECT set_config('synchronous_commit', 'off', true),
            pg_notify(${CHANNEL}, ${JSON.stringify([this.schemaName, "events"])})
        `
      } catch (error) {
        if (this.closed) return
        console.warn("[SixbPg] Could not announce new events; readers find them later.", error)
      }
      await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_EVENTS_MS))
    }
    this.announcing = false
  }

  private wake(isConcerned: (watcher: WatchWorkInput) => boolean): void {
    for (const watcher of this.watchers) {
      if (isConcerned(watcher)) watcher.onReady()
    }
  }
}

interface WorkListenerEvents {
  onTopic(topic: string): void
  /** The listener hears notifications, for the first time or again. */
  onHearing(): void
}

/**
 * One `LISTEN`, on a connection the driver reopens when it drops. `LISTEN` succeeds where nothing
 * will ever be delivered, so the listener is `hearing` only once a notification it sent itself,
 * from the pool and not from its own connection, has come back.
 */
class WorkListener {
  hearing = false

  private readonly probe = `probe:${randomUUID()}`
  private closed = false
  private warned = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private unlisten: (() => Promise<void>) | undefined

  constructor(
    private readonly sql: SQL,
    private readonly schemaName: string,
    private readonly events: WorkListenerEvents
  ) {
    void this.open()
  }

  close(): void {
    this.closed = true
    this.hearing = false
    clearTimeout(this.timer)
    this.stopListening()
  }

  private async open(): Promise<void> {
    try {
      const listening = await this.sql.listen(
        CHANNEL,
        (payload) => this.receive(payload),
        () => this.prove(),
        () => this.lost()
      )

      this.unlisten = listening.unlisten
      if (this.closed) this.stopListening()
    } catch (error) {
      if (this.closed) return

      console.error(
        "[SixbPg] Could not listen for queued work; workers look for it every second meanwhile.",
        error
      )
      this.after(RELISTEN_MS, () => void this.open())
    }
  }

  /** Sends the notification that shows this listener hears, until it has come back. */
  private prove(): void {
    if (this.closed) return

    let sent = false
    void this.sql`SELECT pg_notify(${CHANNEL}, ${JSON.stringify([this.schemaName, this.probe])})`
      .then(() => {
        sent = true
      })
      // The database is away: the next one says whether it is back.
      .catch(() => undefined)

    this.after(PROBE_MS, () => {
      if (sent) this.warnUnheard()
      this.prove()
    })
  }

  private receive(payload: string): void {
    const topic = topicOf(payload, this.schemaName)
    if (topic === undefined || this.closed) return

    if (topic !== this.probe) {
      this.events.onTopic(topic)
      return
    }

    clearTimeout(this.timer)
    this.hearing = true
    this.events.onHearing()
  }

  /** The connection dropped. The driver listens again by itself, and `prove` runs once it does. */
  private lost(): void {
    clearTimeout(this.timer)
    this.hearing = false
  }

  private warnUnheard(): void {
    if (this.warned) return

    this.warned = true
    console.warn(
      "[SixbPg] This database connection delivers no notifications, as behind PgBouncer in transaction mode: workers look for work every second instead of being woken. Connect workers to PostgreSQL directly, or through a session-mode pool, for work to start at once."
    )
  }

  private stopListening(): void {
    this.unlisten?.().catch((error: unknown) => {
      console.error("[SixbPg] Could not stop listening for queued work.", error)
    })
    this.unlisten = undefined
  }

  private after(ms: number, run: () => void): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(run, ms)
    this.timer.unref?.()
  }
}

function topicOf(payload: string, schemaName: string): string | undefined {
  try {
    const notified: unknown = JSON.parse(payload)
    if (!Array.isArray(notified) || notified[0] !== schemaName) return undefined
    return typeof notified[1] === "string" ? notified[1] : undefined
  } catch {
    return undefined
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
