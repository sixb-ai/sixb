import { AgentWorker, agentJobHandlers } from "@sixb/agent-worker"
import { migrateStorage } from "@sixb/core"
import { ACTION_RUN_DRAIN_TIMEOUT_MS, drainActionRuns } from "@sixb/core/internal/actions"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import {
  getProjectionDispatchDescriptors,
  ProjectionRunDispatcher,
} from "@sixb/core/internal/projections"
import { getDatasetIngestRuntime, setApiPublicOrigin } from "@sixb/core/internal/runtime"
import { checkPipelineMarkings, getAppliedMarkings } from "@sixb/core/internal/security"
import { SyncRunDispatcher } from "@sixb/core/internal/syncs"
import { JobWorker, type Worker } from "@sixb/core/internal/workers"
import { WorkflowRunDispatcher, workflowConcurrencyLimits } from "@sixb/core/internal/workflows"
import { assertLakeDatasetDefinitionsCompatible } from "@sixb/core/lake-storage"
import { LakeWorker } from "@sixb/lake-worker"
import {
  type CompileRoutesDiagnostic,
  compileRoutesWithDiagnostics,
  createMaintenancePasses,
  OrchestratorWorker,
} from "@sixb/orchestrator"
import { PipelineWorker } from "@sixb/pipeline-worker"
import { ProjectionWorker, vectorIndexingJobHandlers } from "@sixb/projection-worker"
import { RenderWorker } from "@sixb/render-worker"
import { SyncWorker } from "@sixb/sync-worker"
import { WorkflowWorker } from "@sixb/workflow-worker"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"
import { stopQuietly } from "./role-lifecycle"
import type { WorkerConcurrency } from "./worker-registry"
import {
  agentRuntimeRequired,
  agentWorkerRequired,
  lakeWorkerRequired,
  renderWorkerRequired,
} from "./worker-registry"

export function waitForWorkerFailure(worker: Worker | null | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    worker?.wait().catch(reject)
  })
}

async function closeProvider(provider: { close?(): void | Promise<void> }): Promise<void> {
  await provider.close?.()
}

export interface RunningSixbRuntime {
  readonly syncWorker: SyncWorker | null
  readonly lakeWorker: LakeWorker | null
  readonly renderWorker: RenderWorker | null
  readonly agentWorker: AgentWorker | null
  readonly projectionWorker: ProjectionWorker | null
  readonly pipelineWorker: PipelineWorker | null
  readonly workflowWorker: WorkflowWorker | null
  readonly orchestratorWorker: OrchestratorWorker | null
  readonly warnings: readonly string[]
  waitForWorkerFailure(): Promise<never>
  stop(): Promise<void>
}

export interface StartSixbRuntimeOptions {
  readonly cohostWorkers?: boolean
  /**
   * The API this process serves. Agent turns call it from their sandbox, so a co-hosted agent
   * worker starts only once it listens and stops before it closes.
   */
  readonly api?: RuntimeApiServer
  readonly agentApiBaseUrl?: string
  readonly workerConcurrency?: WorkerConcurrency
  readonly subagentConcurrency?: number
  readonly subagentConcurrencyPerRun?: number
}

export interface RuntimeApiServer {
  start(): Promise<void>
  stop(): Promise<void>
}

export interface RunningOrchestratorRuntime {
  readonly orchestratorWorker: OrchestratorWorker | null
  readonly warnings: readonly string[]
  waitForWorkerFailure(): Promise<never>
  stop(): Promise<void>
}

/**
 * Tell a worker process's host where the API is reachable, so the code it runs can hand out URLs
 * a third party will fetch (`blobs.createDownloadUrl()`). The API process needs no call: the
 * server records the origin it serves. Without one, those calls fail and name the variable.
 */
export function recordApiPublicOrigin(sixb: LoadedSixbHost, value: string | undefined): void {
  const origin = configuredOrigin(value, "SIXB_PUBLIC_ORIGIN", "public origin")
  if (origin) setApiPublicOrigin(sixb, origin)
}

/**
 * `sixb dev`'s migration: there is no old release to protect, so a narrowing whose data fits is
 * recorded at once, and one whose data doesn't is a warning that leaves the recorded shape as it
 * was, for a migration added later to apply to.
 */
