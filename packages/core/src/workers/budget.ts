import { isWorkerSize, WORKER_SIZES, type WorkerSize } from "./sizes"

/** What a worker started for one size holds itself to. */
export interface WorkerBudget {
  /** The size of run it claims. */
  readonly size: WorkerSize
  /** The memory it may use: its size's, or its container's when that is smaller. */
  readonly memoryBytes: number
  /** Reads the process's resident memory. */
  readonly rss: () => number
  /** How long it waits with nothing to hold and nothing ready before it exits. */
  readonly idleExitMs: number
}

const GB = 1024 ** 3
/** A worker starts in about a third of a second, so one left idle this long costs little. */
const IDLE_EXIT_MS = 30_000

/** The budget of a worker of `size` in this process. */
export function workerBudget(size: WorkerSize): WorkerBudget {
  // Zero, or nothing, where no limit is known.
  const constrained = process.constrainedMemory?.() || Number.POSITIVE_INFINITY
  return {
    size,
    memoryBytes: Math.min(WORKER_SIZES[size].memoryGb * GB, constrained),
    rss: () => process.memoryUsage.rss(),
    idleExitMs: IDLE_EXIT_MS,
  }
}

/**
 * Where a worker started for one size says it, for what in its process sizes itself to it, such
 * as DuckDB's threads and memory.
 */
export const WORKER_SIZE_ENV = "SIXB_WORKER_SIZE"

/** The size this process's worker was started for, or undefined outside such a worker. */
export function workerSizeFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerSize | undefined {
  const value = env[WORKER_SIZE_ENV]
  if (value === undefined || value === "") return undefined
  if (isWorkerSize(value)) return value
  throw new Error(
    `[SixbWorker] ${WORKER_SIZE_ENV} is '${value}'. Use one of ${Object.keys(WORKER_SIZES).join(", ")}.`
  )
}

/** What this process's worker may use, for what sizes itself to it, such as DuckDB. */
export interface WorkerLimits {
  readonly size: WorkerSize
  readonly cpu: number
  /** Its size's memory, or its container's when that is smaller. */
  readonly memoryBytes: number
}

/** The limits of this process's worker, or null outside a worker started for one size. */
export function workerLimits(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerLimits | null {
  const size = workerSizeFromEnv(env)
  if (!size) return null
  return { size, cpu: WORKER_SIZES[size].cpu, memoryBytes: workerBudget(size).memoryBytes }
}
