import {
  type SixbFailure,
  type Storage,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "@sixb/core"
import { captureSixbFailure, isSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import { waitsOnNode } from "@sixb/core/internal/storage"
import { createWorkflowNodeFailure, unwrapWorkflowNodeFailure } from "@sixb/core/internal/workflows"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
} from "@sixb/core/storage"
import { AGENT_RUN_FAILURE_CODES, WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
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
    session =
      input.claim.outcome === "resumed"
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
          observer: input.observer,
          onRunFailed: input.onRunFailed,
        },
        error
      )
    }
    throw error
  }

  if (!(sessionOrResult instanceof WorkflowRunSession)) {
    return sessionOrResult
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

  const status = statusForFailure(signal, error)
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
  /** The node the resume job names, for a run an older version parked without one. */
  readonly nodeRunId: string
  readonly observer?: WorkflowRunObserver
  readonly onRunFailed?: WorkflowRunFailureReporter
}

/**
 * Ends a waiting run whose resume cannot succeed, naming the node it waited on, instead of leaving
 * it waiting on a wake that fails every time. The writes carry no token, so they only land while
 * nothing holds the run: a run another delivery took up meanwhile is left to that delivery.
 */
export async function failRunThatCannotResume(
  input: FailRunThatCannotResumeInput,
  error: unknown
): Promise<void> {
  await endRunThatCannotResume(input, error).catch((endError: unknown) => {
    // Another delivery took the run up meanwhile, or storage failed: the run is left as it is.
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
  const { projectId, storage, workflow, runId } = input
  const execution = {
    token: `runx_${crypto.randomUUID()}`,
    queueLeaseExpiresAt: new Date(Date.now() + 60_000),
  }

  // Locks in the order every writer takes them: the review or the agent step's row, the node, then
  // the run. A run that moved on rolls all of it back.
  const failed = await storage
    .transaction(async (tx) => {
      const runs = tx.workflowRuns
      if (!runs)
        throw new Error("[SixbWorkflowWorker] Workflow storage disappeared during a resume.")

      const waiting = await runs.getById({ projectId, id: runId })
      if (!waiting || !waitsOnNode(waiting, input.nodeRunId)) return null

      const nodeRun = await runs.nodes.getById({ projectId, id: input.nodeRunId })
      const failure = resumeFailure(waiting, nodeRun, error)
      if (nodeRun) await endWaitOf(tx, nodeRun, error)

      // Nothing holds a waiting run, so its node ends without a token.
      const node =
        nodeRun?.status === "waiting" || nodeRun?.status === "running"
          ? await runs.nodes.finish({ projectId, id: nodeRun.id, status: "failed", error: failure })
          : null

      // Taken as a resume takes it, under the run's lock: it ends only if it still waits on the
      // node this resume was for. A run another delivery moved on is that delivery's.
      const taken = await runs.resume({
        projectId,
        id: runId,
        nodeRunId: input.nodeRunId,
        execution,
      })
      if (taken.outcome !== "resumed") throw new MovedOn()

      const run = await runs.finish({
        projectId,
        id: runId,
        executionToken: execution.token,
        status: "failed",
        error: failure,
      })

      return { node, run, failure }
    })
    .catch((reason: unknown) => {
      if (reason instanceof MovedOn) return null
      throw reason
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

/** Rolls back an end that found the run moved on under its lock. */
class MovedOn extends Error {
  readonly name = "MovedOn"
}

/** What the run waited on ends with it: a review still pending, an agent step still going. */
async function endWaitOf(tx: Storage, nodeRun: WorkflowNodeRunRecord, error: unknown) {
  const { projectId } = nodeRun

  if (nodeRun.nodeType === "intervention" && tx.workflowInterventions) {
    const { interventions } = await tx.workflowInterventions.list({
      projectId,
      nodeRunId: nodeRun.id,
      statuses: ["pending"],
      limit: 1,
    })
    const pending = interventions[0]
    if (pending) await tx.workflowInterventions.cancel({ projectId, id: pending.id })
  }

  if (nodeRun.nodeType === "agent" && tx.workflowRuns) {
    const agentNode = await tx.workflowRuns.agentNodes.getByNodeRunId({
      projectId,
      nodeRunId: nodeRun.id,
    })
    if (agentNode?.status !== "queued" && agentNode?.status !== "running") return

    await tx.workflowRuns.agentNodes.cancel({
      projectId,
      nodeRunId: nodeRun.id,
      error: captureSixbFailure(error, {
        allowedCodes: AGENT_RUN_FAILURE_CODES,
        defaultCode: "internal.unexpected",
      }),
    })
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
    child:
      nodeRun.nodeType === "agent"
        ? { type: "agent", agentStepId: nodeRun.nodeId }
        : { type: "intervention", interventionId: nodeRun.nodeId },
  })

  return captureSixbFailure(
    withFailureMessage(nodeFailure, `It could not resume at node '${nodeRun.nodeId}'.`),
    { allowedCodes: WORKFLOW_RUN_FAILURE_CODES, defaultCode: "internal.unexpected" }
  )
}
