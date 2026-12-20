import { AsyncLocalStorage } from "node:async_hooks"
import type { LogRecord } from "./types"

/** The batches one append writes: each session hands over a small one at a time. */
const MAX_BATCHES = 16

interface WaitingBatch {
  readonly lines: readonly LogRecord[]
  readonly stored: () => void
  readonly failed: (error: unknown) => void
}

/**
 * Writes what every run of this process logs, one append at a time: the batches that arrive during
 * one go out together in the next. Many runs that log at once cost the storage one connection.
 */
export class LogWriter {
  private readonly waiting: WaitingBatch[] = []
  private writing = false

  /** Storage refuses its root inside a transaction, where a handler may well log. */
  private readonly outsideTransactions = AsyncLocalStorage.snapshot()

  constructor(private readonly append: (lines: readonly LogRecord[]) => Promise<void>) {}

  /** Resolves once the lines are stored. */
  write(lines: readonly LogRecord[]): Promise<void> {
    return new Promise((stored, failed) => {
      this.waiting.push({ lines, stored, failed })
      if (!this.writing) void this.outsideTransactions(() => this.writeAll())
    })
  }

  private async writeAll(): Promise<void> {
    this.writing = true

    while (this.waiting.length > 0) {
      const batches = this.waiting.splice(0, MAX_BATCHES)
      try {
        await this.append(batches.flatMap(({ lines }) => lines))
        for (const { stored } of batches) stored()
      } catch (error) {
        for (const { failed } of batches) failed(error)
      }
    }

    this.writing = false
  }
}
