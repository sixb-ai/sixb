import { WORKER_KINDS, type WorkerConcurrency, type WorkerKind } from "./worker-registry"

/** The environment variable that sets each worker kind's concurrency in `sixb dev`. */
const ENVIRONMENT_VARIABLES = {
  agent: "SIXB_AGENT_WORKER_CONCURRENCY",
  workflow: "SIXB_WORKFLOW_WORKER_CONCURRENCY",
  render: "SIXB_RENDER_WORKER_CONCURRENCY",
  "agent-jobs": "SIXB_AGENT_JOBS_WORKER_CONCURRENCY",
  sync: "SIXB_SYNC_WORKER_CONCURRENCY",
  pipeline: "SIXB_PIPELINE_WORKER_CONCURRENCY",
  projection: "SIXB_PROJECTION_WORKER_CONCURRENCY",
  lake: "SIXB_LAKE_WORKER_CONCURRENCY",
  indexing: "SIXB_INDEXING_WORKER_CONCURRENCY",
} as const satisfies Record<WorkerKind, string>

/**
 * Resolve repeatable `<kind>=<count>` values for `sixb dev`. Per-kind CLI values override
 * their environment variables; repeated CLI values use the last occurrence.
 */
export function resolveWorkerConcurrency(values: readonly string[] = []): WorkerConcurrency {
  const overrides = values.map(parseWorkerConcurrencyEntry)
  const overridden = new Set(overrides.map((entry) => entry.workerKind))
  const resolved: Partial<Record<WorkerKind, number>> = {}

  for (const workerKind of WORKER_KINDS) {
    if (overridden.has(workerKind)) continue

    const environmentVariable = ENVIRONMENT_VARIABLES[workerKind]
    const configured = nonblank(process.env[environmentVariable])
    if (configured !== undefined) {
      resolved[workerKind] = parseConcurrency(configured, environmentVariable)
    }
  }

  for (const entry of overrides) {
    resolved[entry.workerKind] = entry.concurrency
  }

  return resolved
}

/**
 * Resolve the agent worker's child agents: at once in this process, and at once for one turn.
 * `undefined` leaves the worker's built-in defaults in authority.
 */
export function resolveSubagentConcurrency(input: {
  readonly perWorker: string | undefined
  readonly perRun: string | undefined
}): { readonly subagentConcurrency?: number; readonly subagentConcurrencyPerRun?: number } {
  const perWorker = input.perWorker?.trim() ?? nonblank(process.env.SIXB_SUBAGENT_CONCURRENCY)
  const perRun = input.perRun?.trim() ?? nonblank(process.env.SIXB_SUBAGENT_CONCURRENCY_PER_RUN)

  return {
    ...(perWorker === undefined
      ? {}
      : {
          subagentConcurrency: parseConcurrency(
            perWorker,
            "--subagent-concurrency or SIXB_SUBAGENT_CONCURRENCY"
          ),
        }),
    ...(perRun === undefined
      ? {}
      : {
          subagentConcurrencyPerRun: parseConcurrency(
            perRun,
            "--subagent-concurrency-per-run or SIXB_SUBAGENT_CONCURRENCY_PER_RUN"
          ),
        }),
  }
}

function parseWorkerConcurrencyEntry(value: string): {
  readonly workerKind: WorkerKind
  readonly concurrency: number
} {
  const separator = value.indexOf("=")
  if (separator <= 0 || separator !== value.lastIndexOf("=")) {
    throw invalidWorkerConcurrencyEntry(value)
  }

  const workerKind = value.slice(0, separator).trim()
  const configured = value.slice(separator + 1).trim()
  if (!isWorkerKind(workerKind)) {
    throw new Error(
      `[SixbCLI] Unknown worker concurrency kind '${workerKind || value}'. Available: ${WORKER_KINDS.join(", ")}.`
    )
  }

  return {
    workerKind,
    concurrency: parseConcurrency(configured, `--concurrency ${workerKind}=<count>`),
  }
}

function parseConcurrency(value: string, source: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw invalidConcurrency(value, source)
  }

  const concurrency = Number(value)
  if (!Number.isSafeInteger(concurrency)) {
    throw invalidConcurrency(value, source)
  }
  return concurrency
}

function nonblank(value: string | undefined): string | undefined {
  return value?.trim() || undefined
}

function isWorkerKind(value: string): value is WorkerKind {
  return WORKER_KINDS.some((kind) => kind === value)
}

function invalidConcurrency(value: string, source: string): Error {
  return new Error(
    `[SixbCLI] Invalid worker concurrency '${value}'. Use a positive integer with ${source}.`
  )
}

function invalidWorkerConcurrencyEntry(value: string): Error {
  return new Error(
    `[SixbCLI] Invalid worker concurrency '${value}'. Use a repeatable kind=count value like ` +
      "--concurrency agent=4 --concurrency sync=2."
  )
}
