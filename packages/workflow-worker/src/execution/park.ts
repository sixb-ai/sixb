import type { Storage } from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import type {
  ParkedWorkflowRun,
  WorkflowNodeRunRecord,
  WorkflowWaitReason,
} from "@sixb/core/storage"
import type { WorkflowNodeExecutionContext } from "./node-executor"

export interface WorkflowParkInput<T> {
  readonly context: WorkflowNodeExecutionContext
  readonly nodeRun: WorkflowNodeRunRecord
  readonly reason: WorkflowWaitReason
  readonly waitingAt: Date
  /** For a wait that ends at a known time. Otherwise whatever ends the wait wakes the run. */
  readonly wakeAt?: Date
  /**
   * What the wait needs on record, written in the park's own transaction once it holds the run: a
   * wake that ends the run's wait meanwhile waits for this commit. Its `wakeAt` makes the run due,
   * for a wait already over when it is counted.
   */
  readonly alongside?: (tx: Storage) => Promise<WorkflowParkAlongside<T>>
}

export interface WorkflowParkAlongside<T> {
  readonly value?: T
  readonly wakeAt?: Date
}

export interface WorkflowPark<T> extends ParkedWorkflowRun {
  readonly reason: WorkflowWaitReason
  readonly waitingAt: Date
  /** What `alongside` wrote, when the park had one. */
  readonly value: T | undefined
}

/**
 * Parks the run on its running node, with what the wait needs, in one transaction the execution's
 * token fences: a run never waits without what it waits for, and a stale execution parks nothing.
 * The park comes first, so the transaction holds the run before `alongside` reads or writes. A
 * wait due at a known time asks for its resume once that commits.
 */
export async function parkWorkflowRun<T = undefined>(
  input: WorkflowParkInput<T>
): Promise<WorkflowPark<T>> {
  const { context, nodeRun } = input
  const { runtime, job } = context

  const parked = await runtime.storage.transaction(async (tx) => {
    const workflowRuns = tx.workflowRuns
    if (!workflowRuns) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow '${context.workflow.id}' cannot park without storage.workflowRuns.`,
        {
          details: {
            workflowId: context.workflow.id,
            workflowRunId: job.id,
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
          },
        }
      )
    }

    const parked = await workflowRuns.park({
      projectId: runtime.projectId,
      id: job.id,
      nodeRunId: nodeRun.id,
      reason: input.reason,
      waitingAt: input.waitingAt,
      ...(input.wakeAt ? { wakeAt: input.wakeAt } : {}),
      executionToken: job.execution?.token,
    })

    const alongside = await input.alongside?.(tx)
    if (!alongside?.wakeAt) return { ...parked, value: alongside?.value }

    const woken = await workflowRuns.wake({
      projectId: runtime.projectId,
      id: job.id,
      nodeRunId: nodeRun.id,
      wakeAt: alongside.wakeAt,
    })

    return { ...parked, run: woken?.run ?? parked.run, value: alongside.value }
  })

  // A lost enqueue costs a wait, not the run: the `runs` pass finds the wake time.
  await enqueueWorkflowResume(runtime.queues.workflows, {
    projectId: runtime.projectId,
    run: parked.run,
  }).catch((error: unknown) => {
    console.error(
      `[SixbWorkflowWorker] Could not queue the resume of workflow run '${job.id}'; the runs pass will.`,
      error
    )
  })

  return { ...parked, reason: input.reason, waitingAt: input.waitingAt }
}
