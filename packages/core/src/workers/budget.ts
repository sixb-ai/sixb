import { isWorkerSize, WORKER_SIZES, type WorkerSize } from "./sizes"

/** What a worker started for one size holds itself to. */
export interface WorkerBudget {
  /** The size of run it claims. */
  readonly size: WorkerSize
  /** The memory it may use: its size's, or less when its container or provider says so. */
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
export function workerBudget(
  size: WorkerSize,
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerBudget {
  return {
    size,
    memoryBytes: workerMemoryBytes(size, env),
    rss: () => process.memoryUsage.rss(),
    idleExitMs: IDLE_EXIT_MS,
  }
}

/**
 * Where a provider that shares its machine caps a worker's memory below its size, in MB: on a
 * small machine, a worker's size can be more than the machine has to spare.
 */
export const WORKER_MEMORY_ENV = "SIXB_WORKER_MEMORY_MB"

/** Its size's memory, or less: its container's limit, or the cap its provider set. */
function workerMemoryBytes(
  size: WorkerSize,
  env: Readonly<Record<string, string | undefined>>
): number {
  // Zero, or nothing, where no limit is known.
  const constrained = process.constrainedMemory?.() || Number.POSITIVE_INFINITY
  const raw = env[WORKER_MEMORY_ENV]
  const capped = raw ? Number(raw) * 1024 ** 2 : Number.POSITIVE_INFINITY
  if (!(capped > 0)) {
    throw new Error(`[SixbWorker] ${WORKER_MEMORY_ENV} is '${raw}'. Use a positive number of MB.`)
  }
  return Math.min(WORKER_SIZES[size].memoryGb * GB, constrained, capped)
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
  /** Its size's memory, or less, as its budget's. */
  readonly memoryBytes: number
}

/** The limits of this process's worker, or null outside a worker started for one size. */
export function workerLimits(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerLimits | null {
  const size = workerSizeFromEnv(env)
  if (!size) return null
  return { size, cpu: WORKER_SIZES[size].cpu, memoryBytes: workerMemoryBytes(size, env) }
}
