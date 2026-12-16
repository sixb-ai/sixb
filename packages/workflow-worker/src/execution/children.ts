import { createSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import {
  childStepSimulation,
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
import { childrenFailedByRequest, markRequestedFailure } from "./requested-failure"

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
  /**
   * For a node a retry restarted: the children of its earlier attempts it starts again, the
   * statuses to look among, and the run that replaces one, or null to keep it.
   */
  readonly replacements?: {
    readonly among: readonly WorkflowRunRecord["status"][]
    readonly replace: (child: WorkflowRunRecord) => WorkflowChildRunRequest | null
  }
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

  // Each child runs as the parent's request decided for this node's writebacks.
  const simulate = childStepSimulation(job.simulate, input.node.key)

  const dispatch = async (requested: readonly WorkflowChildRunRequest[]) => {
    const children =
      simulate === undefined ? requested : requested.map((child) => ({ ...child, simulate }))

    await dispatchWorkflowChildren({
      projectId: runtime.projectId,
      storage: runtime.storage,
      events: runtime.events,
      parent: {
        runId: job.id,
        nodeRunId: nodeRun.id,
        executionId: runtime.sixb.execution.id,
        executionToken: job.execution.token,
      },
      ...(input.siblingLimit === undefined ? {} : { siblingLimit: input.siblingLimit }),
      children,
    })
    context.markSideEffectBoundaryPassed()
  }

  // Each replacement takes its child's place in one transaction: a node recovered mid-way finds
  // the children still to replace where they were, and no item twice. A child retried alone since
  // this read stays the node's, in its item's place, and its replacement is never queued.
  if (nodeRun.restartAttempt !== undefined && input.replacements) {
    const replacing = await childrenToReplace(context, nodeRun, input.replacements)
    if (replacing.length > 0) await dispatch(replacing)
  }

  let counts = await count()

  if (counts.total < input.expected) {
    await dispatch(input.children(counts.total))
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

/** Children read at a time, looking for the ones a restarted node replaces. */
const REPLACEMENT_PAGE = 500

async function childrenToReplace(
  context: WorkflowNodeExecutionContext,
  nodeRun: WorkflowNodeRunRecord,
  replacements: NonNullable<Parameters<typeof runChildren>[0]["replacements"]>
): Promise<readonly WorkflowChildRunRequest[]> {
  const { runtime } = context
  const replacing: WorkflowChildRunRequest[] = []

  for (let offset = 0; ; offset += REPLACEMENT_PAGE) {
    const page = await runtime.workflowRuns.list({
      projectId: runtime.projectId,
      parentNodeRunId: nodeRun.id,
      statuses: replacements.among,
      order: "asc",
      limit: REPLACEMENT_PAGE,
      offset,
    })

    for (const child of page.runs) {
      const replacement = replacements.replace(child)
      if (replacement) replacing.push(replacement)
    }

    if (!page.hasMore) return replacing
  }
}

/**
 * `workflow.child_failed`, naming the child that did not succeed: a requested failure when the
 * node's request decided for its children and each that did not succeed failed only by request.
 */
export async function childFailed(input: {
  readonly context: WorkflowNodeExecutionContext
  readonly node: WorkflowParentNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly child: WorkflowRunRecord
  /** For a `.forEach()`: how many of its children did not succeed, of how many. */
  readonly failed?: { readonly count: number; readonly total: number }
}): Promise<Error> {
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

  const failure = withFailureMessage(error, message)
  const { context, node, nodeRun } = input
  const decided = childStepSimulation(context.job.simulate, node.key) !== undefined

  return decided && (await childrenFailedByRequest(context.runtime, nodeRun.id))
    ? markRequestedFailure(failure)
    : failure
}

function allEnded(counts: WorkflowChildRunCounts, expected: number): boolean {
  return counts.total >= expected && counts.queued + counts.running + counts.waiting === 0
}
