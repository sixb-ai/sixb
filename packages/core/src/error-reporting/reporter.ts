import type { SixbBranch } from "../branch-mode"
import type { LoggingService } from "../logging/service"
import { PendingTasks } from "../pending-tasks"
import { logRunFailure } from "./failure-line"
import { normalizeReportedError } from "./normalize"
import type { SixbErrorContext, SixbErrorHandler } from "./types"

const DEFAULT_FLUSH_TIMEOUT_MS = 5_000

export interface ErrorReporter {
  report(error: unknown, context: SixbErrorContext): void
}

/** Failure-isolated, non-blocking adapter around the configured callback. */
export class SixbErrorReporter implements ErrorReporter {
  private readonly pending = new PendingTasks()

  constructor(
    private readonly handler?: SixbErrorHandler,
    private readonly branch: SixbBranch | null = null,
    private readonly logs?: LoggingService
  ) {}

  report(error: unknown, reported: SixbErrorContext): void {
    const normalizedError = normalizeReportedError(error)
    // A branch's failures say so: its `onError` may be the same as another branch's, or plain dev's.
    const context = this.branch ? { ...reported, branch: this.branch.name } : reported

    // First, while the run's worker still has its logs open.
    if (this.logs) this.pending.track(logRunFailure(this.logs, error, context))

    if (!this.handler) {
      reportToConsole(normalizedError, context)
      return
    }

    const invocation = Promise.resolve()
      .then(() => this.handler?.(normalizedError, context))
      .then(() => undefined)
      .catch((handlerError) => {
        try {
          console.error("[Sixb] onError handler failed:", handlerError)
        } catch {
          // Error reporting must never escape back into framework execution.
        }
      })

    this.pending.track(invocation)
  }

  async flush(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
    if (await this.pending.drain(timeoutMs)) return

    try {
      console.error(
        `[Sixb] Timed out after ${timeoutMs}ms waiting for ${this.pending.size} onError handler(s).`
      )
    } catch {
      // Error reporting must never escape back into framework shutdown.
    }
  }
}

function reportToConsole(error: Error, context: SixbErrorContext): void {
  try {
    console.error(`[Sixb] Unhandled ${context.type}:`, error, context)
  } catch {
    // Error reporting must never escape back into framework execution.
  }
}
