import { agentJobHandlers, agentWorkerKind } from "@sixb/agent-worker"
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
import {
  JobWorker,
  type KindWorker,
  type OnDemandWorkers,
  type Worker,
  type WorkerProvider,
} from "@sixb/core/internal/workers"
import { WorkflowRunDispatcher, workflowConcurrencyLimits } from "@sixb/core/internal/workflows"
import { assertLakeDatasetDefinitionsCompatible } from "@sixb/core/lake-storage"
import {
  type CompileRoutesDiagnostic,
  compileRoutesWithDiagnostics,
  createMaintenancePasses,
  OrchestratorWorker,
} from "@sixb/orchestrator"
import { vectorIndexingJobHandlers } from "@sixb/projection-worker"
import type { LoadedSixbHost } from "./loadSixb"
import { configuredOrigin } from "./public-origin"
import { stopQuietly } from "./role-lifecycle"
import { cohostedWorkerKinds, unmetWorkerRequirements, workerKindContext } from "./worker-kinds"

export function waitForWorkerFailure(worker: Worker | null | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    worker?.wait().catch(reject)
  })
}

async function closeProvider(provider: { close?(): void | Promise<void> }): Promise<void> {
  await provider.close?.()
}

/** A co-hosted worker, under its kind's name. */
export interface CohostedWorker {
  readonly kind: string
  readonly worker: KindWorker
}

export interface RunningSixbRuntime {
  /** Every kind the project has work for, in the order they started. */
  readonly workers: readonly CohostedWorker[]
  /** The co-hosted worker of one kind, or null when the project has no work of it. */
  worker(kind: string): KindWorker | null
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
  /** What co-hosted workers read their settings from. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface RuntimeApiServer {
  start(): Promise<void>
  stop(): Promise<void>
}

export interface RunningOrchestratorRuntime {
  readonly orchestratorWorker: OrchestratorWorker | null
  /** Runs the jobs an agent's work and vector profiles leave, which need no worker of their own. */
  readonly jobWorker: JobWorker | null
  /** Starts a worker when work waits, in `sixb serve orchestrator`; null in `sixb dev`. */
  readonly onDemandWorkers: OnDemandWorkers | null
  readonly warnings: readonly string[]
  waitForWorkerFailure(): Promise<never>
  stop(): Promise<void>
}

/**
 * The orchestrator's jobs at once: embedding calls and video checks wait on the network, so they
 * overlap cheaply, well below a provider's rate limit.
 */
const ORCHESTRATOR_JOB_SLOTS = 8

/**
 * Tell a worker process's host where the API is reachable, so the code it runs can hand out URLs
 * a third party will fetch (`blobs.createDownloadUrl()`). The API process needs no call: the
 * server records the origin it serves. Without one, those calls fail and name the variable.
 */
