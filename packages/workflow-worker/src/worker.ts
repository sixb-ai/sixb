import type {
  Broker,
  DomainEventLog,
  Queues,
  Sixb,
  SixbDefinitions,
  SixbFailure,
  Storage,
} from "@sixb/core"
import { publishAgentRunCancel } from "@sixb/core/internal/agents"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure, isSixbError } from "@sixb/core/internal/errors"
import type { LoggingService } from "@sixb/core/internal/logging"
import {
  bindDurablePrimitiveExecution,
  type PrimitiveExecutionHost,
} from "@sixb/core/internal/primitive-execution"
import { isKnownWaitReason } from "@sixb/core/internal/storage"
import type {
  BackoffPolicy,
  HeldRunClaim,
  QueueWorkerFailureDecision,
  RunDelivery,
} from "@sixb/core/internal/workers"
import { backoffDelay, RunOwnedElsewhereError, RunWorker } from "@sixb/core/internal/workers"
import {
  cancelWorkflowChildren,
  enqueueChildrenCascade,
  enqueueWorkflowResume,
  hashWorkflowShape,
  wakeAfterWorkflowRunEnded,
  wakeNextWorkflowRun,
  workflowConcurrencyLimits,
  workflowShape,
} from "@sixb/core/internal/workflows"
import type { ClaimedQueueJob, WorkflowQueueJob } from "@sixb/core/queues"
import type {
  RegisterWorkflowDefinitionsInput,
  WorkflowRunExecution,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { EventsRuntimeWorkflowRunObserver } from "./events"
import { isPutBack, WorkflowPutBackError } from "./execution/definition-check"
import {
  cannotResume,
  failRunThatCannotResume,
  runWorkflowJob,
  runWorkflowResumeJob,
} from "./run-workflow-job"
import type {
  WorkflowRunFailureReporter,
  WorkflowRunObserver,
  WorkflowWorkerContext,
} from "./types"

export interface WorkflowWorkerOptions {
  /** Maximum workflow run jobs this worker claims and executes at once. Defaults to 1. */
  readonly concurrency?: number
}

/**
 * How a queued or running run this worker can't run comes back: an older worker meets a newer
 * workflow, or a run a newer release ran, during a rolling deploy, and every worker meets the runs
 * of a workflow a deploy removed. Neither is the run's doing, so it goes back, never ends here: a
 * newer worker takes it, a cancel ends it, and the runs pass ends what is lost for a week. A waiting
 * run is left to the runs pass instead (`leaveWaitingRun`).
 */
const PUT_BACK_BACKOFF: BackoffPolicy = { initialMs: 5_000, maxMs: 10 * 60_000 }

/** Children one delivery of an ended run's resume job ends, before it asks for the next. */
const CHILDREN_CASCADE_BUDGET = 1_000

export class WorkflowWorker extends RunWorker<
  WorkflowQueueJob,
  typeof WORKFLOW_RUN_FAILURE_CODES,
  WorkflowRunRecord
> {
  private readonly host: WorkflowWorkerHost
  private readonly observer: WorkflowRunObserver
  private readonly workflowRuns: WorkflowRunStorage
  /** The token each delivery's claim made: only that delivery may give its run up. */
  private readonly deliveryTokens = new WeakMap<ClaimedQueueJob<WorkflowQueueJob>, string>()
  /** Waiting runs this worker left to a newer version, so that it says so once. */
  private readonly leftWaiting = new Set<string>()
  private readonly definitions: RegisterWorkflowDefinitionsInput["definitions"]
  /** The hash of each workflow's shape, by id: what a run this worker takes records. */
  private readonly definitionHashes: ReadonlyMap<string, string>
  /** How many runs per key each workflow with a limit lets be in progress, by id. */
  private readonly concurrencyLimits: ReadonlyMap<string, number>
  private registered: Promise<void> | null = null

  constructor(host: WorkflowWorkerHost, options: WorkflowWorkerOptions = {}) {
    if (host.definitions.workflows.list().length === 0) {
      throw new Error("[SixbWorkflowWorker] No workflow definitions are registered.")
    }

    const workflowRuns = host.storage.workflowRuns
    if (!workflowRuns) {
      throw new Error("[SixbWorkflowWorker] Workflow workers require storage.workflowRuns.")
    }

    if (requiresWorkflowInterventionStorage(host) && !host.storage.workflowInterventions) {
      throw new Error(
        "[SixbWorkflowWorker] Workflow workers with intervention nodes require storage.workflowInterventions."
      )
    }

    super({
      projectId: host.id,
      queue: host.queues.workflows,
      failureCodes: WORKFLOW_RUN_FAILURE_CODES,
      workerId: `workflow-worker-${host.id}`,
      claimLimit: options.concurrency,
      runs: workflowRuns,
      executions: host.storage.executions,
    })

    this.host = host
    this.observer = new WorkflowWorkerObserver(host.events, (run) =>
      wakeAfterWorkflowRunEnded(host.queues.workflows, workflowRuns, run)
    )
    this.workflowRuns = workflowRuns
    this.concurrencyLimits = workflowConcurrencyLimits(host.definitions.workflows.list())

    this.definitions = host.definitions.workflows.list().map((workflow) => {
      const shape = workflowShape(workflow)
      return { workflowId: workflow.id, hash: hashWorkflowShape(shape), shape }
    })
    this.definitionHashes = new Map(this.definitions.map((shape) => [shape.workflowId, shape.hash]))
  }

  /** A run records the hash of the shape it runs on: that shape is registered before any claim. */
  protected override async run(signal: AbortSignal): Promise<void> {
    await this.registerDefinitions()
    await super.run(signal)
  }

  /** Once per process: a shape already registered, by this worker or another, costs no write. */
  private registerDefinitions(): Promise<void> {
    this.registered ??= this.workflowRuns.definitions
      .register({ projectId: this.host.id, definitions: this.definitions })
      .catch((error: unknown) => {
        this.registered = null
        throw error
      })

    return this.registered
  }

  /**
   * A resume wakes a run that waits, which moves it to running itself once it checked what woke it.
   * A run that has ended has nothing to resume. Only a run left running needs claiming.
   */
  protected async claimRun(
    claimed: ClaimedQueueJob<WorkflowQueueJob>,
    execution: WorkflowRunExecution
  ): Promise<RunDelivery<WorkflowRunRecord>> {
    this.deliveryTokens.set(claimed, execution.token)

    if (claimed.job.type === "workflow.run.resume.requested") {
      const run = await this.requireWorkflowRun(claimed.job.payload.runId)
      if (run.status === "waiting") return this.resumeDelivery(run)
      if (run.status === "failed" || run.status === "cancelled") await this.endChildren(run)
      if (run.status !== "running") return { outcome: "settled", run }
    }

    const claim = await this.workflowRuns.startOrReclaim({
      projectId: this.host.id,
      id: claimed.job.payload.runId,
      execution,
      definitionHashes: this.definitionHashes,
      concurrencyLimits: this.concurrencyLimits,
    })
    if (claim.outcome === "unknown") throw new WorkflowPutBackError(claim.run, "unknown")

    if (claim.outcome === "started") await this.wakeNextWithRoomLeft(claim.run)

    return claim
  }

  /**
   * An ended run's resume job, which a run that failed or was cancelled with children still active
   * asks for: it ends a batch of them, and asks again while some are left. A tree of runs ends a
   * level at a time, each ended child asking for its own.
   */
  private async endChildren(run: WorkflowRunRecord): Promise<void> {
    const cancelledAt = new Date()
    const error = captureSixbFailure(
      new Error(`[SixbWorkflowWorker] Workflow run '${run.id}' ended before its children did.`),
      {
        allowedCodes: ["runtime.cancelled"],
        defaultCode: "runtime.cancelled",
        details: { workflowId: run.workflowId, runId: run.id },
        at: cancelledAt,
      }
    )

    const ended = await cancelWorkflowChildren(this.host.storage, {
      projectId: this.host.id,
      parentRunId: run.id,
      cancelledAt,
      error,
      agentError: () => error,
      budget: CHILDREN_CASCADE_BUDGET,
      queue: this.host.queues.workflows,
      events: this.host.events,
      source: "SixbWorkflowWorker",
    })

    const { broker } = this.host
    for (const node of ended.nodes.filter((cancelled) => cancelled.nodeType === "agent")) {
      if (!broker) break
      await publishAgentRunCancel(broker, { projectId: this.host.id, runId: node.id }).catch(
        (failure: unknown) =>
          console.error(`[SixbWorkflowWorker] Could not signal agent node '${node.id}'.`, failure)
      )
    }

    if (ended.more) await enqueueChildrenCascade(this.host.queues.workflows, run)
  }

  /**
   * A run that ends wakes the next one, but two that end together wake the same one. Under a
   * limit above 1, a run that starts wakes the one after it too, which starts if there is room.
   */
  private async wakeNextWithRoomLeft(started: WorkflowRunRecord): Promise<void> {
    const limit = this.concurrencyLimits.get(started.workflowId)
    if (limit === undefined || limit <= 1) return

    await wakeNextWorkflowRun(this.host.queues.workflows, this.workflowRuns, started)
  }

  protected async executeRun(
    claim: HeldRunClaim<WorkflowRunRecord>,
    claimed: ClaimedQueueJob<WorkflowQueueJob>,
    signal: AbortSignal
  ): Promise<void> {
    const { run, execution } = claim

    if (claim.givenUp) {
      await this.giveUp(run, claim.givenUp)
      return
    }

    const durableExecution = await this.requireExecution(run)
    const executionScope = bindDurablePrimitiveExecution(this.host, {
      execution: durableExecution,
      primitive: { kind: "workflow", id: run.workflowId, runId: run.id },
      modelExecution: {
        attempt: claimed.job.attempt,
        signal,
      },
    })
    const context = buildWorkflowContext(this.host, this.workflowRuns, executionScope.sixb)
    const onRunFailed: WorkflowRunFailureReporter = (error, run, failure) =>
      this.reportFailedRun(error, run, failure)

    if (claimed.job.type === "workflow.run.resume.requested") {
      const resumed = runWorkflowResumeJob({
        runtime: context,
        job: {
          id: run.id,
          workflowId: run.workflowId,
          // The run names the node it waits on; a job may be older than the run's last park.
          nodeRunId: run.wait?.nodeRunId ?? claimed.job.payload.nodeRunId,
          execution,
          definitionHash: this.definitionHashes.get(run.workflowId),
        },
        signal,
        observer: this.observer,
        onRunFailed,
      })
      await resumed.catch((error: unknown) => {
        if (!isPutBack(error) || run.status !== "waiting") throw error
        this.leaveWaitingRun(run, error.why)
      })
      return
    }

    await runWorkflowJob({
      runtime: context,
      claim,
      job: {
        id: run.id,
        workflowId: run.workflowId,
        input: run.input,
        execution,
        definitionHash: this.definitionHashes.get(run.workflowId),
      },
      signal,
      observer: this.observer,
      onRunFailed,
    })
  }

  /** End a run that will not be tried again, with whatever node its executions left running. */
  private async giveUp(
    run: WorkflowRunRecord,
    error: unknown
  ): Promise<SixbFailure<(typeof WORKFLOW_RUN_FAILURE_CODES)[number]>> {
    const failure = captureSixbFailure(error, {
      allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
      defaultCode: "internal.unexpected",
      details: { workflowId: run.workflowId, runId: run.id },
    })

    const { nodes } = await this.workflowRuns.nodes.list({
      projectId: this.host.id,
      workflowRunId: run.id,
      statuses: ["running"],
    })
    for (const node of nodes) {
      await this.workflowRuns.nodes.finish({
        projectId: this.host.id,
        id: node.id,
        executionToken: run.execution?.token,
        status: "failed",
        error: failure,
      })
    }

    const failed = await this.workflowRuns.finish({
      projectId: this.host.id,
      id: run.id,
      executionToken: run.execution?.token,
      status: "failed",
      error: failure,
    })

    await this.observer.onRunFinished(failed)

    this.reportFailedRun(error, failed, failure)
    return failure
  }

  /**
   * A resume job is only a reason to look at the run. "Not now" and "not mine" both complete the
   * delivery, so the tries a resume gets are only spent by resumes that ran:
   *
   * - a run nothing has woken has nothing to resume: the job outlived an earlier wake;
   * - one due later gets a fresh job at its wake time;
   * - one this worker can't run is left to a version that can (`leaveWaitingRun`): a run of a
   *   workflow it doesn't define, one waiting for a reason a newer version recorded, and, from the
   *   session, one a newer release ran last ({@link WorkflowPutBackError}). The runs pass asks for
   *   its resume again, with a fresh job, every round it stays due.
   */
  private async resumeDelivery(run: WorkflowRunRecord): Promise<RunDelivery<WorkflowRunRecord>> {
    if (!this.definitionHashes.has(run.workflowId)) {
      this.leaveWaitingRun(run, new WorkflowPutBackError(run, "unknown").why)
      return { outcome: "settled", run }
    }

    // Parked by an older version, which recorded no wait: the job names the node.
    if (!run.wait) return { outcome: "deferred", run }

    if (!isKnownWaitReason(run.wait.reason)) {
      this.leaveWaitingRun(run, `waits for '${run.wait.reason}', which a newer version recorded`)
      return { outcome: "settled", run }
    }

    const { wakeAt } = run.wait
    if (!wakeAt) return { outcome: "settled", run }

    if (wakeAt.getTime() > Date.now()) {
      await enqueueWorkflowResume(this.host.queues.workflows, { projectId: this.host.id, run })
      return { outcome: "settled", run }
    }

    return { outcome: "deferred", run }
  }

  /** A waiting run this worker cannot resume, said once per run rather than once per pass. */
  private leaveWaitingRun(run: WorkflowRunRecord, why: string): void {
    if (this.leftWaiting.has(run.id)) return

    this.leftWaiting.add(run.id)
    console.warn(
      `[SixbWorkflowWorker] Workflow run '${run.id}' ${why}; leaving it to that version.`
    )
  }

  /**
   * A resume that failed in a way a retry may fix, a storage blip above all, while the run still
   * waits: it comes back with backoff. After as many tries as a run gets, the run ends `failed`
   * instead of waiting on a wake that keeps failing.
   */
  private async retryResume(
    claimed: ClaimedQueueJob<WorkflowQueueJob>,
    payload: { readonly runId: string; readonly nodeRunId: string },
    error: unknown
  ): Promise<QueueWorkerFailureDecision<(typeof WORKFLOW_RUN_FAILURE_CODES)[number]> | null> {
    const run = await this.workflowRuns
      .getById({ projectId: this.host.id, id: payload.runId })
      .catch(() => null)
    if (run?.status !== "waiting") return null

    if (claimed.job.attempt < this.maxAttempts) {
      return { kind: "retry", availableAt: this.nextRetryAt(claimed) }
    }

    await failRunThatCannotResume(
      {
        projectId: this.host.id,
        storage: this.host.storage,
        workflow: this.host.definitions.workflows.getById(run.workflowId),
        runId: run.id,
        // The run names the node it waits on; a job may be older than the run's last park.
        nodeRunId: run.wait?.nodeRunId ?? payload.nodeRunId,
        observer: this.observer,
        onRunFailed: (cause, failed, failure) => this.reportFailedRun(cause, failed, failure),
      },
      error
    )

    return null
  }

  private async requireWorkflowRun(runId: string): Promise<WorkflowRunRecord> {
    const run = await this.workflowRuns.getById({ projectId: this.host.id, id: runId })
    if (!run) {
      throw new Error(`[SixbWorkflowWorker] Workflow run '${runId}' was not found.`)
    }
    return run
  }

  private reportFailedRun(
    error: unknown,
    run: WorkflowRunRecord,
    failure: Parameters<WorkflowRunFailureReporter>[2]
  ): void {
    reportRunFailure(this.host, error, {
      projectId: this.host.id,
      attempt: run.attempt,
      runKind: "workflow",
      run: {
        runId: run.id,
        workflowId: run.workflowId,
      },
      failure,
    })
  }

  /** A run put back for another release was never this worker's to try: it spends no attempt. */
  protected override spendsAttempt(error: unknown): boolean {
    return !isPutBack(error)
  }

  protected override async onExecutionError(
    claimed: ClaimedQueueJob<WorkflowQueueJob>,
    error: unknown
  ): Promise<QueueWorkerFailureDecision<(typeof WORKFLOW_RUN_FAILURE_CODES)[number]>> {
    if (isPutBack(error)) {
      // Said once per job, not on each of the deliveries a removed workflow's run goes through.
      if (claimed.job.attempt <= 1) console.warn(error.message)

      const delayMs = backoffDelay(Math.max(claimed.job.attempt - 1, 0), PUT_BACK_BACKOFF)
      return { kind: "retry", availableAt: new Date(Date.now() + delayMs).toISOString() }
    }

    if (claimed.job.type === "workflow.run.resume.requested" && mayResumeOnRetry(error)) {
      const decision = await this.retryResume(claimed, claimed.job.payload, error)
      if (decision) return decision
    }

    // A coded invariant failure is deterministic. Redelivery cannot repair a malformed durable
    // identity edge, so honor the catalog policy before considering infrastructure retries.
    if (isSixbError(error) && !error.retryable) {
      const run = await this.workflowRuns
        .getById({ projectId: this.host.id, id: claimed.job.payload.runId })
        .catch(() => null)

      // Only the delivery holding the run gives it up: a stale one would end another's run.
      const token = this.deliveryTokens.get(claimed)
      const holds = token !== undefined && run?.execution?.token === token
      return run?.status === "running" && holds
        ? { kind: "fail", failure: await this.giveUp(run, error) }
        : { kind: "fail" }
    }

    return super.onExecutionError(claimed, error)
  }
}

/** Lifecycle events, and a run that ends lets the runs waiting on it go on. */
class WorkflowWorkerObserver extends EventsRuntimeWorkflowRunObserver {
  constructor(
    events: DomainEventLog,
    private readonly wakeNext: (run: WorkflowRunRecord) => Promise<void>
  ) {
    super(events)
  }

  override async onRunFinished(run: WorkflowRunRecord): Promise<void> {
    try {
      await super.onRunFinished(run)
    } finally {
      await this.wakeNext(run)
    }
  }
}

/**
 * A resume error a retry may fix. A delivery that found the run held by the delivery that won its
 * wake is not an error of the resume: it comes back once the run is released.
 */
function mayResumeOnRetry(error: unknown): boolean {
  if (error instanceof RunOwnedElsewhereError) return false

  return !cannotResume(error)
}

function requiresWorkflowInterventionStorage(host: WorkflowWorkerHost): boolean {
  return host.definitions.workflows
    .list()
    .some((workflow) => workflow.nodes.some((node) => node.type === "intervention"))
}

function buildWorkflowContext(
  host: WorkflowWorkerHost,
  workflowRuns: WorkflowRunStorage,
  sixb: Sixb
): WorkflowWorkerContext {
  return {
    projectId: host.id,
    ontology: host.definitions.ontology,
    storage: host.storage,
    queues: host.queues,
    workflowRuns,
    events: host.events,
    logging: host.logging,
    sixb,
  }
}

export interface WorkflowWorkerHost extends PrimitiveExecutionHost {
  /** Tells the agent steps a cascade cancels to stop, when the host has one. */
  readonly broker?: Broker
  readonly storage: Storage
  readonly queues: Queues
  readonly events: DomainEventLog
  readonly logging?: LoggingService
  readonly definitions: Pick<SixbDefinitions, "ontology" | "workflows">
}
