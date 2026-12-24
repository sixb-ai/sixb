import { AgentWorker } from "@sixb/agent-worker"
import { BranchWorker } from "@sixb/branch-worker"
import { SILENT_STREAM_SINK } from "@sixb/core/internal/agents"
import { getDatasetIngestRuntime, getLakeRetentionRuntime } from "@sixb/core/internal/runtime"
import type { Worker } from "@sixb/core/internal/workers"
import { LakeWorker } from "@sixb/lake-worker"
import { PipelineWorker } from "@sixb/pipeline-worker"
import { ProjectionWorker } from "@sixb/projection-worker"
import { RenderWorker } from "@sixb/render-worker"
import { SyncWorker } from "@sixb/sync-worker"
import { WorkflowWorker } from "@sixb/workflow-worker"
import { branchProductionEnv } from "./branch-production-env"
import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"
import { isBrokerProcessLocal } from "./shareable-providers"

/**
 * What `sixb serve worker` runs, in the order it starts them: what consumes a run before what
 * produces one. Agents are apart, in `sixb serve agents`.
 */
export const WORKER_TYPES = [
  "projection",
  "pipeline",
  "workflow",
  "sync",
  "lake",
  "render",
  "branches",
] as const

export type WorkerType = (typeof WORKER_TYPES)[number]

export type WorkerConcurrency = Readonly<Partial<Record<WorkerType, number>>>
export type WorkerProcess = Worker & {
  readonly concurrency: number
  drain(timeoutMs?: number): Promise<boolean>
}

export interface WorkerCreationOptions {
  /** Where the API is reached: `--public-origin`, else `SIXB_PUBLIC_ORIGIN`. */
  readonly publicOrigin?: string
  readonly concurrency?: WorkerConcurrency
}

interface WorkerDefinition {
  /** Whether the project has work for it. */
  readonly needed: (sixb: LoadedSixbHost) => boolean
  readonly create: (sixb: LoadedSixbHost, options: WorkerCreationOptions) => WorkerProcess
  /**
   * Why it cannot start here, or `null` when it can. Asked before anything starts or migrates, so
   * the command names every reason at once.
   */
  readonly unmetRequirement?: (
    sixb: LoadedSixbHost,
    options: WorkerCreationOptions
  ) => string | null
}

const ORIGIN_REQUIRED = "requires --public-origin or SIXB_PUBLIC_ORIGIN"

const workerDefinitions: Record<WorkerType, WorkerDefinition> = {
  projection: {
    needed: (sixb) => sixb.definitions.projections.list().length > 0,
    create: (sixb, { concurrency }) =>
      new ProjectionWorker(sixb, { concurrency: concurrency?.projection }),
  },
  pipeline: {
    needed: (sixb) => sixb.definitions.pipelines.list().length > 0,
    create: (sixb, { concurrency }) =>
      new PipelineWorker(sixb, { concurrency: concurrency?.pipeline }),
  },
  workflow: {
    needed: (sixb) => sixb.definitions.workflows.list().length > 0,
    create: (sixb, { concurrency }) =>
      new WorkflowWorker(sixb, { concurrency: concurrency?.workflow }),
  },
  sync: {
    needed: (sixb) => sixb.definitions.syncs.list().length > 0,
    create: (sixb, { concurrency }) => new SyncWorker(sixb, { concurrency: concurrency?.sync }),
  },
  lake: {
    needed: (sixb) =>
      getLakeRetentionRuntime(sixb).automatic || getDatasetIngestRuntime(sixb).enabled,
    create: (sixb, { concurrency }) => new LakeWorker(sixb, { concurrency: concurrency?.lake }),
  },
  render: {
    // Renders run in the project's sandboxes, so a project with none asks for none.
    needed: (sixb) => sixb.sandboxes !== undefined,
    create: (sixb, { concurrency }) => new RenderWorker(sixb, { concurrency: concurrency?.render }),
    // Without the origin it would still print PDFs, and fail every job that fetches a file only
    // after its retries, where nobody looks.
    unmetRequirement: (_sixb, { publicOrigin }) =>
      apiPublicOrigin(publicOrigin)
        ? null
        : `${ORIGIN_REQUIRED} (render sandboxes fetch their files from the API)`,
  },
  branches: {
    // Production asks for it, with `--branches`, to run its git branches next to itself.
    needed: () => false,
    create: (sixb, { concurrency, publicOrigin }) =>
      new BranchWorker(sixb, {
        concurrency: concurrency?.branches,
        appPublicOrigin: apiPublicOrigin(publicOrigin) ?? undefined,
        productionEnv: branchProductionEnv(sixb.projectRoot),
      }),
    unmetRequirement: (sixb) => BranchWorker.unmetRequirement(sixb),
  },
}

/** The workers the project has work for, and the branch worker when asked. */
export function resolveWorkerTypes(
  sixb: LoadedSixbHost,
  options: { readonly branches?: boolean } = {}
): readonly WorkerType[] {
  return WORKER_TYPES.filter(
    (type) => workerDefinitions[type].needed(sixb) || (type === "branches" && options.branches)
  )
}

export function createWorker(
  sixb: LoadedSixbHost,
  type: WorkerType,
  options: WorkerCreationOptions = {}
): WorkerProcess {
  return workerDefinitions[type].create(sixb, options)
}

/**
 * Refuses a worker that cannot start whole, naming every reason at once: without one of its types,
 * jobs pile up in a queue nobody claims, which looks exactly like an idle system.
 */
export function assertWorkersCanStart(
  sixb: LoadedSixbHost,
  types: readonly WorkerType[],
  options: WorkerCreationOptions
): void {
  const unmet = types.flatMap((type) => {
    const reason = workerDefinitions[type].unmetRequirement?.(sixb, options)
    return reason ? [`${type} ${reason}`] : []
  })
  if (unmet.length === 0) return

  throw new SixbCliError(`[SixbCLI] \`sixb serve worker\` cannot start: ${unmet.join("; ")}.`)
}

export interface AgentWorkerOptions {
  /** Where agents reach the API: `--public-origin`, else `SIXB_PUBLIC_ORIGIN`. */
  readonly publicOrigin?: string
  readonly concurrency?: number
  readonly subagentConcurrency?: number
  readonly subagentConcurrencyPerRun?: number
  /** Whether the app runs in this process too, as in `sixb dev`. */
  readonly besideApp?: boolean
}

export function createAgentWorker(
  sixb: LoadedSixbHost,
  { publicOrigin, besideApp = false, ...options }: AgentWorkerOptions
): AgentWorker {
  const apiBaseUrl = apiPublicOrigin(publicOrigin)
  if (!apiBaseUrl) {
    throw new SixbCliError(
      `[SixbCLI] Agents call the API from their sandboxes, which ${ORIGIN_REQUIRED}.`
    )
  }

  return new AgentWorker(sixb, {
    ...options,
    apiBaseUrl,
    // An app elsewhere reads the answer from storage: live text would only fill this process's
    // memory.
    ...(!besideApp && isBrokerProcessLocal(sixb) ? { streamSink: SILENT_STREAM_SINK } : {}),
  })
}

/** Agents run turns and workflow agent nodes, which need agent storage to wait in. */
export function agentsNeeded(sixb: LoadedSixbHost): boolean {
  const { models, workflows } = sixb.definitions

  return (
    sixb.storage.agents !== undefined &&
    (models?.language !== undefined ||
      workflows.list().some((workflow) => workflow.nodes.some((node) => node.type === "agent")))
  )
}

function apiPublicOrigin(value: string | undefined): string | null {
  return configuredOrigin(value, "SIXB_PUBLIC_ORIGIN", "public origin")
}
