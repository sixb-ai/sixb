/**
 * Where workers run: the orchestrator asks a provider for a worker when work of a kind and size
 * waits, and the worker exits on its own once idle. `@sixb/workers-local` runs them as child
 * processes; a cloud provider runs the same command in a container of the same size.
 */

export type { WorkerLimits } from "./budget"
export { workerLimits } from "./budget"
export type { WorkerSize, WorkerSizeLimits } from "./sizes"
export { WORKER_SIZES } from "./sizes"

import type { WorkerSize } from "./sizes"

/** One worker the orchestrator asks for. */
export interface WorkerRequest {
  /** Unique among the workers this orchestrator starts, such as `sync-8f2a`. */
  readonly id: string
  /** The kind of work it claims: `sync`, `pipeline`, `agent`… */
  readonly kind: string
  /** The CPU and memory it gets, from `WORKER_SIZES`. It claims only runs of this size. */
  readonly size: WorkerSize
  /**
   * The `sixb` arguments that run it, such as `["worker", "sync", "--size", "small", …]`. The
   * provider runs them with the project's `sixb`, in the project's directory, with the
   * orchestrator's environment.
   */
  readonly args: readonly string[]
}

/** A worker a provider started and that has not exited yet. */
export interface RunningWorker {
  readonly id: string
  readonly kind: string
  readonly size: WorkerSize
  readonly startedAt: Date
}

/** A worker as `start` returns it. */
export interface StartedWorker extends RunningWorker {
  /**
   * Resolves to its exit code once it exits: 0 when it ended on its own terms (idle, full, or
   * asked to stop), null when something killed it.
   */
  readonly exited: Promise<number | null>
}

/**
 * Runs workers somewhere. Constructing one starts nothing, so every process can build it; only the
 * orchestrator starts workers.
 */
export interface WorkerProvider {
  /** Why a worker of this size can never run here, or null. Asked once, at start. */
  cannotRun(size: WorkerSize): string | null
  /**
   * Starts the worker, or returns null when there is no room for it now: the orchestrator asks
   * again once workers exit. Rejects only when it could not try.
   */
  start(request: WorkerRequest): Promise<StartedWorker | null>
  /** The workers it started that are still running, exited ones gone. */
  running(): Promise<readonly RunningWorker[]>
  /**
   * Asks one worker to stop: it claims nothing more, lets what it holds finish, and exits.
   * Resolves once asked. The orchestrator asks to make room for waiting work.
   */
  stop(id: string): Promise<void>
  /** Asks every worker to stop, lets what each holds finish, and resolves once all are gone. */
  close(): Promise<void>
}