export async function migrateRuntimeStorage(sixb: LoadedSixbHost): Promise<void> {
  await migrateStorage(sixb.storage, {
    projectId: sixb.id,
    ontology: sixb.definitions.ontology,
    migrations: sixb.definitions.migrations.list(),
    projections: sixb.definitions.projections,
    security: sixb.definitions.security,
    ontologyShapes: "dev",
  })
}

export async function checkRuntimeLakeDefinitions(sixb: LoadedSixbHost): Promise<void> {
  await assertLakeDatasetDefinitionsCompatible({
    lakeStorage: sixb.lakeStorage,
    definitions: sixb.definitions.datasets.list(),
  })
}

/** Derives the markings SQL steps give their outputs and checks every projection against them. */
export async function checkRuntimePipelineMarkings(sixb: LoadedSixbHost): Promise<void> {
  await checkPipelineMarkings({ definitions: sixb.definitions, lakeStorage: sixb.lakeStorage })
}

/**
 * What the dataset versions projections applied add to the code's markings, one line per
 * projection: properties that keep a marking, and object types or links readers cannot read,
 * until the projection applies a version the code allows. Reads the projections' active sources.
 */
export async function readAppliedMarkingNotices(sixb: LoadedSixbHost): Promise<readonly string[]> {
  const { notices } = await getAppliedMarkings(sixb).current()
  return notices.map((notice) => notice.message)
}

export async function stopSixbProviders(sixb: LoadedSixbHost): Promise<void> {
  // Actions run inside the request that asked for them, and a client that disconnects does not stop
  // them: refuse new ones and give those in flight, and the effects they start, time to finish
  // before closing what they use. A run is recorded only when it ends, so one cut short leaves no
  // record, and a retry under the same run id runs it again.
  await stopQuietly(() => drainActionRuns(sixb, ACTION_RUN_DRAIN_TIMEOUT_MS))
  await stopQuietly(() => flushSixbErrors(sixb))
  await stopQuietly(() => sixb.closeConnectors())
  // Stop tracked outbox publication before closing the storage it claims from.
  await stopQuietly(() => sixb.closeBroker())
  // The final outbox drain can report delivery failures after the initial error flush.
  await stopQuietly(() => flushSixbErrors(sixb))
  await stopQuietly(() => closeProvider(sixb.storage))
  await stopQuietly(() => closeProvider(sixb.lakeStorage))
  await stopQuietly(() => sixb.closeBlobs())
  await stopQuietly(() => sixb.closeLogger())
}

export async function startOrchestratorRuntime(
  sixb: LoadedSixbHost
): Promise<RunningOrchestratorRuntime> {
  const projections = getProjectionDispatchDescriptors(sixb)
  const { routes, diagnostics } = compileRoutesWithDiagnostics({
    schedules: sixb.definitions.schedules.list(),
    syncs: sixb.definitions.syncs.list(),
    pipelines: sixb.definitions.pipelines.list(),
    projections,
    workflows: sixb.definitions.workflows.list(),
  })
  const warnings = diagnostics.map(formatRouteDiagnosticWarning)
  const dispatchers = {
    syncs: new SyncRunDispatcher(sixb),
    pipelines: new PipelineRunDispatcher(sixb),
    projections: new ProjectionRunDispatcher(sixb),
    workflows: new WorkflowRunDispatcher(sixb),
  }

  const { projectionRuns, pipelineRuns, datasetIngest } = sixb.storage
  if (projections.length > 0 && !projectionRuns) {
    throw new Error("[SixbCLI] Projection dispatch requires storage.projectionRuns.")
  }

  let orchestratorWorker: OrchestratorWorker | null = null
  if (routes.size > 0) {
    orchestratorWorker = new OrchestratorWorker({
      projectId: sixb.id,
      events: sixb.events,
      routes,
      dispatchers,
      reporter: sixb,
    })
    await orchestratorWorker.start()
  }

  // Runs with or without routes: every project commits events, and cron emits what routes consume.
  const maintenance = sixb.startMaintenance(
    createMaintenancePasses({
      projectId: sixb.id,
      routes,
      dispatchers,
      lakeStorage: sixb.lakeStorage,
      ...(projectionRuns ? { projectionRuns } : {}),
      ...(pipelineRuns ? { pipelineRuns } : {}),
      ...(datasetIngest && getDatasetIngestRuntime(sixb).enabled
        ? { ingest: { inbox: datasetIngest, jobs: sixb.storage.jobs, reporter: sixb } }
        : {}),
      ...(hasRecoverableRuns(sixb)
        ? {
            runs: {
              storage: sixb.storage,
              events: sixb.events,
              workflowConcurrencyLimits: workflowConcurrencyLimits(
                sixb.definitions.workflows.list()
              ),
            },
          }
        : {}),
    })
  )

  return {
    orchestratorWorker,
    warnings,
    waitForWorkerFailure() {
      return waitForWorkerFailure(orchestratorWorker)
    },
    async stop() {
      await stopQuietly(() => maintenance.stop())
      await stopQuietly(() => orchestratorWorker?.stop() ?? Promise.resolve())
    },
  }
}

