import { waitForSubscriber } from "../broker/subscriber"
import { StorageCursorExpiredError } from "./cursor"

/** The wait after a failed read, before trying again. */
const RETRY_MS = 1_000

interface SubscriptionPage {
  readonly cursor: string
}

/** A subscription's place in a log it follows. */
export interface StorageFollower<TPage extends SubscriptionPage> {
  /**
   * The next page after `cursor`, or from the oldest entry kept. At the end of the log, it waits
   * for one.
   */
  next(cursor: string | undefined): Promise<TPage>
  leave(): void
}

export interface StorageSubscriptionInput<TPage extends SubscriptionPage> {
  readonly follower: StorageFollower<TPage>
  /** The subscription's first page, or where it starts. */
  readonly first: TPage
  /** Handed every page, the empty ones too: they say how far the log was read. */
  readonly deliver: (page: TPage) => unknown
  /** The log forgot entries before they were delivered, up to this cursor. */
  readonly onTrimmed?: ((lastTrimmed: string) => void) | undefined
}

/**
 * Hands a log, the project's events or what its runs logged, to one handler: a page at a time, in
 * order, the next once it is done with the last. It goes on after the oldest entry left when it fell
 * behind the log's retention.
 */
export function startStorageSubscription<TPage extends SubscriptionPage>(
  input: StorageSubscriptionInput<TPage>
): () => void {
  const stopped = new AbortController()
  void deliverAll(input, stopped.signal)

  return () => {
    stopped.abort()
    input.follower.leave()
  }
}

async function deliverAll<TPage extends SubscriptionPage>(
  input: StorageSubscriptionInput<TPage>,
  signal: AbortSignal
): Promise<void> {
  let cursor: string | undefined = input.first.cursor
  await deliver(input, input.first, signal)

  while (!signal.aborted) {
    try {
      const page = await input.follower.next(cursor)
      if (signal.aborted) return

      cursor = page.cursor
      await deliver(input, page, signal)
    } catch (error) {
      if (error instanceof StorageCursorExpiredError) {
        cursor = undefined
        announceTrim(input, error.lastTrimmed ?? error.cursor)
      } else {
        console.error("[Sixb] Could not read a log; trying again.", error)
        await pause(RETRY_MS, signal)
      }
    }
  }
}

async function deliver<TPage extends SubscriptionPage>(
  input: StorageSubscriptionInput<TPage>,
  page: TPage,
  signal: AbortSignal
): Promise<void> {
  try {
    await waitForSubscriber(input.deliver(page), signal)
  } catch {
    // A handler's failure is its own: delivery goes on.
  }
}

function announceTrim(
  input: Pick<StorageSubscriptionInput<SubscriptionPage>, "onTrimmed">,
  lastTrimmed: string
): void {
  try {
    input.onTrimmed?.(lastTrimmed)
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
