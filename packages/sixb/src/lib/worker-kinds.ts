import { agentWorkerKind } from "@sixb/agent-worker"
import { branchWorkerKind } from "@sixb/branch-worker"
import {
  OnDemandWorkers,
  sizesAskedFor,
  type WorkerBudget,
  type WorkerKind,
  type WorkerKindContext,
  type WorkerProvider,
} from "@sixb/core/internal/workers"
import { lakeWorkerKind } from "@sixb/lake-worker"
import { pipelineWorkerKind } from "@sixb/pipeline-worker"
import { projectionWorkerKind } from "@sixb/projection-worker"
import { renderWorkerKind } from "@sixb/render-worker"
import { syncWorkerKind } from "@sixb/sync-worker"
import { LocalWorkers } from "@sixb/workers-local"
import { workflowWorkerKind } from "@sixb/workflow-worker"
import { branchProductionEnv } from "./branch-production-env"
import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"

/**
 * Every kind of worker, in the order `sixb dev` starts them: consumers of runs before what
 * produces them. Each `*-worker` package defines its own.
 */
const WORKER_KINDS: readonly WorkerKind[] = [
  projectionWorkerKind,
  pipelineWorkerKind,
  workflowWorkerKind,
  syncWorkerKind,
  lakeWorkerKind,
  renderWorkerKind,
  agentWorkerKind,
  branchWorkerKind,
]

/** The kind `sixb worker <kind>` names, or an error that lists them. */
export function workerKindNamed(name: string | undefined): WorkerKind {
  const known = WORKER_KINDS.map((kind) => kind.kind)
  if (!name) {
    throw new Error(`[SixbWorker] Usage: sixb worker <${known.join("|")}> [--size <size>]`)
  }
  if (name === "action") {
    throw new Error(
      "[SixbWorker] 'action' is no longer a worker kind: Actions run in the process that requests " +
        "them (API, workflows, syncs). Remove it from the command."
    )
  }

  const kind = WORKER_KINDS.find((candidate) => candidate.kind === name)
  if (!kind) {
    throw new Error(`[SixbWorker] Unknown worker '${name}'. Available: ${known.join(", ")}`)
  }
  return kind
}

/** The kinds this project has work for. */
export function requiredWorkerKinds(sixb: LoadedSixbHost): readonly WorkerKind[] {
  return WORKER_KINDS.filter((kind) => kind.required(sixb))
}

/**
 * The kinds `sixb dev` runs in its own process: each the project has work for, but branches, which
 * copy production's data and run only beside production.
 */
export function cohostedWorkerKinds(sixb: LoadedSixbHost): readonly WorkerKind[] {
  return requiredWorkerKinds(sixb).filter((kind) => kind !== branchWorkerKind)
}

/**
 * What every kind's worker is built with here. The API's origin comes from the flag, else
 * `SIXB_API_PUBLIC_ORIGIN`; one that is not an origin throws, as it does for the API. A worker
 * started for one size passes its budget.
 */
export function workerKindContext(
  sixb: LoadedSixbHost,
  options: {
    readonly apiPublicOrigin?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly budget?: WorkerBudget
  } = {}
): WorkerKindContext {
  const env = options.env ?? process.env
  return {
    apiPublicOrigin:
      configuredOrigin(options.apiPublicOrigin, "SIXB_API_PUBLIC_ORIGIN", "API public origin") ??
      undefined,
    env,
    productionEnv: branchProductionEnv(sixb.projectRoot, env),
    ...(options.budget ? { budget: options.budget } : {}),
  }
}

/** Each kind of these that cannot run here, with why. */
export function unmetWorkerRequirements(
  sixb: LoadedSixbHost,
  kinds: readonly WorkerKind[],
  context: WorkerKindContext
): readonly { readonly kind: string; readonly reason: string }[] {
  return kinds.flatMap((kind) => {
    const reason = kind.unmetRequirement?.(sixb, context) ?? null
    return reason === null ? [] : [{ kind: kind.kind, reason }]
  })
}

/**
 * What the orchestrator starts workers with: the project's provider, else `LocalWorkers`, for
 * each kind the project has work for. Refuses, naming each, a kind that cannot run here and a size
 * the provider can never run, before anything starts.
 */
export function onDemandWorkers(
  sixb: LoadedSixbHost,
  options: { readonly entry: string }
): { readonly pass: OnDemandWorkers; readonly provider: WorkerProvider } | null {
  const kinds = requiredWorkerKinds(sixb).filter((kind) => kind.ready !== undefined)
  if (kinds.length === 0) return null

  const provider = sixb.workers ?? new LocalWorkers()
  const asked = [
    { size: "small" as const, owner: "Every worker" },
    ...sizesAskedFor(sixb.definitions),
  ]
  const refusals = [
    ...unmetWorkerRequirements(sixb, kinds, workerKindContext(sixb)).map(
      ({ kind, reason }) => `The ${kind} worker ${reason}.`
    ),
    ...asked.flatMap(({ size, owner }) => {
      const reason = provider.cannotRun(size)
      return reason === null ? [] : [`${owner} needs ${size}: ${reason}`]
    }),
  ]
  if (refusals.length > 0) {
    throw new SixbCliError(
      `[SixbCLI] The orchestrator cannot start workers:\n${refusals.map((line) => `  - ${line}`).join("\n")}`
    )
  }

  const pass = new OnDemandWorkers({
    host: sixb,
    kinds,
    provider,
    // Each worker runs the code and storage the orchestrator did, which migrated it already.
    args: (kind, size) => [
      "worker",
      kind,
      "--size",
      size,
      "--no-migrate",
      "--entry",
      options.entry,
    ],
  })
  return { pass, provider }
}
