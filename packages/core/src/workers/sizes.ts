/** The sizes a worker runs at: what a provider maps to a process's budget or a machine. */
export type WorkerSize = "small" | "medium" | "large" | "xlarge"

/** What one worker of a size may use. */
export interface WorkerSizeLimits {
  readonly cpu: number
  readonly memoryGb: number
}

/** Smallest first. */
export const WORKER_SIZES: Readonly<Record<WorkerSize, WorkerSizeLimits>> = {
  small: { cpu: 1, memoryGb: 2 },
  medium: { cpu: 2, memoryGb: 8 },
  large: { cpu: 4, memoryGb: 16 },
  xlarge: { cpu: 8, memoryGb: 32 },
}

const ORDER = Object.keys(WORKER_SIZES) as WorkerSize[]

/**
 * What a sync or a pipeline step needs: a size, or the CPU and memory it needs, which round up to
 * the smallest size that has both. Leave it out to get `small`.
 */
export type WorkerResources = WorkerSize | { readonly cpu?: number; readonly memoryGb?: number }

export function isWorkerSize(value: unknown): value is WorkerSize {
  return typeof value === "string" && (ORDER as readonly string[]).includes(value)
}

/** The size `resources` asks for, rounded up. Throws for one no size holds. */
export function workerSizeOf(resources: WorkerResources | undefined, owner: string): WorkerSize {
  if (resources === undefined) return "small"
  if (typeof resources === "string") {
    if (isWorkerSize(resources)) return resources
    throw new Error(
      `[Sixb] ${owner} asks for resources '${resources}'. Use one of ${ORDER.join(", ")}, or { cpu, memoryGb }.`
    )
  }

  const cpu = amount(resources.cpu, "cpu", owner)
  const memoryGb = amount(resources.memoryGb, "memoryGb", owner)
  const size = ORDER.find(
    (candidate) =>
      WORKER_SIZES[candidate].cpu >= cpu && WORKER_SIZES[candidate].memoryGb >= memoryGb
  )
  if (size) return size

  const { cpu: maxCpu, memoryGb: maxMemory } = WORKER_SIZES.xlarge
  throw new Error(
    `[Sixb] ${owner} asks for ${cpu} CPU and ${memoryGb} GB, more than the largest size (${maxCpu} CPU, ${maxMemory} GB).`
  )
}

/** The largest of these sizes; `small` for none. */
export function largestWorkerSize(sizes: Iterable<WorkerSize>): WorkerSize {
  let largest: WorkerSize = "small"
  for (const size of sizes) {
    if (ORDER.indexOf(size) > ORDER.indexOf(largest)) largest = size
  }
  return largest
}

/**
 * Reads `SIXB_WORKER_SIZE` when a worker process was started for a specific size.
 * Returns `undefined` when unset or blank; throws for an unknown size name.
 */
export function workerSizeFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): WorkerSize | undefined {
  const raw = env.SIXB_WORKER_SIZE?.trim()
  if (!raw) return undefined
  if (isWorkerSize(raw)) return raw
  throw new Error(`[Sixb] Invalid SIXB_WORKER_SIZE '${raw}'. Use one of ${ORDER.join(", ")}.`)
}

export interface WorkerDuckDbLimitsInput {
  readonly size: WorkerSize
  /**
   * True for a dedicated single-slot compute worker (gets 65% of bounded memory).
   * False for multi-slot or shared-process roles (gets 45% to leave headroom for Bun and other work).
   */
  readonly dedicatedSingleSlot?: boolean
  /** Optional container/process memory cap in bytes (for example `process.constrainedMemory()`). */
  readonly constrainedMemoryBytes?: number
}

const DUCKDB_MIN_MEMORY_MIB = 128

/**
 * Computes DuckDB `threads` and `memory_limit` settings for a sized worker, bounded by
 * `constrainedMemoryBytes` when finite and positive.
 */
export function workerDuckDbLimits(
  input: WorkerDuckDbLimitsInput
): Readonly<{ readonly threads: string; readonly memory_limit: string }> {
  const limits = WORKER_SIZES[input.size]
  const sizeBytes = limits.memoryGb * 1024 ** 3
  const cap =
    input.constrainedMemoryBytes !== undefined &&
    Number.isFinite(input.constrainedMemoryBytes) &&
    input.constrainedMemoryBytes > 0
      ? Math.min(sizeBytes, input.constrainedMemoryBytes)
      : sizeBytes
  const ratio = input.dedicatedSingleSlot ? 0.65 : 0.45
  const memoryMib = Math.max(DUCKDB_MIN_MEMORY_MIB, Math.floor((cap * ratio) / 1024 ** 2))
  return {
    threads: String(limits.cpu),
    memory_limit: `${memoryMib}MiB`,
  }
}

function amount(value: number | undefined, name: string, owner: string): number {
  if (value === undefined) return 0
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`[Sixb] ${owner} asks for resources.${name} ${value}. Use a positive number.`)
  }
  return value
}
