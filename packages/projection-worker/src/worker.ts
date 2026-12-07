import type { LakeStorage, SixbDefinitions, Storage } from "@sixb/core"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import {
  bindDurablePrimitiveExecution,
  type PrimitiveExecutionHost,
} from "@sixb/core/internal/primitive-execution"
import { shareProjectionRegistry } from "@sixb/core/internal/projections"
import { registerOntologyMutationRuntime } from "@sixb/core/internal/runtime"
import { shareDatasetVersionMarkings } from "@sixb/core/internal/security"
import { type HeldRun, RunClaimWorker, type WorkerBudget } from "@sixb/core/internal/workers"
import type { ClaimedProjectionRun, ProjectionRunStorage } from "@sixb/core/storage"
import { projectionRetryDelayMs } from "./retry-backoff"
import { runProjectionJob } from "./run-projection-job"
import type { ProjectionWorkerContext } from "./types"

export interface ProjectionWorkerOptions {
  /** Projection runs this worker executes at once. Defaults to 1. */
  readonly concurrency?: number
  /** Holds the worker to its size and memory, as one started for a size is. */
  readonly budget?: WorkerBudget
}

/**
 * A projection's run keeps its progress across attempts, so it is retried for as long as it keeps
 * failing transiently: only a permanent failure, or a cancellation, ends it.
 */
export class ProjectionWorker extends RunClaimWorker<ClaimedProjectionRun> {
  private readonly host: ProjectionWorkerHost
  private readonly projectionRunsStorage: ProjectionRunStorage

  constructor(host: ProjectionWorkerHost, options: ProjectionWorkerOptions = {}) {
    const projectionCount = host.definitions.projections.list().length
    if (projectionCount === 0) {
      throw new Error("[SixbProjectionWorker] No projection definitions are registered.")
    }

    const projectionRunsStorage = host.storage.projectionRuns
    if (!projectionRunsStorage) {
      throw new Error("[SixbProjectionWorker] Projection workers require storage.projectionRuns.")
    }

    super({
      projectId: host.id,
      runs: projectionRunsStorage,
      executions: host.storage.executions,
      concurrency: options.concurrency,
      budget: options.budget,
      maxAttempts: Number.POSITIVE_INFINITY,
    })
    this.host = host
    this.projectionRunsStorage = projectionRunsStorage
  }

  /** The run's token is the one the materializer fences every commit with. */
  protected async executeRun(
    held: HeldRun<ClaimedProjectionRun>,
    signal: AbortSignal
  ): Promise<void> {
    const { run } = held

    const durableExecution = await this.requireExecution(run)
    const execution = bindDurablePrimitiveExecution(this.host, {
      execution: durableExecution,
      primitive: { kind: "projection", id: run.identity.projectionId, runId: run.id },
    })
    const context = buildProjectionContext(this.host, this.projectionRunsStorage, execution)

    await runProjectionJob({
      runtime: context,
      claim: {
        run,
        execution: { projectionRunId: run.id, executionToken: held.execution.token },
      },
      signal,
      onRunFailed: (error, run, failure) => {
        reportRunFailure(this.host, error, {
          projectId: this.host.id,
          attempt: run.attempt,
          runKind: "projection",
          run: {
            runId: run.id,
            projectionId: run.identity.projectionId,
            projectionKind: run.identity.projectionKind,
          },
          failure,
        })
      },
    })
  }

  /** Waits up to five minutes, jittered per run: the run resumes from its progress. */
  protected override retryAfterMs(run: ClaimedProjectionRun): number {
    return projectionRetryDelayMs({ runId: run.id, attempt: run.attempt })
  }
}

function buildProjectionContext(
  host: ProjectionWorkerHost,
  projectionRunsStorage: ProjectionRunStorage,
  execution: ReturnType<typeof bindDurablePrimitiveExecution>
): ProjectionWorkerContext {
  const context: ProjectionWorkerContext = {
    projectId: host.id,
    ontology: host.definitions.ontology,
    lakeStorage: host.lakeStorage,
    projectionRunsStorage,
    ...(host.storage.syncRuns ? { syncRuns: host.storage.syncRuns } : {}),
    ...(host.storage.auth ? { users: host.storage.auth.users } : {}),
    datasets: host.definitions.datasets,
    projections: host.definitions.projections,
  }
  registerOntologyMutationRuntime(context, execution.ontologyMutations)
  shareProjectionRegistry(host, context)
  shareDatasetVersionMarkings(host, context)
  return context
}

export interface ProjectionWorkerHost extends PrimitiveExecutionHost {
  readonly storage: Storage
  readonly lakeStorage: LakeStorage
  readonly definitions: Pick<SixbDefinitions, "ontology" | "datasets" | "projections">
}
