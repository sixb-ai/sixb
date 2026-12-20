import type { StorageTransaction } from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { appendEventsIn } from "@sixb/core/internal/events"
import { workflowNodeWaitingEvent, workflowRunWaitingEvent } from "@sixb/core/internal/workflows"
import type {
  ParkedWorkflowRun,
  WorkflowNodeRunRecord,
  WorkflowWaitReason,
} from "@sixb/core/storage"
import type { WorkflowNodeExecutionContext } from "./node-executor"

export interface WorkflowParkInput {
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
  readonly alongside?: (tx: StorageTransaction) => Promise<WorkflowParkAlongside>
}

export interface WorkflowParkAlongside {
  readonly wakeAt?: Date
}

export interface WorkflowPark extends ParkedWorkflowRun {
  readonly reason: WorkflowWaitReason
  readonly waitingAt: Date
}

/**
 * Parks the run on its running node, with what the wait needs, in one transaction the execution's
 * token fences: a run never waits without what it waits for, and a stale execution parks nothing.
 * The park comes first, so the transaction holds the run before `alongside` reads or writes. A
 * wait due at a known time is due from that commit on: a claim takes the run up then.
 */
export async function parkWorkflowRun(input: WorkflowParkInput): Promise<WorkflowPark> {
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

    await appendEventsIn(tx, {
      projectId: runtime.projectId,
      correlationId: runtime.sixb.execution.correlationId,
      events: [
        workflowNodeWaitingEvent(parked.node, context.workflow.nodes.length, {
          reason: input.reason,
          waitingAt: input.waitingAt,
          ...(input.wakeAt ? { wakeAt: input.wakeAt } : {}),
        }),
        workflowRunWaitingEvent(parked.run, input.waitingAt),
      ],
    })
    if (!alongside?.wakeAt) return parked

    const woken = await workflowRuns.wake({
      projectId: runtime.projectId,
      id: job.id,
      nodeRunId: nodeRun.id,
      wakeAt: alongside.wakeAt,
    })

    return { ...parked, run: woken?.run ?? parked.run }
  })

  return { ...parked, reason: input.reason, waitingAt: input.waitingAt }
}
