import {
  type SixbFailure,
  type Storage,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "@sixb/core"
import { captureSixbFailure, isSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import {
  createWorkflowNodeFailure,
  failWaitingWorkflowRun,
  unwrapWorkflowNodeFailure,
  type WorkflowNodeFailureIdentity,
} from "@sixb/core/internal/workflows"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
} from "@sixb/core/storage"
import { WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { isPutBack } from "./execution/definition-check"
import { workflowNodeExecutors } from "./execution/node-executors"
import { WorkflowRunSession } from "./execution/workflow-run-session"
import { statusForFailure } from "./normalize"
import type {
  RunWorkflowJobInput,
  RunWorkflowResumeJobInput,
  WorkflowRunFailureReporter,
  WorkflowRunObserver,
  WorkflowRunResult,
} from "./types"

/**
 * Run what is left of one workflow run this delivery holds. A run that resumes picks up from its
 * node records. A stopped worker writes nothing: the run stays running for the next delivery.
 */
export async function runWorkflowJob(input: RunWorkflowJobInput): Promise<WorkflowRunResult> {
  let session: WorkflowRunSession
  try {
    // A run a retry queued again starts with its node runs, and goes on from them as a run
    // taken back does: it is the only queued run that has a current node.
    const goesOn =
      input.claim.outcome === "resumed" || input.claim.run.currentNodeIndex !== undefined
    session = goesOn
      ? await WorkflowRunSession.recoverRunning(input, { executors: workflowNodeExecutors })
      : WorkflowRunSession.create(input, { executors: workflowNodeExecutors })
  } catch (error) {
    // A worker of an older release leaves the run to the newer one: it is not the run's failure.
    if (!isPutBack(error)) await failRunBeforeItsSession(input, error)
    throw error
  }

  try {
    if (input.claim.outcome === "started") await session.announceStarted(input.claim.run)

    const waitingRun = await session.runAllNodes()
    if (waitingRun) {
      return session.finishWaiting(waitingRun)
    }
    return await session.finishSucceeded()
  } catch (error) {
    if (input.signal?.aborted) {
      throw error
    }
    await session.finishAfterError(error)
    throw unwrapWorkflowNodeFailure(error)
  } finally {
    await session.flushLogs()
  }
}

/**
 * Resume a due run this claim took as it waits: check the node it waits on, move it on, and run
 * what is left. A run that ended meanwhile is left as it is. One that still waits, with nothing to
 * resume it from, is handed back, and tried again with backoff until its attempts run out.
 */
export async function runWorkflowResumeJob(
  input: RunWorkflowResumeJobInput
): Promise<WorkflowRunResult> {
  let sessionOrResult: WorkflowRunSession | WorkflowRunResult
  try {
    sessionOrResult = await WorkflowRunSession.createForResume(input, {
      executors: workflowNodeExecutors,
    })
  } catch (error) {
    if (!input.signal?.aborted && cannotResume(error)) {
      await failRunThatCannotResume(
        {
          projectId: input.runtime.projectId,
          storage: input.runtime.storage,
          workflow: input.runtime.sixb.workflows.getById(input.job.workflowId),
          runId: input.job.id,
          nodeRunId: input.job.nodeRunId,
          execution: input.job.execution,
          observer: input.observer,
          onRunFailed: input.onRunFailed,
        },
        error
      )
    }
    throw error
  }

  if (!(sessionOrResult instanceof WorkflowRunSession)) {
    if (sessionOrResult.run.status !== "waiting") return sessionOrResult

    throw new Error(
      `[SixbWorkflowWorker] Workflow run '${input.job.id}' is due, but has nothing to resume from node '${input.job.nodeRunId}'.`
    )
  }

  const session = sessionOrResult
  try {
    const waitingRun = await session.runAllNodes()
    if (waitingRun) {
      return session.finishWaiting(waitingRun)
    }
    return await session.finishSucceeded()
  } catch (error) {
    if (input.signal?.aborted) {
      throw error
    }
    await session.finishAfterError(error)
    throw unwrapWorkflowNodeFailure(error)
  } finally {
    await session.flushLogs()
  }
}

async function failRunBeforeItsSession(input: RunWorkflowJobInput, error: unknown): Promise<void> {
  const signal = input.signal ?? new AbortController().signal
  if (signal.aborted) return

  const status = statusForFailure(signal)
  const failure = captureSixbFailure(error, {
    allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
    defaultCode: status === "cancelled" ? "runtime.cancelled" : "internal.unexpected",
    details: { workflowId: input.job.workflowId, runId: input.job.id },
  })

  const runs = input.runtime.workflowRuns

  // A recovered run fails with the node it left running, not beside it.
  const { nodes } = await runs.nodes.list({
    projectId: input.runtime.projectId,
    workflowRunId: input.job.id,
    statuses: ["running"],
  })
  for (const node of nodes) {
    await runs.nodes.finish({
      projectId: input.runtime.projectId,
      id: node.id,
      executionToken: input.job.execution.token,
      status,
      error: failure,
    })
  }

  const failed = await runs.finish({
    projectId: input.runtime.projectId,
    id: input.job.id,
    executionToken: input.job.execution.token,
    status,
    error: failure,
  })

  if (failed.status === "failed") {
    input.onRunFailed?.(error, failed, failure)
  }

  try {
    await input.observer?.onRunFinished(failed)
  } catch (observerError) {
    // Lost event batches are reported by the observer itself. Anything reaching here is a broken
    // invariant in a custom observer, not a delivery failure.
    console.error("[SixbWorkflowWorker] Workflow lifecycle observer failed:", observerError)
  }
}

/**
 * Whether a resume would fail the same way however often it is tried: what the run stored no
 * longer fits the workflow, or a record the resume needs is not what it should be.
 */
export function cannotResume(error: unknown): boolean {
  return error instanceof WorkflowValidationError || (isSixbError(error) && !error.retryable)
}

export interface FailRunThatCannotResumeInput {
  readonly projectId: string
  readonly storage: Storage
  /** Absent when the run's workflow is gone: its node event is then left out. */
  readonly workflow: WorkflowDefinition | null
  readonly runId: string
  /** The node the run waits on. */
  readonly nodeRunId: string
  /** The claim that took the run as it waits. */
  readonly execution: WorkflowRunExecution
  readonly observer?: WorkflowRunObserver
  readonly onRunFailed?: WorkflowRunFailureReporter
}

/**
 * Ends a waiting run whose resume cannot succeed, naming the node it waited on, instead of leaving
 * it due for a resume that fails every time. The writes carry the claim's token, so a run another
 * claim took up meanwhile is left to it.
 */
export async function failRunThatCannotResume(
  input: FailRunThatCannotResumeInput,
  error: unknown
): Promise<void> {
  await endRunThatCannotResume(input, error).catch((endError: unknown) => {
    // Another claim took the run up meanwhile, or storage failed: the run is left as it is.
    console.error(
      `[SixbWorkflowWorker] Could not end workflow run '${input.runId}', which cannot resume.`,
      endError
    )
  })
}

async function endRunThatCannotResume(
  input: FailRunThatCannotResumeInput,
  error: unknown
): Promise<void> {
  const { workflow } = input

  const failed = await failWaitingWorkflowRun(input.storage, {
    projectId: input.projectId,
    runId: input.runId,
    nodeRunId: input.nodeRunId,
    execution: input.execution,
    error,
    failure: (run, nodeRun) => resumeFailure(run, nodeRun, error),
  })
  if (!failed) return

  input.onRunFailed?.(unwrapWorkflowNodeFailure(error), failed.run, failed.failure)

  const observer = input.observer
  if (!observer) return

  try {
    if (failed.node && workflow) {
      await observer.onNodeFinished(failed.node, { totalNodes: workflow.nodes.length })
    }
    await observer.onRunFinished(failed.run)
  } catch (observerError) {
    console.error("[SixbWorkflowWorker] Workflow lifecycle observer failed:", observerError)
  }
}

function resumeFailure(
  run: WorkflowRunRecord,
  nodeRun: WorkflowNodeRunRecord | null,
  error: unknown
): SixbFailure<WorkflowRunFailureCode> {
  // A change to the workflow names the node that changed, which need not be the one it waited on.
  if (!nodeRun || (isSixbError(error) && error.code === "workflow.definition_changed")) {
    return captureSixbFailure(error, {
      allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
      defaultCode: "internal.unexpected",
      details: { workflowId: run.workflowId, runId: run.id },
    })
  }

  const nodeFailure = createWorkflowNodeFailure(unwrapWorkflowNodeFailure(error), {
    workflowId: run.workflowId,
    workflowRunId: run.id,
    nodeId: nodeRun.nodeId,
    nodeRunId: nodeRun.id,
    child: resumedNodeChild(nodeRun),
  })

  return captureSixbFailure(
    withFailureMessage(nodeFailure, `It could not resume at node '${nodeRun.nodeId}'.`),
    { allowedCodes: WORKFLOW_RUN_FAILURE_CODES, defaultCode: "internal.unexpected" }
  )
}

function resumedNodeChild(nodeRun: WorkflowNodeRunRecord): WorkflowNodeFailureIdentity["child"] {
  switch (nodeRun.nodeType) {
    case "agent":
      return { type: "agent", agentStepId: nodeRun.nodeId }
    case "sleep":
      return { type: "sleep" }
    case "workflow":
    case "forEach":
      return { type: "workflow", childWorkflowId: nodeRun.nodeId }
    // A step waits for its next attempt. An action never parks a run.
    default:
      return { type: "step", stepId: nodeRun.nodeId }
  }
}
