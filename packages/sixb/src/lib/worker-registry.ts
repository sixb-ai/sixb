import { AgentWorker, agentJobHandlers } from "@sixb/agent-worker"
import { BranchWorker } from "@sixb/branch-worker"
import { getDatasetIngestRuntime, getLakeRetentionRuntime } from "@sixb/core/internal/runtime"
import {
  JobWorker,
  WORKER_CLASS_OF,
  WORKER_KINDS,
  type WorkerKind,
  type WorkSource,
} from "@sixb/core/internal/workers"
import { LakeWorker } from "@sixb/lake-worker"
import { PipelineWorker } from "@sixb/pipeline-worker"
import { ProjectionWorker, vectorIndexingJobHandlers } from "@sixb/projection-worker"
import { RenderWorker } from "@sixb/render-worker"
import { SyncWorker } from "@sixb/sync-worker"
import { WorkflowWorker } from "@sixb/workflow-worker"
import { branchProductionEnv } from "./branch-production-env"
import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"
import type { RequestedWorkerClass } from "./worker-options"

export { WORKER_KINDS, type WorkerKind }

export type WorkerConcurrency = Readonly<Partial<Record<WorkerKind, number>>>

export interface WorkerSourceCreationOptions {
  readonly agentApiBaseUrl?: string
  readonly subagentConcurrency?: number
  readonly subagentConcurrencyPerRun?: number
}

interface SourceFactory {
  readonly create: (
    sixb: LoadedSixbHost,
    options: WorkerSourceCreationOptions,
    selectedKinds: ReadonlySet<WorkerKind>
  ) => WorkSource | null
  readonly isApplicable: (sixb: LoadedSixbHost) => boolean
  readonly unmetRequirement?: (
    options: WorkerSourceCreationOptions,
    agentApiRequired: boolean
  ) => string | null
}

const AGENT_ORIGIN_REQUIRED =
  "requires --public-origin or SIXB_PUBLIC_ORIGIN (agent workers call the API)"

const RENDER_ORIGIN_REQUIRED =
  "requires --public-origin or SIXB_PUBLIC_ORIGIN (render sandboxes fetch their files from the API)"