export function recordApiPublicOrigin(sixb: LoadedSixbHost, value: string | undefined): void {
  const origin = configuredOrigin(value, "SIXB_API_PUBLIC_ORIGIN", "API public origin")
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

export interface StartOrchestratorRuntimeOptions {
  /**
   * Starts workers for waiting work, and stops them with the orchestrator. `sixb dev` runs every
   * kind in its own process instead.
   */
  readonly workers?: { readonly pass: OnDemandWorkers; readonly provider: WorkerProvider } | null
}

export async function startOrchestratorRuntime(
  sixb: LoadedSixbHost,
  options: StartOrchestratorRuntimeOptions = {}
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

  const kinds = { ...agentJobHandlers(sixb), ...vectorIndexingJobHandlers(sixb) }
  const jobWorker =
    Object.keys(kinds).length > 0
      ? new JobWorker({
          projectId: sixb.id,
          jobs: sixb.storage.jobs,
          kinds,
          slots: ORCHESTRATOR_JOB_SLOTS,
        })
      : null
  await jobWorker?.start()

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

  // Last: routes queue the runs it starts workers for.
  const workers = options.workers ?? null
  await workers?.pass.start()

  return {
    orchestratorWorker,
    jobWorker,
    onDemandWorkers: workers?.pass ?? null,
    warnings,
    waitForWorkerFailure() {
      return Promise.race([
        waitForWorkerFailure(orchestratorWorker),
        waitForWorkerFailure(jobWorker),
        waitForWorkerFailure(workers?.pass),
      ])
    },
    async stop() {
      // A closed provider starts no more workers, so its workers stop beside the pass and the
      // rest, each letting what it holds finish: nothing waits on a look the database holds up.
      await Promise.all([
        stopQuietly(() => workers?.pass.stop() ?? Promise.resolve()),
        stopQuietly(() => workers?.provider.close() ?? Promise.resolve()),
        stopQuietly(() => maintenance.stop()),
        stopQuietly(() => jobWorker?.stop() ?? Promise.resolve()),
        stopQuietly(() => orchestratorWorker?.stop() ?? Promise.resolve()),
      ])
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
 *   1. Each kind the project has work for but the agent, in `WORKER_KINDS` order: projections,
 *      pipelines, workflows and syncs claim runs; the lake and render workers claim jobs
 *   2. Orchestrator (subscribes to events, queues runs, runs cron and the maintenance loop, and
 *      the model-call and indexing jobs)
 *   3. API server, when this process serves it
 *   4. The agent worker (claims turns and workflow agent nodes; its turns call the API)
 *
 * Shutdown order (producers before consumers):
 *   1. The agent worker (ends its turns while the API still answers them)
 *   2. API server
 *   3. Orchestrator (stops cron, drains pending dispatches)
 *   4. The other workers, in reverse
 *   5. Runtime providers (connectors, broker)
 */
export async function startSixbRuntime(
  sixb: LoadedSixbHost,
  options: StartSixbRuntimeOptions = {}
): Promise<RunningSixbRuntime> {
  let orchestratorRuntime: RunningOrchestratorRuntime | null = null
  let orchestratorWorker: OrchestratorWorker | null = null
  let jobWorker: JobWorker | null = null
  const workers: CohostedWorker[] = []
  /** Workers whose work calls the API: they start once it listens, and stop before it closes. */
  const afterApi: CohostedWorker[] = []
  const warnings: string[] = []

  async function stop() {
    for (const { worker } of afterApi) await stopQuietly(() => worker.stop())
    await stopQuietly(() => options.api?.stop() ?? Promise.resolve())
    await stopQuietly(() => orchestratorRuntime?.stop() ?? Promise.resolve())
    for (const { worker } of workers.filter((entry) => !afterApi.includes(entry)).reverse()) {
      await stopQuietly(() => worker.stop())
    }
    await stopSixbProviders(sixb)
  }

  try {
    // Own providers from the first startup phase, including preflight failures.
    await migrateRuntimeStorage(sixb)
    await checkRuntimeLakeDefinitions(sixb)
    await checkRuntimePipelineMarkings(sixb)

    if (options.cohostWorkers) {
      const kinds = cohostedWorkerKinds(sixb)
      const context = workerKindContext(sixb, {
        apiPublicOrigin: options.agentApiBaseUrl,
        ...(options.env ? { env: options.env } : {}),
      })
      const [unmet] = unmetWorkerRequirements(sixb, kinds, context)
      if (unmet) throw new Error(`[SixbCLI] The ${unmet.kind} worker ${unmet.reason}.`)

      // Every one is built before any starts, so a configuration error stops startup early.
      for (const kind of kinds) {
        const entry = { kind: kind.kind, worker: kind.create(sixb, context) }
        workers.push(entry)
        if (kind === agentWorkerKind) afterApi.push(entry)
      }
      for (const { worker } of workers.filter((entry) => !afterApi.includes(entry))) {
        await worker.start()
      }

      orchestratorRuntime = await startOrchestratorRuntime(sixb)
      orchestratorWorker = orchestratorRuntime.orchestratorWorker
      jobWorker = orchestratorRuntime.jobWorker
      warnings.push(...orchestratorRuntime.warnings)
    }

    await options.api?.start()
    for (const { worker } of afterApi) await worker.start()
  } catch (error) {
    await stop()
    throw error
  }

  const activeWorkers = (): Worker[] => [
    ...workers.map((entry) => entry.worker),
    ...(orchestratorWorker ? [orchestratorWorker] : []),
    ...(jobWorker ? [jobWorker] : []),
  ]

  return {
    workers,
    worker: (kind) => workers.find((entry) => entry.kind === kind)?.worker ?? null,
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
