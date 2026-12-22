import type { EventCursor } from "../storage/events/types"
import { type StorageFollower, startStorageSubscription } from "../storage/subscription"
import type { EventFeedPage } from "./feed"
import type { EventsTrim } from "./service"
import type { DomainEvent, StoredDomainEvent } from "./types"

/** The name the orchestrator's places in the log are kept under. */
export const ORCHESTRATOR_READER = "orchestrator"

/** At most one write of a reader's places in this long: what a crash loses of them is read again. */
const SAVE_EVERY_MS = 1_000

/**
 * One thing a reader does with the events, at its own pace: a lane that is slow, or whose handler
 * fails, holds back no other.
 */
export interface EventLane {
  /** The name its place is kept under, among those of the reader. */
  readonly name: string
  readonly types: readonly DomainEvent["type"][]
  /** Handed one batch at a time, in the log's order. */
  readonly handle: EventBatchHandler
  /** Called when the log's retention passed the lane: it goes on from the oldest event left. */
  readonly onTrimmed?: (trim: EventsTrim) => void
}

export interface EventsReadAsInput {
  /** The name the reader's places are kept under: whoever reads under it next goes on from there. */
  readonly reader: string
  /** Every lane of the reader: the log forgets the place of one that is no longer here. */
  readonly lanes: readonly EventLane[]
}

/** What a lane's handler leaves of a batch it was handed. */
export interface EventBatchReceipt {
  /**
   * Resolves once the batch is finished with, the work it left aside included: `false` when a stop
   * cut it short. The next batch does not wait for it, but the lane's place does.
   */
  readonly finished: Promise<boolean>
}

export type EventBatchHandler = (events: readonly StoredDomainEvent[]) => Promise<EventBatchReceipt>

export interface EventReader {
  /**
   * Ends the reading, lets the batches in hand finish, and keeps the lanes' places. It waits for
   * what the handlers left aside, so they are told to stop first.
   */
  stop(): Promise<void>
}

/**
 * The places of a reader's lanes, kept in storage: at most one write a second for all of them, and
 * none while none moves.
 */
export class EventReaderPlaces {
  private moved = new Map<string, EventCursor>()
  private saving: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(private readonly save: (places: ReadonlyMap<string, EventCursor>) => Promise<void>) {}

  lane(name: string): EventLanePlace {
    return new EventLanePlace((cursor) => {
      this.moved.set(name, cursor)
      this.keep()
    })
  }

  /** Writes the places now rather than in their turn, and no more after that. */
  async close(): Promise<void> {
    this.closed = true
    await this.saving
    clearTimeout(this.timer)
    await this.write()
  }

  private keep(): void {
    if (this.moved.size === 0 || this.saving || this.timer || this.closed) return

    this.saving = this.write().finally(() => {
      this.saving = undefined
      if (this.closed) return

      this.timer = setTimeout(() => {
        this.timer = undefined
        this.keep()
      }, SAVE_EVERY_MS)
      this.timer.unref?.()
    })
  }

  private async write(): Promise<void> {
    const places = this.moved
    if (places.size === 0) return

    this.moved = new Map()
    try {
      await this.save(places)
    } catch (error) {
      console.error("[Sixb] Could not keep an event reader's places; trying again.", error)
      this.moved = new Map([...places, ...this.moved])
    }
  }
}

interface LaneBatch {
  cursor: EventCursor
  finished: boolean
  ending?: Promise<void> | undefined
}

/**
 * Where a lane is in the log: after the last event of which nothing is left to do. A batch that is
 * not finished holds the place before it, however far the reading went, so a restart reads again
 * whatever could have been lost, and some of what was done.
 */
export class EventLanePlace {
  private readonly batches: LaneBatch[] = []

  constructor(private readonly moved: (cursor: EventCursor) => void) {}

  /** The reading went past `cursor`; what it was handed there is finished with, or will be. */
  passed(cursor: EventCursor, finished?: Promise<boolean>): void {
    const last = this.batches.at(-1)
    if (!finished && last?.finished) {
      last.cursor = cursor
      return
    }

    const batch: LaneBatch = { cursor, finished: !finished }
    this.batches.push(batch)
    this.advance()

    batch.ending = finished?.then((done) => {
      batch.finished = done
      this.forget()
      this.advance()
    })
  }

  /** Resolves once every batch it was handed ended, finished with or cut short. */
  async settled(): Promise<void> {
    await Promise.all(this.batches.map(({ ending }) => ending))
  }

  /** Of finished batches in a row, only the last says anything: one held back would keep them all. */
  private forget(): void {
    const { batches } = this
    const kept = batches.filter((batch, at) => !batch.finished || !batches[at + 1]?.finished)
    batches.splice(0, batches.length, ...kept)
  }

  private advance(): void {
    let reached: EventCursor | undefined
    while (this.batches[0]?.finished) reached = this.batches.shift()!.cursor

    if (reached !== undefined) this.moved(reached)
  }
}

export interface StartEventLaneInput {
  readonly lane: EventLane
  /** Where it goes on from. */
  readonly cursor: EventCursor
  readonly place: EventLanePlace
  readonly follower: StorageFollower<EventFeedPage>
}

/** Reads the log for one lane until the function it returns is called, which lets it finish. */
export function startEventLane(input: StartEventLaneInput): () => Promise<void> {
  const { lane, cursor, place, follower } = input

  let handling: Promise<void> | undefined
  const unsubscribe = startStorageSubscription({
    follower,
    first: { events: [], cursor, hasMore: false },
    deliver: (page) => {
      handling = handlePage(page, place, lane.handle)
      return handling
    },
    onTrimmed: (lastTrimmedCursor) => lane.onTrimmed?.({ lastTrimmedCursor }),
  })

  return async () => {
    unsubscribe()
    await handling
    await place.settled()
  }
}

/** Hands a page to a lane's handler, and moves the lane's place once nothing of it is left. */
async function handlePage(
  page: EventFeedPage,
  place: EventLanePlace,
  handle: EventBatchHandler
): Promise<void> {
  if (page.events.length === 0) return place.passed(page.cursor)

  try {
    const { finished } = await handle(page.events)
    place.passed(page.cursor, finished)
  } catch (error) {
    console.error("[Sixb] An event reader failed on a batch; a restart reads it again.", error)
    place.passed(page.cursor, Promise.resolve(false))
  }
}
