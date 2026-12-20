import type { LogCursor, LogPage } from "../storage/run-logs"
import type { StorageFollower } from "../storage/subscription"

/** The wait between two looks: other processes log without this one hearing of it. */
const LOOK_MS = 1_000

/** Follows the logs from a cursor, for as long as somebody reads them. */
export class LogFollower implements StorageFollower<LogPage> {
  private stopped = false
  private woken = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private look: (() => void) | undefined

  constructor(private readonly read: (after: LogCursor | undefined) => Promise<LogPage>) {}

  async next(cursor: LogCursor | undefined): Promise<LogPage> {
    let after = cursor
    while (!this.stopped) {
      this.woken = false
      const page = await this.read(after)
      if (page.lines.length > 0) return page

      after = page.cursor
      await this.pause()
    }
    return { lines: [], cursor: after ?? "", hasMore: false }
  }

  /** This process logged: no need to wait for the next look. */
  wake(): void {
    this.woken = true
    this.look?.()
  }

  leave(): void {
    this.stopped = true
    this.look?.()
  }

  private pause(): Promise<void> {
    if (this.stopped || this.woken) return Promise.resolve()

    return new Promise((resolve) => {
      this.look = () => {
        clearTimeout(this.timer)
        this.look = undefined
        resolve()
      }
      this.timer = setTimeout(() => this.look?.(), LOOK_MS)
      this.timer.unref?.()
    })
  }
}
