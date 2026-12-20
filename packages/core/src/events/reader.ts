import type { EventCursor } from "../storage/events/types"
import type { EventFeedPage } from "./feed"
import type { EventsTrim } from "./service"
import type { DomainEvent, StoredDomainEvent } from "./types"

/** The name the orchestrator's place in the log is kept under. */
export const ORCHESTRATOR_READER = "orchestrator"

/** At most one write of a reader's place in this long: what a crash loses of it is read again. */
const SAVE_EVERY_MS = 1_000

export interface EventsReadAsInput {
  /** The name the reader's place is kept under: whoever reads under it next goes on from there. */
  readonly reader: string
  /** Empty when nothing is wanted yet: the reader keeps up with the log all the same. */
  readonly types: readonly DomainEvent["type"][]
  /** Called when the log's retention passed the reader: it goes on from the oldest event left. */
  readonly onTrimmed?: (trim: EventsTrim) => void
}

/** What a reader's handler leaves of a batch it was handed. */
export interface EventBatchReceipt {
  /**
   * Resolves once the batch is finished with, the work it left aside included: `false` when a stop
   * cut it short. The next batch does not wait for it, but the reader's place does.
   */
  readonly finished: Promise<boolean>
}

export interface EventReader {
  /** Ends the reading, lets the batch in hand finish, and keeps the reader's place. */
  stop(): Promise<void>
}

/**
 * Where a named reader is in the log: after the last event of which nothing is left to do. A batch
 * that is not finished holds the place before it, however far the reading went, so a restart reads
 * again whatever could have been lost, and some of what was done.
 */
export class EventReaderPlace {
  private readonly batches: { cursor: EventCursor; finished: boolean }[] = []
  private reached: EventCursor | undefined
  private saved: EventCursor | undefined
  private saving: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(private readonly save: (cursor: EventCursor) => Promise<void>) {}

  /** The reading went past `cursor`; what it was handed there is finished with, or will be. */
  passed(cursor: EventCursor, finished?: Promise<boolean>): void {
    const last = this.batches.at(-1)
    if (!finished && last?.finished) {
      last.cursor = cursor
      return
    }

    const batch = { cursor, finished: !finished }
    this.batches.push(batch)
    this.advance()

    void finished?.then((done) => {
      batch.finished = done
      this.forget()
      this.advance()
    })
  }

  /** Of finished batches in a row, only the last says anything: one held back would keep them all. */
  private forget(): void {
    const { batches } = this
    const kept = batches.filter((batch, at) => !batch.finished || !batches[at + 1]?.finished)
    batches.splice(0, batches.length, ...kept)
  }

  /** Writes the place now rather than in its turn, and no more after that. */
  async close(): Promise<void> {
    this.closed = true
    await this.saving
    clearTimeout(this.timer)
    await this.write()
  }

  private advance(): void {
    while (this.batches[0]?.finished) this.reached = this.batches.shift()!.cursor

    if (this.reached === this.saved || this.saving || this.timer || this.closed) return
    this.saving = this.write().finally(() => {
      this.saving = undefined
      if (this.closed) return

      this.timer = setTimeout(() => {
        this.timer = undefined
        this.advance()
      }, SAVE_EVERY_MS)
      this.timer.unref?.()
    })
  }

  private async write(): Promise<void> {
    const cursor = this.reached
    if (cursor === undefined || cursor === this.saved) return

    try {
      await this.save(cursor)
      this.saved = cursor
    } catch (error) {
      console.error("[Sixb] Could not keep an event reader's place; trying again.", error)
    }
  }
}

export type EventBatchHandler = (events: readonly StoredDomainEvent[]) => Promise<EventBatchReceipt>

/** Hands a page to a reader's handler, and moves the reader's place once nothing of it is left. */
export async function readPageAs(
  page: EventFeedPage,
  place: EventReaderPlace,
  handler: EventBatchHandler
): Promise<void> {
  if (page.events.length === 0) return place.passed(page.cursor)

  try {
    const { finished } = await handler(page.events)
    place.passed(page.cursor, finished)
  } catch (error) {
    console.error("[Sixb] An event reader failed on a batch; a restart reads it again.", error)
    place.passed(page.cursor, Promise.resolve(false))
  }
}