/** A project with none of these has no run a worker can lose, and pays for no look at them. */
function hasRecoverableRuns({ definitions }: LoadedSixbHost): boolean {
  return [
    definitions.syncs,
    definitions.pipelines,
    definitions.workflows,
    definitions.projections,
  ].some((registry) => registry.list().length > 0)
}

/**
 * Starts the background runtimes owned by the CLI host.
 *
 * Startup order (consumers before producers):
 *   1. ProjectionWorker (claims runs from storage)
 *   2. PipelineWorker (claims runs from storage)
 *   3. WorkflowWorker (claims runs from storage)
 *   4. SyncWorker (claims runs from storage)
 *   5. LakeWorker and RenderWorker (claim jobs from storage)
 *   6. Orchestrator (subscribes to events, queues runs, runs cron and the maintenance loop, and
 *      the model-call and indexing jobs)
 *   7. API server, when this process serves it
 *   8. AgentWorker (claims turns and workflow agent nodes from storage; its turns call the API)
 *
 * Shutdown order (producers before consumers):
 *   1. AgentWorker (ends its turns while the API still answers them)
 *   2. API server
 *   3. Orchestrator (stops cron, drains pending dispatches)
 *   4. RenderWorker and LakeWorker
 *   5. SyncWorker
 *   6. WorkflowWorker
 *   7. PipelineWorker
 *   8. ProjectionWorker
 *   9. Runtime providers (connectors, broker)
 */
