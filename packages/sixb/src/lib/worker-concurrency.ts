import { BRANCH_NAME_ENV } from "@sixb/core/internal/runtime"
import { SixbCliError } from "./errors"
import { WORKER_TYPES, type WorkerConcurrency } from "./worker-registry"

/** `--concurrency` of `sixb serve agents`: turns at once. */
export function resolveAgentConcurrency(value: string | undefined): number | undefined {
  refuseRemovedVariables()
  return value === undefined ? undefined : parseConcurrency(value.trim(), "--concurrency <count>")
}

/**
 * `--concurrency <type>=<count>` of `sixb serve worker`, once per type it changes. A type named
 * twice takes the last.
 */
export function resolveWorkerConcurrency(values: readonly string[] = []): WorkerConcurrency {
  refuseRemovedVariables()
  if (values.some((value) => value.startsWith("agent="))) {
    throw new SixbCliError("[SixbCLI] `sixb serve worker` runs no agents.", {
      remediation: "Set theirs with `sixb serve agents --concurrency <count>`.",
    })
  }
  return parseEntries(values, WORKER_TYPES)
}

/** `--concurrency` of `sixb dev`, which runs the agents too: `agent=4` beside `sync=2`. */
export function resolveDevConcurrency(values: readonly string[] = []): {
  readonly agents: number | undefined
  readonly workers: WorkerConcurrency
} {
  refuseRemovedVariables()

  const { agent, ...workers } = parseEntries(values, ["agent", ...WORKER_TYPES])
  return { agents: agent, workers }
}

/**
 * The child agents that run at once: in this process, and for one turn. What is left out keeps the
 * worker's own default.
 */
export function resolveSubagentConcurrency(input: {
  readonly perWorker: string | undefined
  readonly perRun: string | undefined
}): { readonly subagentConcurrency?: number; readonly subagentConcurrencyPerRun?: number } {
  const perWorker = input.perWorker?.trim() ?? fromEnvironment("SIXB_SUBAGENT_CONCURRENCY")
  const perRun = input.perRun?.trim() ?? fromEnvironment("SIXB_SUBAGENT_CONCURRENCY_PER_RUN")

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

function parseEntries<Type extends string>(
  values: readonly string[],
  types: readonly Type[]
): Partial<Record<Type, number>> {
  const entries: Partial<Record<Type, number>> = {}

  for (const value of values) {
    const [name = "", count, ...rest] = value.split("=").map((part) => part.trim())
    if (!name || count === undefined || rest.length > 0) {
      throw new Error(
        `[SixbCLI] Invalid worker concurrency '${value}'. Use a repeatable type=count value like ` +
          "--concurrency pipeline=4 --concurrency sync=2."
      )
    }
    const type = types.find((candidate) => candidate === name)
    if (!type) {
      throw new Error(
        `[SixbCLI] Unknown worker concurrency type '${name}'. Available: ${types.join(", ")}.`
      )
    }

    entries[type] = parseConcurrency(count, `--concurrency ${type}=<count>`)
  }
  return entries
}

/** Each worker type had a variable of its own. Set, it would now change nothing. */
function refuseRemovedVariables(): void {
  for (const type of ["agent", ...WORKER_TYPES]) {
    const variable = `SIXB_${type.toUpperCase()}_WORKER_CONCURRENCY`
    if (!fromEnvironment(variable)) continue

    const [flag, setting] =
      type === "agent"
        ? ["sixb serve agents --concurrency <count>", "services.agents.concurrency"]
        : [`sixb serve worker --concurrency ${type}=<count>`, "services.workers.concurrency"]
    throw new SixbCliError(`[SixbCLI] ${variable} is no longer read.`, {
      remediation: `Remove it, and use \`${flag}\`, or \`${setting}\` in sixb.deploy.ts.`,
    })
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

/**
 * What the environment sets, but on a branch: production's values size production's processes, and a
 * branch's has fewer connections (`readConnectionBudget` in core).
 */
function fromEnvironment(variable: string): string | undefined {
  if (process.env[BRANCH_NAME_ENV]) return undefined

  return process.env[variable]?.trim() || undefined
}

function invalidConcurrency(value: string, source: string): Error {
  return new Error(
    `[SixbCLI] Invalid worker concurrency '${value}'. Use a positive integer with ${source}.`
  )
}
