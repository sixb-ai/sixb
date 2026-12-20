import type { Broker, DomainEventLog, Sixb, SixbDefinitions, Storage } from "@sixb/core"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure, isSixbError } from "@sixb/core/internal/errors"
import type { LoggingService } from "@sixb/core/internal/logging"
import {
  bindDurablePrimitiveExecution,
  type PrimitiveExecutionHost,
} from "@sixb/core/internal/primitive-execution"
import {
  type BackoffPolicy,
  backoffDelay,
  type HeldRun,
  RunClaimWorker,
} from "@sixb/core/internal/workers"
import {
  endWorkflowRunChildren,
  hashWorkflowShape,
  workflowConcurrencyLimits,
  workflowShape,
} from "@sixb/core/internal/workflows"
import type {
  RegisterWorkflowDefinitionsInput,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { EventsRuntimeWorkflowRunObserver } from "./events"
import { isPutBack, type WorkflowPutBackError } from "./execution/definition-check"
import { isRequestedRunFailure } from "./execution/requested-failure"
import { failRunThatCannotResume, runWorkflowJob, runWorkflowResumeJob } from "./run-workflow-job"
import type {
  WorkflowRunFailureReporter,
  WorkflowRunObserver,
  WorkflowWorkerContext,
} from "./types"

export interface WorkflowWorkerOptions {
  /** Maximum workflow runs this worker claims and executes at once. Defaults to 1. */
  readonly concurrency?: number
}

/**
 * How long a run this worker can't run waits before the next claim: one a newer release ran
 * last, during a rolling deploy. It is not the run's doing, so it spends none of its attempts and
 * never ends here: a newer worker takes it, a cancel ends it, and the runs pass ends what is lost
 * for a week. A claim never takes a run of a workflow this worker doesn't define.
 */
const PUT_BACK_BACKOFF: BackoffPolicy = { initialMs: 10_000, maxMs: 60_000 }

/** Where the events this worker emits come from. */
const SOURCE = "SixbWorkflowWorker"

/**
 * Claims workflow runs from their table: a queued run its parent and its concurrency key let
 * start, a running one whose lease lapsed, and a waiting one that is due, which it takes as it
 * waits, for its resume to check what it waits on.
 */
export class WorkflowWorker extends RunClaimWorker<WorkflowRunRecord> {
  private readonly host: WorkflowWorkerHost
  private readonly observer: WorkflowRunObserver
  private readonly workflowRuns: WorkflowRunStorage
  /** Runs this worker put back for a newer release, so that it says so once per run. */
  private readonly putBack = new Set<string>()
  private readonly definitions: RegisterWorkflowDefinitionsInput["definitions"]
  /** The hash of each workflow's shape, by id: what a run this worker takes records. */
  private readonly definitionHashes: ReadonlyMap<string, string>
  private registered: Promise<void> | null = null

  constructor(host: WorkflowWorkerHost, options: WorkflowWorkerOptions = {}) {
    const workflows = host.definitions.workflows.list()
    if (workflows.length === 0) {
      throw new Error("[SixbWorkflowWorker] No workflow definitions are registered.")
    }

    const workflowRuns = host.storage.workflowRuns
    if (!workflowRuns) {
      throw new Error("[SixbWorkflowWorker] Workflow workers require storage.workflowRuns.")
    }

    const definitions = workflows.map((workflow) => {
      const shape = workflowShape(workflow)
      return { workflowId: workflow.id, hash: hashWorkflowShape(shape), shape }
    })
    const definitionHashes = new Map(definitions.map((shape) => [shape.workflowId, shape.hash]))
    const concurrencyLimits = workflowConcurrencyLimits(workflows)

    super({
      projectId: host.id,
      kind: "workflow",
      wakeups: host.storage.wakeups,
      runs: {
        getById: (params) => workflowRuns.getById(params),
        claimNext: (input) =>
          workflowRuns.claimNext({ ...input, definitionHashes, concurrencyLimits }),
        renew: (input) => workflowRuns.renew(input),
        handBack: (input) => workflowRuns.handBack(input),
      },
      executions: host.storage.executions,
      concurrency: options.concurrency,
    })

    this.host = host
    this.observer = new WorkflowWorkerObserver(host)
    this.workflowRuns = workflowRuns
    this.definitions = definitions
    this.definitionHashes = definitionHashes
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

  protected async executeRun(held: HeldRun<WorkflowRunRecord>, signal: AbortSignal): Promise<void> {
    if (held.givenUp) {
      await this.giveUp(held, held.givenUp)
      return
    }

    try {
      await this.runHeld(held, signal)
    } catch (error) {
      if (signal.aborted) throw error
      if (isPutBack(error)) {
        this.sayPutBack(held.run, error)
        throw error
      }

      // A coded invariant failure is deterministic: another claim cannot repair a malformed
      // durable identity edge, so a run still running under this claim ends now. A resume that
      // could not go on ended its waiting run already (`failRunThatCannotResume`).
      if (isSixbError(error) && !error.retryable) {
        const run = await this.workflowRuns
          .getById({ projectId: this.host.id, id: held.run.id })
          .catch(() => null)
        if (run?.status === "running" && run.execution?.token === held.execution.token) {
          await this.giveUp({ ...held, run }, error)
          return
        }
      }

      throw error
    }
  }

  /**
   * A run claimed as it waits is due: its resume checks the node it waits on, then moves it on.
   * Any other run goes on from its records, or starts.
   */
  private async runHeld(held: HeldRun<WorkflowRunRecord>, signal: AbortSignal): Promise<void> {
    const { run, execution } = held
    const durableExecution = await this.requireExecution(run)
    const executionScope = bindDurablePrimitiveExecution(this.host, {
      execution: durableExecution,
      primitive: { kind: "workflow", id: run.workflowId, runId: run.id },
      modelExecution: { attempt: run.attempt, signal },
    })
    const context = buildWorkflowContext(this.host, this.workflowRuns, executionScope.sixb)
    const onRunFailed: WorkflowRunFailureReporter = (error, run, failure) =>
      this.reportFailedRun(error, run, failure)
    const definitionHash = this.definitionHashes.get(run.workflowId)

    if (run.status === "waiting") {
      await runWorkflowResumeJob({
        runtime: context,
        job: {
          id: run.id,
          workflowId: run.workflowId,
          nodeRunId: requireWaitNode(run),
          ...(run.simulate === undefined ? {} : { simulate: run.simulate }),
          execution,
          definitionHash,
        },
        signal,
        observer: this.observer,
        onRunFailed,
      })
      return
    }

    await runWorkflowJob({
      runtime: context,
      claim: held,
      job: {
        id: run.id,
        workflowId: run.workflowId,
        input: run.input,
        ...(run.simulate === undefined ? {} : { simulate: run.simulate }),
        execution,
        definitionHash,
      },
      signal,
      observer: this.observer,
      onRunFailed,
    })
  }

  /**
   * End a run that will not be tried again. A running one fails with whatever node its executions
   * left running. A waiting one, whose resume kept failing in a way a retry might have fixed, fails
   * naming the node it waits on, instead of staying due for a resume that fails every time.
   */
  private async giveUp(held: HeldRun<WorkflowRunRecord>, error: unknown): Promise<void> {
    const { run, execution } = held

    if (run.status === "waiting") {
      await failRunThatCannotResume(
        {
          projectId: this.host.id,
          storage: this.host.storage,
          workflow: this.host.definitions.workflows.getById(run.workflowId),
          runId: run.id,
          nodeRunId: requireWaitNode(run),
          execution,
          observer: this.observer,
          onRunFailed: (cause, failed, failure) => this.reportFailedRun(cause, failed, failure),
        },
        error
      )
      return
    }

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
        executionToken: execution.token,
        status: "failed",
        error: failure,
      })
    }

    const failed = await this.workflowRuns.finish({
      projectId: this.host.id,
      id: run.id,
      executionToken: execution.token,
      status: "failed",
      error: failure,
    })

    await this.observer.onRunFinished(failed)
    this.reportFailedRun(error, failed, failure)
  }

  /** A run this worker put back for another release, said once per run rather than per claim. */
  private sayPutBack(run: WorkflowRunRecord, error: WorkflowPutBackError): void {
    if (this.putBack.has(run.id)) return

    this.putBack.add(run.id)
    console.warn(error.message)
  }

  private reportFailedRun(
    error: unknown,
    run: WorkflowRunRecord,
    failure: Parameters<WorkflowRunFailureReporter>[2]
  ): void {
    if (isRequestedRunFailure(error)) return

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

  protected override retryAfterMs(run: WorkflowRunRecord, error: unknown): number {
    if (!isPutBack(error)) return super.retryAfterMs(run, error)

    return backoffDelay(Math.max(run.attempt - 1, 0), PUT_BACK_BACKOFF)
  }
}

/** Lifecycle events, and a run that failed or was cancelled ends what it started. */
class WorkflowWorkerObserver extends EventsRuntimeWorkflowRunObserver {
  constructor(private readonly host: WorkflowWorkerHost) {
    super(host.events)
  }

  override async onRunFinished(run: WorkflowRunRecord): Promise<void> {
    try {
      await super.onRunFinished(run)
    } finally {
      await endWorkflowRunChildren(this.host, run, { source: SOURCE })
    }
  }
}

/** A claim takes a waiting run only when it is due, and records why it waits. */
function requireWaitNode(run: WorkflowRunRecord): string {
  if (run.wait) return run.wait.nodeRunId

  throw new Error(`[SixbWorkflowWorker] Waiting workflow run '${run.id}' was claimed with no wait.`)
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
  readonly events: DomainEventLog
  readonly logging?: LoggingService
  readonly definitions: Pick<SixbDefinitions, "ontology" | "workflows">
}