const sourceFactories: Record<WorkerKind, SourceFactory> = {
  agent: {
    isApplicable: (sixb) => agentWorkerRequired(sixb),
    create: (sixb, options) =>
      new AgentWorker(sixb, {
        apiBaseUrl: agentRuntimeRequired(sixb.definitions)
          ? resolveAgentApiBaseUrl(options.agentApiBaseUrl)
          : undefined,
        subagentConcurrency: options.subagentConcurrency,
        subagentConcurrencyPerRun: options.subagentConcurrencyPerRun,
      }).asWorkSource(),
    unmetRequirement: (options, agentApiRequired) =>
      !agentApiRequired || apiPublicOrigin(options.agentApiBaseUrl) ? null : AGENT_ORIGIN_REQUIRED,
  },
  workflow: {
    isApplicable: (sixb) => sixb.definitions.workflows.list().length > 0,
    create: (sixb) => new WorkflowWorker(sixb).asWorkSource(),
  },
  render: {
    isApplicable: (sixb) => renderWorkerRequired(sixb),
    create: (sixb, _options, selectedKinds) =>
      new RenderWorker(sixb).asWorkSource({
        kind: "render",
        class: "realtime",
        what: "a render job",
        ...(selectedKinds.has("agent")
          ? { maxSlots: (poolSlots) => Math.max(1, Math.floor(poolSlots / 2)) }
          : {}),
      }),
    unmetRequirement: (options) =>
      apiPublicOrigin(options.agentApiBaseUrl) ? null : RENDER_ORIGIN_REQUIRED,
  },
  "agent-jobs": {
    isApplicable: (sixb) => Object.keys(agentJobHandlers(sixb)).length > 0,
    create: (sixb, _options, selectedKinds) => {
      const kinds = agentJobHandlers(sixb)
      if (Object.keys(kinds).length === 0) return null
      return new JobWorker({
        projectId: sixb.id,
        jobs: sixb.storage.jobs,
        kinds,
      }).asWorkSource({
        kind: "agent-jobs",
        class: "realtime",
        what: "an agent job",
        ...(selectedKinds.has("agent")
          ? { maxSlots: (poolSlots) => Math.max(1, Math.floor(poolSlots / 2)) }
          : {}),
      })
    },
  },
  sync: {
    isApplicable: (sixb) => sixb.definitions.syncs.list().length > 0,
    create: (sixb) =>
      new SyncWorker(sixb).asWorkSource({
        kind: "sync",
        class: "compute",
        sized: true,
        what: "a sync run",
      }),
  },
  pipeline: {
    isApplicable: (sixb) => sixb.definitions.pipelines.list().length > 0,
    create: (sixb) =>
      new PipelineWorker(sixb).asWorkSource({
        kind: "pipeline",
        class: "compute",
        sized: true,
        what: "a pipeline run",
      }),
  },
  projection: {
    isApplicable: (sixb) => sixb.definitions.projections.list().length > 0,
    create: (sixb) =>
      new ProjectionWorker(sixb).asWorkSource({
        kind: "projection",
        class: "compute",
        sized: false,
        what: "a projection run",
      }),
  },
  lake: {
    isApplicable: (sixb) => lakeWorkerRequired(sixb),
    create: (sixb) =>
      new LakeWorker(sixb).asWorkSource({
        kind: "lake",
        class: "compute",
        what: "a lake job",
      }),
  },
  indexing: {
    isApplicable: (sixb) => Object.keys(vectorIndexingJobHandlers(sixb)).length > 0,
    create: (sixb) => {
      const kinds = vectorIndexingJobHandlers(sixb)
      if (Object.keys(kinds).length === 0) return null
      return new JobWorker({
        projectId: sixb.id,
        jobs: sixb.storage.jobs,
        kinds,
      }).asWorkSource({
        kind: "indexing",
        class: "compute",
        what: "a vector indexing job",
      })
    },
  },
}

/** Every worker kind applicable to the loaded project, filtered by optional `--class`. */
export function resolveApplicableWorkerKinds(
  sixb: LoadedSixbHost,
  workerClass: RequestedWorkerClass = "all"
): readonly WorkerKind[] {
  return WORKER_KINDS.filter(
    (kind) =>
      (workerClass === "all" || WORKER_CLASS_OF[kind] === workerClass) &&
      sourceFactories[kind].isApplicable(sixb)
  )
}

/** Checks that every selected kind's startup requirements are met before migrating storage. */
export function assertWorkerKindsReady(input: {
  readonly sixb: LoadedSixbHost
  readonly kinds: readonly WorkerKind[]
  readonly options: WorkerSourceCreationOptions
  readonly autoSelected: boolean
  readonly command?: string
}): void {
  const apiRequired = agentRuntimeRequired(input.sixb.definitions)
  const unmet = input.kinds
    .map((kind) => ({
      kind,
      reason: sourceFactories[kind].unmetRequirement?.(input.options, apiRequired) ?? null,
    }))
    .filter((entry): entry is { kind: WorkerKind; reason: string } => entry.reason !== null)

  if (unmet.length === 0) return

  const command = input.command ?? "sixb serve worker"
  const blocked = unmet.map((entry) => `${entry.kind} ${entry.reason}`).join("; ")
  const ready = input.kinds.filter((kind) => !unmet.some((entry) => entry.kind === kind))
  const readyNote =
    ready.length > 0
      ? ` No worker started, including the ${ready.length} that were ready (${ready.join(", ")}).`
      : ""
  const remediation =
    input.autoSelected && ready.length > 0
      ? `These were selected automatically from what the project registers. Fix the above, or ` +
        `narrow the kinds: \`${command} --kinds ${ready.join(",")}\`.`
      : undefined

  throw new SixbCliError(`[SixbCLI] \`${command}\` cannot start: ${blocked}.${readyNote}`, {
    remediation,
  })
}

