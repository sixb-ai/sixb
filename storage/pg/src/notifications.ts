import { randomUUID } from "node:crypto"
import type { SQL } from "./pg-client"

/** The one channel of a database: the triggers of migration `148-work-wakeups` notify on it too. */
const CHANNEL = "sixb_work"

/** How long a notification sent to itself may take before the listener is taken to hear nothing. */
const PROBE_MS = 10_000

/** How long a listener that could not connect waits before it tries again. */
const RELISTEN_MS = 5_000

/** At most one notification of each topic in this long: it tells of every commit since the last. */
const ANNOUNCE_MS = 5

export interface NotificationListener {
  onTopic(topic: string): void
  /** Notifications are heard, for the first time or again: what was sent meanwhile is lost. */
  onHearing(): void
}

/**
 * What the processes of one schema tell each other: `["<schema>", "<topic>"]`, and never more, since
 * any session of the database may listen.
 *
 * However many listen in this process, they share one connection, open from the first to the last.
 * `LISTEN` succeeds where nothing will ever be delivered, as behind a pooler in transaction mode, so
 * it is `hearing` only once a notification sent from the pool has come back. A notification only
 * saves a wait: whoever listens also looks on its own.
 */
export class PgNotifications {
  hearing = false

  private readonly listeners = new Set<NotificationListener>()
  private readonly probe = `probe:${randomUUID()}`
  private connection: { closed: boolean; unlisten?: () => Promise<void> } | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private warned = false

  private announced = new Set<string>()
  private announcing = false
  private closed = false

  constructor(
    private readonly sql: SQL,
    private readonly schemaName: string
  ) {}

  /** Returns what stops it. A listening connection keeps the process alive. */
  listen(listener: NotificationListener): () => void {
    this.listeners.add(listener)
    if (!this.connection) void this.connect()

    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.disconnect()
    }
  }

  /**
   * Tells of something that is committed. Never waited for, and never told twice.
   *
   * It is no part of the transaction it tells of. PostgreSQL commits those that notify one at a time
   * in the whole server, each through its flush to disk: this one skips that flush, and holds up
   * only itself.
   */
  announce(topic: string): void {
    this.announced.add(topic)
    if (!this.announcing) void this.announceAll()
  }

  close(): void {
    this.closed = true
    this.listeners.clear()
    this.disconnect()
  }

  private async announceAll(): Promise<void> {
    this.announcing = true
    while (this.announced.size > 0 && !this.closed) {
      const payloads = [...this.announced].map((topic) => this.payloadOf(topic))
      this.announced = new Set()
      try {
        await this.sql`
          SELECT set_config('synchronous_commit', 'off', true), pg_notify(${CHANNEL}, payload)
          FROM unnest(${payloads}::text[]) AS payload
        `
      } catch (error) {
        if (this.closed) return
        console.warn("[SixbPg] Could not announce what was written; readers find it later.", error)
      }
      await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_MS))
    }
    this.announcing = false
  }

  private async connect(): Promise<void> {
    const connection: NonNullable<typeof this.connection> = { closed: false }
    this.connection = connection
    try {
      const { unlisten } = await this.sql.listen(
        CHANNEL,
        (payload) => {
          if (!connection.closed) this.receive(payload)
        },
        () => {
          if (!connection.closed) this.prove()
        },
        // The connection dropped. The driver listens again by itself, and proves it once it does.
        () => {
          if (connection.closed) return
          clearTimeout(this.timer)
          this.hearing = false
        }
      )
      connection.unlisten = unlisten
      if (connection.closed) stopListening(unlisten)
    } catch (error) {
      if (connection.closed) return

      console.error(
        "[SixbPg] Could not listen for notifications; queued work and live text are looked for meanwhile.",
        error
      )
      this.after(RELISTEN_MS, () => void this.connect())
    }
  }

  private disconnect(): void {
    clearTimeout(this.timer)
    this.hearing = false
    if (!this.connection) return

    this.connection.closed = true
    if (this.connection.unlisten) stopListening(this.connection.unlisten)
    this.connection = undefined
  }

  /** Sends the notification that shows this listener hears, until it has come back. */
  private prove(): void {
    let sent = false
    void this.sql`SELECT pg_notify(${CHANNEL}, ${this.payloadOf(this.probe)})`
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
    const topic = this.topicOf(payload)
    if (topic === undefined) return

    if (topic !== this.probe) {
      for (const listener of this.listeners) listener.onTopic(topic)
      return
    }

    clearTimeout(this.timer)
    this.hearing = true
    for (const listener of this.listeners) listener.onHearing()
  }

  private warnUnheard(): void {
    if (this.warned) return

    this.warned = true
    console.warn(
      "[SixbPg] This database connection delivers no notifications, as behind PgBouncer in transaction mode: queued work starts up to a second later, and live text shows in small bursts. Connect to PostgreSQL directly, or through a session-mode pool, for both to be immediate."
    )
  }

  private payloadOf(topic: string): string {
    return JSON.stringify([this.schemaName, topic])
  }

  private topicOf(payload: string): string | undefined {
    try {
      const notified: unknown = JSON.parse(payload)
      if (!Array.isArray(notified) || notified[0] !== this.schemaName) return undefined
      return typeof notified[1] === "string" ? notified[1] : undefined
    } catch {
      return undefined
    }
  }

  private after(ms: number, run: () => void): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(run, ms)
    this.timer.unref?.()
  }
}

function stopListening(unlisten: () => Promise<void>): void {
  unlisten().catch((error: unknown) => {
    console.error("[SixbPg] Could not stop listening for notifications.", error)
  })
}
