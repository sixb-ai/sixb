import type { WorkWakeups, WorkWatch } from "../storage"
import { compareEventCursors } from "../storage/events/cursor"
import type { EventCursor } from "../storage/events/types"
import type { StorageFollower } from "../storage/subscription"
import type { DomainEvent, StoredDomainEvent } from "./types"

/**
 * The events one look reads, and one subscription that reads alone. A storage looks at about this
 * many to find those of some types, so smaller pages would read the same ones several times.
 */
export const SUBSCRIPTION_PAGE_EVENTS = 1_000

/** The events kept for subscriptions to take: one further behind reads the log itself. */
const RECENT_EVENTS = 1_000

/** The wait between two looks, when the storage announces every commit and when it cannot. */
const ANNOUNCED_LOOK_MS = 5_000
const LOOK_MS = 1_000

export type EventTypes = readonly DomainEvent["type"][]

export interface EventFeedPage {
  readonly events: readonly StoredDomainEvent[]
  readonly cursor: EventCursor
  readonly hasMore: boolean
}

export interface EventFeedInput {
  readonly projectId: string
  readonly wakeups?: WorkWakeups
  readonly read: (input: {
    readonly after?: EventCursor
    readonly types: EventTypes
    readonly limit: number
  }) => Promise<EventFeedPage>
}

interface Member {
  readonly types: ReadonlySet<DomainEvent["type"]>
}

interface RecentPage {
  readonly cursor: EventCursor
  readonly events: readonly StoredDomainEvent[]
}

/**
 * The log as this process follows it: however many subscriptions wait for what comes next, one look
 * reads it, when the storage says something was committed or at a regular pace. The look reads the
 * types any of them wants and keeps the last pages. A subscription takes from these what comes
 * after its cursor. One that starts further back, or falls behind, reads the log alone until it is
 * back within them, so a slow one costs the others nothing.
 *
 * It runs while somebody follows: the first subscription starts it and the last one stops it.
 */
export class EventFeed {
  private readonly members = new Set<Member>()
  private types = new Set<DomainEvent["type"]>()

  /** Every event of `types` after `since`, up to `head`. */
  private recent: RecentPage[] = []
  private since: EventCursor | undefined
  private head: EventCursor | undefined

