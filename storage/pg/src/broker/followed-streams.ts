import type { StorageFollower } from "@sixb/core/internal/storage"
import type { PgNotifications } from "../notifications"
import type { SQL } from "../pg-client"
import { readStream, type StreamName, type StreamPage } from "./reads"

type FollowedPage = Pick<StreamPage, "records" | "cursor">

/** Records one read of a subscription returns. */
const PAGE_RECORDS = 100

/** The wait between two looks, when notifications are heard and when they are not. */
const HEARING_LOOK_MS = 5_000
const LOOK_MS = 250

/** The topic a stream's appends are announced under. */
export function streamTopic({ projectId, streamId }: StreamName): string {
  return `stream:${JSON.stringify([projectId, streamId])}`
}

/**
 * The streams this process follows. A notification that one moved wakes its subscriptions; one look
 * at them all now and then finds what was not heard.
 */
export class FollowedStreams {
  private readonly streams = new Map<string, FollowedStream>()
  private stopListening: (() => void) | undefined
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly sql: SQL,
    private readonly notifications: PgNotifications
  ) {}

  follow(name: StreamName): StorageFollower<FollowedPage> {
    const topic = streamTopic(name)
    const stream = this.streams.get(topic) ?? new FollowedStream(this.sql, name)
    this.streams.set(topic, stream)
    this.start()

    return stream.follow(() => {
      if (this.streams.get(topic) === stream) this.streams.delete(topic)
      if (this.streams.size === 0) this.stop()
    })
  }

  private start(): void {
    if (this.stopListening) return

    this.stopListening = this.notifications.listen({
      onTopic: (topic) => this.streams.get(topic)?.moved(),
      onHearing: () => void this.look(),
    })
    this.scheduleLook()
  }

  private stop(): void {
    this.stopListening?.()
    this.stopListening = undefined
    clearTimeout(this.timer)
  }

  private scheduleLook(): void {
    clearTimeout(this.timer)
    const wait = this.notifications.hearing ? HEARING_LOOK_MS : LOOK_MS
    this.timer = setTimeout(() => void this.look(), wait)
    this.timer.unref?.()
  }

  /** One query, however many streams are followed. */
  private async look(): Promise<void> {
    const names = [...this.streams.values()].map(({ name }) => name)
    try {
      const ends = await this.sql<{ project: string; stream: string; end: string }[]>`
        SELECT project_id AS project, stream_id AS stream, 'b1.' || id || '.' || last AS end
        FROM broker_streams
        JOIN unnest(
          ${names.map(({ projectId }) => projectId)}::text[],
          ${names.map(({ streamId }) => streamId)}::text[]
        ) AS followed (project_id, stream_id) USING (project_id, stream_id)
      `
      for (const { project, stream, end } of ends) {
        this.streams.get(streamTopic({ projectId: project, streamId: stream }))?.isAt(end)
      }
    } catch {
      // The database is away: the next look says whether it is back.
    }
    if (this.stopListening) this.scheduleLook()
  }
}

/** One stream, for every subscription of this process that follows it. */
class FollowedStream {
  private readonly followers = new Set<object>()
  private waiting = new Set<() => void>()
  private moves = 0
  /** Where the stream ended as of the last read, until it moves. */
  private end: string | undefined
  /** The reads under way, by where they start: subscriptions woken together share one. */
  private reads = new Map<string | undefined, Promise<StreamPage>>()

  constructor(
    private readonly sql: SQL,
    readonly name: StreamName
  ) {}

  follow(onEmpty: () => void): StorageFollower<FollowedPage> {
    const follower = {}
    this.followers.add(follower)

    return {
      next: async (cursor) => {
        while (this.followers.has(follower)) {
          const seen = this.moves
          if (cursor === undefined || cursor !== this.end) {
            const page = await this.read(cursor)
            if (page.records.length > 0) return page
          }
          await this.moveAfter(seen)
        }
        return { records: [], cursor: cursor ?? "" }
      },
      leave: () => {
        if (!this.followers.delete(follower)) return
        this.wake()
        if (this.followers.size === 0) onEmpty()
      },
    }
  }

  moved(): void {
    this.moves += 1
    // A read that began before this may miss it.
    this.reads = new Map()
    this.end = undefined
    this.wake()
  }

  isAt(end: string): void {
    if (end !== this.end) this.moved()
  }

  private read(after: string | undefined): Promise<StreamPage> {
    const reads = this.reads
    const shared = reads.get(after)
    if (shared) return shared

    const read = readStream(this.sql, this.name, { after, limit: PAGE_RECORDS })
    reads.set(after, read)
    read
      .then(
        ({ end }) => {
          if (this.reads === reads) this.end = end
        },
        () => undefined
      )
      .finally(() => reads.delete(after))
    return read
  }

  private moveAfter(seen: number): Promise<void> {
    if (this.moves !== seen) return Promise.resolve()
    return new Promise((resolve) => this.waiting.add(resolve))
  }

  private wake(): void {
    const { waiting } = this
    this.waiting = new Set()
    for (const resolve of waiting) resolve()
  }
}
