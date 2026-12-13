import {
  DEFAULT_COMPUTE_CONCURRENCY,
  DEFAULT_REALTIME_CONCURRENCY,
  isWorkerSize,
  WORKER_CLASS_OF,
  WORKER_CLASSES,
  WORKER_KINDS,
  WORKER_SIZES,
  type WorkerClass,
  type WorkerKind,
  type WorkerSize,
} from "@sixb/core/internal/workers"
import { SixbCliError } from "./errors"

export type RequestedWorkerClass = "all" | WorkerClass

export interface ResolvedWorkerCliOptions {
  readonly workerClass: RequestedWorkerClass
  readonly kinds: readonly WorkerKind[] | undefined
  readonly sizes: readonly WorkerSize[] | undefined
  readonly realtimeConcurrency: number
  readonly computeConcurrency: number
  readonly idleTimeoutMs: number | undefined
  readonly maxJobs: number | undefined
}

const VALID_CLASSES: readonly RequestedWorkerClass[] = ["all", ...WORKER_CLASSES]
const VALID_SIZE_NAMES = Object.keys(WORKER_SIZES).join(", ")

export function parseWorkerClass(value: string | undefined): RequestedWorkerClass {
  const raw = value?.trim()
  if (!raw) return "all"
  if ((VALID_CLASSES as readonly string[]).includes(raw)) return raw as RequestedWorkerClass
  throw new SixbCliError(
    `[SixbCLI] Unknown worker class '${raw}'. Use one of: ${VALID_CLASSES.join(", ")}.`
  )
}

export function parseWorkerKinds(value: string | undefined): readonly WorkerKind[] | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    throw new SixbCliError(
      `[SixbCLI] --kinds must name at least one worker kind. Available: ${WORKER_KINDS.join(", ")}.`
    )
  }

  const seen = new Set<WorkerKind>()
  for (const part of parts) {
    if (part === "action") {
      throw new SixbCliError(
        "[SixbCLI] 'action' is no longer a worker kind: Actions run in the process that requests them."
      )
    }
    if (part === "branches") {
      throw new SixbCliError(
        "[SixbCLI] 'branches' is not a job worker kind. Start preview branches with `sixb serve branches`."
      )
    }
    if (!(WORKER_KINDS as readonly string[]).includes(part)) {
      throw new SixbCliError(
        `[SixbCLI] Unknown worker kind '${part}'. Available: ${WORKER_KINDS.join(", ")}.`
      )
    }
    seen.add(part as WorkerKind)
  }
  return [...seen]
}

export function parseWorkerSizes(value: string | undefined): readonly WorkerSize[] | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    throw new SixbCliError(
      `[SixbCLI] --size must name at least one size. Available: ${VALID_SIZE_NAMES}.`
    )
  }

  const seen = new Set<WorkerSize>()
  for (const part of parts) {
    if (!isWorkerSize(part)) {
      throw new SixbCliError(
        `[SixbCLI] Unknown worker size '${part}'. Available: ${VALID_SIZE_NAMES}.`
      )
    }
    seen.add(part)
  }
  return [...seen]
}

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i

export function parseDurationMs(value: string | undefined, label: string): number | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const match = DURATION_PATTERN.exec(raw)
  if (!match) {
    throw new SixbCliError(
      `[SixbCLI] Invalid ${label} '${raw}'. Use a duration such as 60s, 5m, or 500ms.`
    )
  }
  const amount = Number(match[1])
  const unit = (match[2] ?? "s").toLowerCase()
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000
  const ms = Math.round(amount * multiplier)
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new SixbCliError(`[SixbCLI] ${label} must be greater than zero.`)
  }
  return ms
}

export function parsePositiveIntOption(
  value: string | undefined,
  label: string
): number | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  if (!/^\d+$/.test(raw)) {
    throw new SixbCliError(`[SixbCLI] ${label} must be a positive integer, received '${raw}'.`)
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new SixbCliError(`[SixbCLI] ${label} must be a positive integer, received '${raw}'.`)
  }
  return parsed
}

/** Which classes the requested `--class` and `--kinds` options span. */
export function classesForSelection(
  workerClass: RequestedWorkerClass,
  kinds: readonly WorkerKind[] | undefined
): ReadonlySet<WorkerClass> {
  if (kinds && kinds.length > 0) {
    const selected = new Set<WorkerClass>()
    for (const kind of kinds) {
      const cls = WORKER_CLASS_OF[kind]
      if (workerClass === "all" || workerClass === cls) {
        selected.add(cls)
      }
    }
    return selected
  }
  return workerClass === "all" ? new Set(["realtime", "compute"]) : new Set([workerClass])
}

