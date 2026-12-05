import { createSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import {
  dispatchWorkflowChildren,
  type WorkflowChildRunRequest,
  type WorkflowParentNodeDefinition,
} from "@sixb/core/internal/workflows"
import type {
  WorkflowChildRunCounts,
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
} from "@sixb/core/storage"
import type { WorkflowNodeExecutionContext, WorkflowNodeOutcome } from "./node-executor"
import { parkWorkflowRun } from "./park"

/**
 * How often a parent looks at its children on its own while it waits. The last child to end wakes
 * it, in the transaction that ends it; this only bounds what a wake lost to a database that does
 * not run at READ COMMITTED would cost.
 */
const CHILDREN_RECHECK_MS = 15 * 60_000

/**
 * What a node that starts children does, on its first run and on each resume: it starts the
 * children it has not started yet, from the count it finds, then finishes with `finish` once all
 * of them ended, or parks until they have. The park counts them again under the run's lock, so a
 * child that ended between the two counts still makes the run due.
 */
export async function runChildren(input: {
  readonly node: WorkflowParentNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly context: WorkflowNodeExecutionContext
  /** How many children the node starts. */
  readonly expected: number
  /** The children from item `from` on, for the ones not started yet. */
  readonly children: (from: number) => readonly WorkflowChildRunRequest[]
  readonly siblingLimit?: number
  readonly finish: (counts: WorkflowChildRunCounts) => Promise<WorkflowNodeOutcome>
}): Promise<WorkflowNodeOutcome> {
  const { nodeRun, context } = input
  const { runtime, job } = context
  const count = () =>
    runtime.workflowRuns.children.count({
      projectId: runtime.projectId,
      parentNodeRunId: nodeRun.id,
    })

  let counts = await count()

  if (counts.total < input.expected) {
    await dispatchWorkflowChildren({
      projectId: runtime.projectId,
      storage: runtime.storage,
      events: runtime.events,
      queue: runtime.queues.workflows,
      parent: {
        runId: job.id,
        nodeRunId: nodeRun.id,
        executionId: runtime.sixb.execution.id,
        executionToken: job.execution.token,
      },
      ...(input.siblingLimit === undefined ? {} : { siblingLimit: input.siblingLimit }),
      children: input.children(counts.total),
    })
    context.markSideEffectBoundaryPassed()
    counts = await count()
  }

  if (allEnded(counts, input.expected)) return input.finish(counts)

  const waitingAt = new Date()
  const park = await parkWorkflowRun({
    context,
    nodeRun,
    reason: "children",
    waitingAt,
    wakeAt: new Date(waitingAt.getTime() + CHILDREN_RECHECK_MS),
    alongside: async (tx) => {
      const now = await tx.workflowRuns?.children.count({
        projectId: runtime.projectId,
        parentNodeRunId: nodeRun.id,
      })
      return now && allEnded(now, input.expected) ? { wakeAt: new Date() } : {}
    },
  })

  return { status: "waiting", park }
}

/** `workflow.child_failed`, naming the child that did not succeed. */
export function childFailed(input: {
  readonly context: WorkflowNodeExecutionContext
  readonly node: WorkflowParentNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly child: WorkflowRunRecord
  /** For a `.forEach()`: how many of its children did not succeed, of how many. */
  readonly failed?: { readonly count: number; readonly total: number }
}): Error {
  const { child, failed } = input
  const how = child.status === "cancelled" ? "was cancelled" : "failed"
  const message = failed
    ? `${failed.count} of ${failed.total} runs of '${child.workflowId}' did not succeed; run '${child.id}' ${how}.`
    : `Run '${child.id}' of '${child.workflowId}' ${how}.`

  const error = createSixbError(
    "workflow.child_failed",
    `[SixbWorkflowWorker] Workflow '${input.context.workflow.id}' node '${input.node.id}': ${message}`,
    {
      details: {
        workflowId: input.context.workflow.id,
        workflowRunId: input.context.job.id,
        nodeId: input.node.id,
        nodeRunId: input.nodeRun.id,
        childRunId: child.id,
        childWorkflowId: child.workflowId,
      },
    }
  )

  return withFailureMessage(error, message)
}

function allEnded(counts: WorkflowChildRunCounts, expected: number): boolean {
  return counts.total >= expected && counts.queued + counts.running + counts.waiting === 0
}