  private readonly waiting = new Set<() => void>()
  private looking = false
  private lookAgain = false
  private watch: WorkWatch | undefined
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly input: EventFeedInput) {}

  /** A page is empty when nothing between the two cursors is wanted. */
  follow(types: EventTypes): StorageFollower<EventFeedPage> {
    const member: Member = { types: new Set(types) }
    this.members.add(member)
    if (types.some((type) => !this.types.has(type))) this.widen()

    this.watch ??= this.input.wakeups?.watch({
      projectId: this.input.projectId,
      topics: ["events"],
      onReady: () => this.look(),
    })

    return {
      next: (cursor) => this.next(member, types, cursor),
      leave: () => {
        this.members.delete(member)
        this.release()
        if (this.members.size === 0) this.stop()
      },
    }
  }

  /**
   * Has the looks go on from `cursor`, when none has been made: whoever starts there shares them,
   * instead of each reading alone all that was committed meanwhile.
   */
  startFrom(cursor: EventCursor): void {
    if (this.head !== undefined) return

    this.startAt(cursor)
    this.lookAgain = true
  }

  private async next(
    member: Member,
    types: EventTypes,
    after: EventCursor | undefined
  ): Promise<EventFeedPage> {
    while (this.members.has(member)) {
      if (after !== undefined && this.isAtEnd(after)) {
        await this.arrival()
        continue
      }

      const recent = after === undefined ? undefined : this.recentAfter(after, member.types)
      if (recent) return recent

      const page = await this.input.read({
        ...(after === undefined ? {} : { after }),
        types,
        limit: SUBSCRIPTION_PAGE_EVENTS,
      })
      if (page.events.length > 0 || page.hasMore) return page

      // It has caught up: from here on it waits for the feed's looks.
      if (this.head === undefined) this.startAt(page.cursor)
      if (page.cursor !== after) return page
    }
    return { events: [], cursor: after ?? "", hasMore: false }
  }

  /** What the last looks read after `after`, unless the pages kept begin further on. */
  private recentAfter(
    after: EventCursor,
    types: ReadonlySet<DomainEvent["type"]>
  ): EventFeedPage | undefined {
    if (this.since === undefined || this.head === undefined) return undefined
    if (compareEventCursors(after, this.since) < 0) return undefined

    const events = this.recent
      .filter((page) => compareEventCursors(page.cursor, after) > 0)
      .flatMap((page) => page.events)
      .filter((event) => types.has(event.type) && compareEventCursors(event.cursor, after) > 0)
    return { events, cursor: this.head, hasMore: false }
  }

  /** Whether a subscription at `after` has everything the looks have read. */
  private isAtEnd(after: EventCursor): boolean {
    return this.head !== undefined && compareEventCursors(after, this.head) >= 0
  }

  /** Resolves once a look moved the head, or once nobody should wait for one. */
  private arrival(): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.add(resolve)
      if (this.lookAgain) this.look()
      else void this.scheduleLook()
    })
  }

  private look(): void {
    // With every subscription busy, what was committed is read once one of them asks.
    if (this.looking || this.waiting.size === 0) {
      this.lookAgain = true
      return
    }

    this.looking = true
    this.lookAgain = false
    clearTimeout(this.timer)
    this.timer = undefined
    void this.advance().finally(() => {
      this.looking = false
      if (this.waiting.size === 0) return

      if (this.lookAgain) this.look()
      else void this.scheduleLook()
    })
  }

  private async advance(): Promise<void> {
    const after = this.head
    const types = this.types
    if (after === undefined) return this.release()

    try {
      const page = await this.input.read({
        after,
        types: [...types],
        limit: SUBSCRIPTION_PAGE_EVENTS,
      })
      // The types widened, or everybody left, while it read.
      if (this.types !== types || this.head !== after) {
        this.lookAgain = true
        return
      }

      if (page.hasMore) this.lookAgain = true
      if (page.cursor === after) return

      this.keep(page)
      this.release()
    } catch {
      // Each subscription reads by itself from its own cursor, which tells it what went wrong.
      this.startAt(undefined)
      this.release()
    }
  }

  private keep(page: EventFeedPage): void {
    this.head = page.cursor
    if (page.events.length === 0) return

    this.recent.push({ cursor: page.cursor, events: page.events })
    let events = this.recent.reduce((total, { events }) => total + events.length, 0)
    while (events > RECENT_EVENTS) {
      const dropped = this.recent.shift()!
      events -= dropped.events.length
      this.since = dropped.cursor
    }
  }

  /** Reads more types from here on: the pages kept say nothing of them. */
  private widen(): void {
    this.types = new Set([...this.members].flatMap(({ types }) => [...types]))
    this.startAt(this.head)
  }

  private startAt(cursor: EventCursor | undefined): void {
    this.recent = []
    this.since = cursor
    this.head = cursor
  }

  /** A storage that announces every commit is still looked at now and then, in case one is lost. */
  private async scheduleLook(): Promise<void> {
    const announced = (await this.watch?.nextReadyMs()) === null
    if (this.timer || this.looking || this.waiting.size === 0) return

    this.timer = setTimeout(() => this.look(), announced ? ANNOUNCED_LOOK_MS : LOOK_MS)
    this.timer.unref?.()
  }

  private release(): void {
    const waiting = [...this.waiting]
    this.waiting.clear()
    for (const resolve of waiting) resolve()
  }

  private stop(): void {
    this.watch?.stop()
    this.watch = undefined
    clearTimeout(this.timer)
    this.timer = undefined

    this.types = new Set()
    this.startAt(undefined)
  }
}