/** Instantiates the {@link WorkSource} instances for the selected kinds. */
export function createWorkSources(
  sixb: LoadedSixbHost,
  kinds: readonly WorkerKind[],
  options: WorkerSourceCreationOptions = {}
): readonly WorkSource[] {
  const selected = new Set(kinds)
  const sources: WorkSource[] = []
  for (const kind of kinds) {
    const source = sourceFactories[kind].create(sixb, options, selected)
    if (source) sources.push(source)
  }
  return sources
}

/** Creates the standalone preview-branch controller for `sixb serve branches`. */
export function createBranchWorker(
  sixb: LoadedSixbHost,
  options: { readonly concurrency?: number; readonly publicOrigin?: string } = {}
): BranchWorker {
  const unmet = BranchWorker.unmetRequirement(sixb)
  if (unmet) {
    throw new SixbCliError(`[SixbCLI] \`sixb serve branches\` cannot start: it ${unmet}.`)
  }
  return new BranchWorker(sixb, {
    concurrency: options.concurrency,
    appPublicOrigin: apiPublicOrigin(options.publicOrigin) ?? undefined,
    productionEnv: branchProductionEnv(sixb.projectRoot),
  })
}

/** Requests stay queued while no worker claims them, which looks like an idle system. */
export function omittedWorkerWarnings(
  sixb: LoadedSixbHost,
  activeKinds: readonly WorkerKind[]
): readonly string[] {
  const omitted = (kind: WorkerKind) => !activeKinds.includes(kind)

  return [
    ...(omitted("lake") && getLakeRetentionRuntime(sixb).automatic
      ? [
          "Lake cleanup needs a lake worker and this worker does not run it: run `sixb serve worker --kinds lake`, or the lake keeps growing.",
        ]
      : []),
    ...(omitted("lake") && getDatasetIngestRuntime(sixb).enabled
      ? [
          "Ingested changes need a lake worker and this worker does not run it: run `sixb serve worker --kinds lake`, or they wait and never reach their dataset.",
        ]
      : []),
    ...(omitted("render") && renderWorkerRequired(sixb)
      ? [
          "Documents print to PDF and videos render to MP4 in a render worker, and this worker does not run it: run `sixb serve worker --kinds render`.",
        ]
      : []),
    ...(omitted("indexing") && Object.keys(vectorIndexingJobHandlers(sixb)).length > 0
      ? [
          "Vector search indexing needs an indexing worker and this worker does not run it: run `sixb serve worker --kinds indexing` (or `--class compute`).",
        ]
      : []),
  ]
}

export function lakeWorkerRequired(sixb: LoadedSixbHost): boolean {
  return getLakeRetentionRuntime(sixb).automatic || getDatasetIngestRuntime(sixb).enabled
}

/** Renders run in the project's sandboxes, so a project with none asks for none. */
export function renderWorkerRequired(sixb: LoadedSixbHost): boolean {
  return sixb.sandboxes !== undefined
}

/** An agent worker runs turns and workflow agent nodes, which need agent storage to wait in. */
export function agentWorkerRequired(sixb: LoadedSixbHost): boolean {
  return agentRuntimeRequired(sixb.definitions) && Boolean(sixb.storage.agents)
}

/**
 * Whether the project has anything an agent worker would run: either a language model for
 * conversations, or a workflow with an agent node.
 */
export function agentRuntimeRequired(definitions: LoadedSixbHost["definitions"]): boolean {
  return (
    definitions.models?.language !== undefined ||
    definitions.workflows
      .list()
      .some((workflow) => workflow.nodes.some((node) => node.type === "agent"))
  )
}

function apiPublicOrigin(value: string | undefined): string | null {
  return configuredOrigin(value, "SIXB_PUBLIC_ORIGIN", "public origin")
}

function resolveAgentApiBaseUrl(value: string | undefined): string {
  const apiBaseUrl = apiPublicOrigin(value)
  if (!apiBaseUrl) {
    throw new Error(`[SixbWorker] The agent worker ${AGENT_ORIGIN_REQUIRED}.`)
  }
  return apiBaseUrl
}
