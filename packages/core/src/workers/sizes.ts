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

function amount(value: number | undefined, name: string, owner: string): number {
  if (value === undefined) return 0
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`[Sixb] ${owner} asks for resources.${name} ${value}. Use a positive number.`)
  }
  return value
}