export async function startSixbRuntime(
  sixb: LoadedSixbHost,
  options: StartSixbRuntimeOptions = {}
): Promise<RunningSixbRuntime> {
  let orchestratorRuntime: RunningOrchestratorRuntime | null = null
  let syncWorker: SyncWorker | null = null
  let lakeWorker: LakeWorker | null = null
  let renderWorker: RenderWorker | null = null
  let agentWorker: AgentWorker | null = null
  let pipelineWorker: PipelineWorker | null = null
  let workflowWorker: WorkflowWorker | null = null
  let orchestratorWorker: OrchestratorWorker | null = null
  let agentJobsWorker: JobWorker | null = null
  let indexingWorker: JobWorker | null = null
  let projectionWorker: ProjectionWorker | null = null
  const warnings: string[] = []

  async function stop() {
    await stopQuietly(() => agentWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => renderWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => options.api?.stop() ?? Promise.resolve())
    await stopQuietly(() => orchestratorRuntime?.stop() ?? Promise.resolve())
    await stopQuietly(() => agentJobsWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => indexingWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => lakeWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => syncWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => workflowWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => pipelineWorker?.stop() ?? Promise.resolve())
    await stopQuietly(() => projectionWorker?.stop() ?? Promise.resolve())
    await stopSixbProviders(sixb)
  }

  try {
    // Own providers from the first startup phase, including preflight failures.
    await migrateRuntimeStorage(sixb)
    await checkRuntimeLakeDefinitions(sixb)
    await checkRuntimePipelineMarkings(sixb)

    if (options.cohostWorkers) {
      // Constructed here so a configuration error stops startup early; started last, below.
      if (agentWorkerRequired(sixb)) {
        agentWorker = new AgentWorker(sixb, {
          apiBaseUrl: agentRuntimeRequired(sixb.definitions)
            ? requireAgentApiBaseUrl(options.agentApiBaseUrl)
            : undefined,
          concurrency: options.workerConcurrency?.agent,
          subagentConcurrency: options.subagentConcurrency,
          subagentConcurrencyPerRun: options.subagentConcurrencyPerRun,
        })
      }

      const projectionCount = sixb.definitions.projections.list().length
      if (projectionCount > 0) {
        projectionWorker = new ProjectionWorker(sixb, {
          concurrency: options.workerConcurrency?.projection,
        })
        await projectionWorker.start()
      }

      if (sixb.definitions.pipelines.list().length > 0) {
        pipelineWorker = new PipelineWorker(sixb, {
          concurrency: options.workerConcurrency?.pipeline,
        })
        await pipelineWorker.start()
      }

      if (sixb.definitions.workflows.list().length > 0) {
        workflowWorker = new WorkflowWorker(sixb, {
          concurrency: options.workerConcurrency?.workflow,
        })
        await workflowWorker.start()
      }

      if (sixb.definitions.syncs.list().length > 0) {
        syncWorker = new SyncWorker(sixb, { concurrency: options.workerConcurrency?.sync })
        await syncWorker.start()
      }

      if (lakeWorkerRequired(sixb)) {
        lakeWorker = new LakeWorker(sixb, { concurrency: options.workerConcurrency?.lake })
        await lakeWorker.start()
      }

      if (renderWorkerRequired(sixb)) {
        renderWorker = new RenderWorker(sixb, { concurrency: options.workerConcurrency?.render })
      }

      const agentJobs = agentJobHandlers(sixb)
      if (Object.keys(agentJobs).length > 0) {
        agentJobsWorker = new JobWorker({
          projectId: sixb.id,
          jobs: sixb.storage.jobs,
          kinds: agentJobs,
          slots: options.workerConcurrency?.["agent-jobs"] ?? 4,
        })
        await agentJobsWorker.start()
      }

      const indexingJobs = vectorIndexingJobHandlers(sixb)
      if (Object.keys(indexingJobs).length > 0) {
        indexingWorker = new JobWorker({
          projectId: sixb.id,
          jobs: sixb.storage.jobs,
          kinds: indexingJobs,
          slots: options.workerConcurrency?.indexing ?? 4,
        })
        await indexingWorker.start()
      }

      orchestratorRuntime = await startOrchestratorRuntime(sixb)
      orchestratorWorker = orchestratorRuntime.orchestratorWorker
      warnings.push(...orchestratorRuntime.warnings)
    }

    await options.api?.start()
    await agentWorker?.start()
    await renderWorker?.start()
  } catch (error) {
    await stop()
    throw error
  }

  const activeWorkers = (): Worker[] => {
    const workers: Worker[] = []
    if (syncWorker) workers.push(syncWorker)
    if (lakeWorker) workers.push(lakeWorker)
    if (renderWorker) workers.push(renderWorker)
    if (agentWorker) workers.push(agentWorker)
    if (projectionWorker) workers.push(projectionWorker)
    if (pipelineWorker) workers.push(pipelineWorker)
    if (workflowWorker) workers.push(workflowWorker)
    if (orchestratorWorker) workers.push(orchestratorWorker)
    if (agentJobsWorker) workers.push(agentJobsWorker)
    if (indexingWorker) workers.push(indexingWorker)
    return workers
  }

  return {
    syncWorker,
    lakeWorker,
    renderWorker,
    agentWorker,
    projectionWorker,
    pipelineWorker,
    workflowWorker,
    orchestratorWorker,
    warnings,
    waitForWorkerFailure() {
      return Promise.race(activeWorkers().map(waitForWorkerFailure))
    },
    stop,
  }
}

function formatRouteDiagnosticWarning(diagnostic: CompileRoutesDiagnostic): string {
  switch (diagnostic.type) {
    case "workflow.schedule.input-required":
      return `[Sixb] Workflow '${diagnostic.workflowId}' is scheduled but has non-empty input (${diagnostic.inputFields.join(", ")}); it was not auto-routed.`
    case "schedule.reference.unknown":
      return `[Sixb] ${diagnostic.consumerKind} '${diagnostic.consumerId}' references unknown schedule '${diagnostic.scheduleId}'; it was not auto-routed.`
  }
}

function requireAgentApiBaseUrl(value: string | undefined): string {
  const trimmed = value?.trim()
  if (!trimmed) {
    throw new Error("[SixbCLI] Agent workers require an API public origin.")
  }
  return trimmed
}
