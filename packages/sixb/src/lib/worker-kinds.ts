import { agentWorkerKind } from "@sixb/agent-worker"
import { branchWorkerKind } from "@sixb/branch-worker"
import type { WorkerBudget, WorkerKind, WorkerKindContext } from "@sixb/core/internal/workers"
import { lakeWorkerKind } from "@sixb/lake-worker"
import { pipelineWorkerKind } from "@sixb/pipeline-worker"
import { projectionWorkerKind } from "@sixb/projection-worker"
import { renderWorkerKind } from "@sixb/render-worker"
import { syncWorkerKind } from "@sixb/sync-worker"
import { workflowWorkerKind } from "@sixb/workflow-worker"
import { branchProductionEnv } from "./branch-production-env"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"

/**
 * Every kind of worker, in the order `sixb dev` starts them: consumers of runs before what
 * produces them. Each `*-worker` package defines its own.
 */
export const WORKER_KINDS: readonly WorkerKind[] = [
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
