import { waitForSubscriber } from "../broker/subscriber"
import { EventCursorExpiredError } from "../storage/events/cursor"
import type { EventCursor } from "../storage/events/types"
import type { EventFeedPage, EventFollower } from "./feed"
import type { StoredDomainEvent } from "./types"

/** The wait after a failed read, before trying again. */
const RETRY_MS = 1_000

export interface EventSubscriptionInput {
  readonly follower: EventFollower
  /** The subscription's first page, or where it starts. */
  readonly first: EventFeedPage
  readonly deliver: (events: readonly StoredDomainEvent[]) => unknown
  /** The log forgot events before they were delivered, up to this cursor. */
  readonly onTrimmed: (lastTrimmed: EventCursor) => void
}

/**
 * Hands the log's events to one handler: a batch at a time, in order, the next once it is done with
 * the last. It goes on after the oldest event left when it fell behind the log's retention.
 */
export function startEventSubscription(input: EventSubscriptionInput): () => void {
  const stopped = new AbortController()
  void deliverAll(input, stopped.signal)

  return () => {
    stopped.abort()
    input.follower.leave()
  }
}

async function deliverAll(input: EventSubscriptionInput, signal: AbortSignal): Promise<void> {
  let page = input.first
  let cursor: EventCursor | undefined = page.cursor

  while (!signal.aborted) {
    if (page.events.length > 0) await deliver(input, page.events, signal)
    if (signal.aborted) return

    try {
      page = await input.follower.next(cursor)
      cursor = page.cursor
    } catch (error) {
      page = { events: [], cursor: cursor ?? "", hasMore: false }

      if (error instanceof EventCursorExpiredError) {
        cursor = undefined
        announceTrim(input, error.lastTrimmed ?? error.cursor)
      } else {
        console.error("[Sixb] Could not read the event log; trying again.", error)
        await pause(RETRY_MS, signal)
      }
    }
  }
}

async function deliver(
  input: EventSubscriptionInput,
  events: readonly StoredDomainEvent[],
  signal: AbortSignal
): Promise<void> {
  try {
    await waitForSubscriber(input.deliver(events), signal)
  } catch {
    // A handler's failure is its own: delivery goes on.
  }
}

function announceTrim(input: EventSubscriptionInput, lastTrimmed: EventCursor): void {
  try {
    input.onTrimmed(lastTrimmed)
  } catch (error) {
    console.error("[Sixb] onTrimmed threw:", error)
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}