export function resolveUnifiedWorkerOptions(input: {
  readonly workerClass?: string
  readonly kinds?: string
  readonly size?: string
  readonly concurrency?: string
  readonly realtimeConcurrency?: string
  readonly computeConcurrency?: string
  readonly idleTimeout?: string
  readonly maxJobs?: string
}): ResolvedWorkerCliOptions {
  const workerClass = parseWorkerClass(input.workerClass)
  const kinds = parseWorkerKinds(input.kinds)
  const sizes = parseWorkerSizes(input.size)
  const idleTimeoutMs = parseDurationMs(input.idleTimeout, "--idle-timeout")
  const maxJobs = parsePositiveIntOption(input.maxJobs, "--max-jobs")

  if (kinds && workerClass !== "all") {
    const mismatched = kinds.filter((kind) => WORKER_CLASS_OF[kind] !== workerClass)
    if (mismatched.length > 0) {
      throw new SixbCliError(
        `[SixbCLI] --kinds (${mismatched.join(", ")}) do not belong to --class ${workerClass}.`
      )
    }
  }

  const classes = classesForSelection(workerClass, kinds)
  const scalar = parsePositiveIntOption(input.concurrency, "--concurrency")
  const realtimeExplicit = parsePositiveIntOption(
    input.realtimeConcurrency,
    "--realtime-concurrency"
  )
  const computeExplicit = parsePositiveIntOption(input.computeConcurrency, "--compute-concurrency")

  if (scalar !== undefined && classes.size > 1) {
    throw new SixbCliError(
      "[SixbCLI] --concurrency is ambiguous when running both realtime and compute classes.",
      {
        remediation:
          "Use --realtime-concurrency and --compute-concurrency, or narrow with --class realtime|compute.",
      }
    )
  }

  const realtimeConcurrency =
    realtimeExplicit ??
    (classes.size === 1 && classes.has("realtime") && scalar !== undefined
      ? scalar
      : DEFAULT_REALTIME_CONCURRENCY)
  const computeConcurrency =
    computeExplicit ??
    (classes.size === 1 && classes.has("compute") && scalar !== undefined
      ? scalar
      : DEFAULT_COMPUTE_CONCURRENCY)

  return {
    workerClass,
    kinds,
    sizes,
    realtimeConcurrency,
    computeConcurrency,
    idleTimeoutMs,
    maxJobs,
  }
}

/**
 * Sets default `SIXB_WORKER_SIZE`, `SIXB_WORKER_DUCKDB_DEDICATED`, and `SIXB_PG_POOL_MAX` before
 * importing `sixb.config.ts`, without overriding values already set in `env`.
 */
export function configureWorkerProcessEnv(
  resolved: ResolvedWorkerCliOptions,
  env: Record<string, string | undefined> = process.env
): void {
  const classes = classesForSelection(resolved.workerClass, resolved.kinds)

  if (!env.SIXB_WORKER_SIZE && resolved.sizes && resolved.sizes.length === 1) {
    env.SIXB_WORKER_SIZE = resolved.sizes[0]
  }

  if (
    env.SIXB_WORKER_DUCKDB_DEDICATED === undefined &&
    classes.size === 1 &&
    classes.has("compute") &&
    resolved.computeConcurrency === 1
  ) {
    env.SIXB_WORKER_DUCKDB_DEDICATED = "1"
  }

  if (!env.SIXB_PG_POOL_MAX) {
    const slots =
      (classes.has("realtime") ? resolved.realtimeConcurrency : 0) +
      (classes.has("compute") ? resolved.computeConcurrency : 0)
    env.SIXB_PG_POOL_MAX = String(Math.min(10, Math.max(4, slots + 2)))
  }
}

/** Sets a default Postgres pool size for non-worker roles before importing `sixb.config.ts`. */
export function configureRolePoolEnv(
  defaultPoolMax: number,
  env: Record<string, string | undefined> = process.env
): void {
  if (!env.SIXB_PG_POOL_MAX) {
    env.SIXB_PG_POOL_MAX = String(defaultPoolMax)
  }
}
