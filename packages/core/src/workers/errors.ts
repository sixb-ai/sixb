/**
 * Thrown by worker primitives when an operation is interrupted by `stop()`.
 *
 * `name` is `"AbortError"` so it interoperates with the DOM `AbortSignal`
 * convention used across the codebase.
 */
export class WorkerAbortError extends Error {
  readonly name = "AbortError"
}

/** True for a standard abort (`AbortController`/`AbortSignal.timeout`) error. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

/** Raised after a worker exhausts its bounded restart budget. */
export class WorkerUnhealthyError extends Error {
  readonly name = "WorkerUnhealthyError"

  constructor(
    readonly workerName: string,
    readonly restartCount: number,
    options?: ErrorOptions
  ) {
    super(
      `[SixbWorker] ${workerName} is unhealthy after ${restartCount} restart attempt(s).`,
      options
    )
  }
}

/**
 * Why a worker over its memory aborts what it holds. Unlike a stop, it spends each claim's
 * attempt: the work that filled the worker may be the one that would fill the next, so it retries
 * as a retry does, in a worker of its own.
 */
export class WorkerOutOfMemoryError extends Error {
  readonly name = "WorkerOutOfMemoryError"
}

/**
 * Whether a held claim's signal aborted because its worker stopped, which hands the claim back at
 * no cost. An out-of-memory abort is a failed attempt.
 */
export function stoppedByWorker(signal: AbortSignal): boolean {
  return signal.aborted && !(signal.reason instanceof WorkerOutOfMemoryError)
}
