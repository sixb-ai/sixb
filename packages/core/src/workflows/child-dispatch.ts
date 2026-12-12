import { randomUUID } from "node:crypto"
import type { DomainEventLog } from "../events"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { Queue, WorkflowQueueJob } from "../queues"
import type { Storage } from "../storage"
import type { ExecutionRecord } from "../storage/executions"
import {
  type QueueWorkflowChildRunInput,
  WorkflowReplacedChildRetriedError,
  type WorkflowRunRecord,
  type WorkflowRunSimulation,
} from "../storage/workflow-runs"
import { workflowRunConcurrencyKey } from "./concurrency"
import { WorkflowValidationError } from "./errors"
import type { WorkflowDefinition, WorkflowIOSnapshot } from "./types"

/** Children one transaction queues: short enough to hold the parent's row briefly. */
const CHILD_BATCH = 200

/** One run a workflow node starts, its input already checked against the child's. */
export interface WorkflowChildRunRequest {
  readonly id: string
  readonly workflow: WorkflowDefinition
  readonly input: WorkflowIOSnapshot
  /** What its parent's request decided for the writebacks of the node that starts it. */
  readonly simulate?: WorkflowRunSimulation
  readonly itemIndex?: number
  /** An ended child of the node, from an attempt before a retry, that this one replaces. */
  readonly replaces?: string
}

export interface DispatchWorkflowChildrenInput {
  readonly projectId: string
  readonly storage: Pick<Storage, "transaction" | "executions">
  readonly events: Pick<DomainEventLog, "emit">
  readonly queue: Pick<Queue<WorkflowQueueJob>, "enqueue">
  readonly parent: {
    readonly runId: string
    readonly nodeRunId: string
    /** The parent's own execution: each child's is caused by it, and keeps its requester. */
    readonly executionId: string
    readonly executionToken: string
  }
  /** For a `.forEach()`: how many of the node's children may be in progress at once. */
  readonly siblingLimit?: number
  readonly children: readonly WorkflowChildRunRequest[]
}

/**
 * Queues the runs a node starts, in batches: each batch is one transaction, which writes its
 * children's executions and runs, and which the parent's token fences, so a parent cancelled or
 * taken over meanwhile starts nothing more. Children skip the admission a request goes through:
 * their inputs come from a run already admitted, under its requester, and they never join a
 * queued run, since their parent waits on them by id.
 *
 * Batches commit in order, so the children that exist after a crash are the first ones: a node
 * that starts again from the count it finds starts each child once. After each batch, the jobs of
 * the children that may start are asked for.
 */
export async function dispatchWorkflowChildren(
  input: DispatchWorkflowChildrenInput
): Promise<readonly WorkflowRunRecord[]> {
  const { projectId, storage, parent } = input

  const parentExecution = await storage.executions.getById({
    projectId,
    id: parent.executionId,
  })
  if (!parentExecution) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow run '${parent.runId}' references missing execution '${parent.executionId}'.`
    )
  }

  const queued: WorkflowRunRecord[] = []

  for (let start = 0; start < input.children.length; start += CHILD_BATCH) {
    const queuedAt = new Date()
    const runs = await queueBatch(
      input,
      parentExecution,
      input.children.slice(start, start + CHILD_BATCH),
      queuedAt
    )

    await input.events.emit(
      {
        events: runs.map((run) => ({
          type: "workflow.run.queued" as const,
          payload: {
            workflowId: run.workflowId,
            runId: run.id,
            queuedAt: queuedAt.toISOString(),
            parentRunId: parent.runId,
            ...(run.concurrencyKey === undefined ? {} : { concurrencyKey: run.concurrencyKey }),
          },
        })),
        correlationId: parentExecution.correlationId,
      },
      { source: "Sixb" }
    )

    // The children that may start now start while the next batch is written: all of them, or a
    // `.forEach()`'s first window, which the batch admitted.
    await enqueueChildren(input, runs)
    queued.push(...runs)
  }

  return queued
}

/**
 * One batch, in one transaction. A child the batch replaces that a retry of its own took up again
 * since the node read it stays the node's child, as that retry made it, and the item is that run's:
 * the store refuses the batch, which goes again without the replacement. The execution written for
 * the replacement rolls back with the rest.
 */
async function queueBatch(
  input: DispatchWorkflowChildrenInput,
  parentExecution: ExecutionRecord,
  requests: readonly WorkflowChildRunRequest[],
  queuedAt: Date
): Promise<readonly WorkflowRunRecord[]> {
  const { projectId, storage, parent } = input
  let batch = requests

  while (batch.length > 0) {
    try {
      return await storage.transaction(async (tx) => {
        if (!tx.workflowRuns) {
          throw new WorkflowValidationError("[Sixb] Workflow run storage is not configured.")
        }

        const executions = batch.map((child) =>
          createPrimitiveExecutionRecord({
            id: `exec_${randomUUID()}`,
            primitive: { kind: "workflow", id: child.workflow.id, runId: child.id },
            origin: { type: "execution", parent: parentExecution },
          })
        )
        await tx.executions.createMany(executions)

        const children: QueueWorkflowChildRunInput[] = batch.map((child, index) => {
          const concurrencyKey = workflowRunConcurrencyKey(child.workflow, child.input)
          return {
            id: child.id,
            executionId: executions[index]?.id ?? "",
            workflowId: child.workflow.id,
            input: child.input,
            ...(child.simulate === undefined ? {} : { simulate: child.simulate }),
            ...(concurrencyKey === undefined ? {} : { concurrencyKey }),
            ...(child.itemIndex === undefined ? {} : { itemIndex: child.itemIndex }),
            ...(child.replaces === undefined ? {} : { replaces: child.replaces }),
          }
        })

        return tx.workflowRuns.children.queue({
          projectId,
          parentRunId: parent.runId,
          parentNodeRunId: parent.nodeRunId,
          executionToken: parent.executionToken,
          queuedAt,
          ...(input.siblingLimit === undefined ? {} : { siblingLimit: input.siblingLimit }),
          runs: children,
        })
      })
    } catch (error) {
      if (!(error instanceof WorkflowReplacedChildRetriedError)) throw error

      const retried = new Set(error.runIds)
      const kept = batch.filter(
        (child) => child.replaces === undefined || !retried.has(child.replaces)
      )
      if (kept.length === batch.length) throw error

      batch = kept
    }
  }

  return []
}

/** A lost job costs a wait, not the child: the runs pass finds a child that may start, jobless. */
async function enqueueChildren(
  input: DispatchWorkflowChildrenInput,
  runs: readonly WorkflowRunRecord[]
): Promise<void> {
  const ready = runs.filter((run) => input.siblingLimit === undefined || run.admittedAt)
  if (ready.length === 0) return

  await input.queue
    .enqueue({
      projectId: input.projectId,
      jobs: ready.map((run) => ({
        id: run.id,
        type: "workflow.run.requested" as const,
        payload: { runId: run.id },
        replace: true as const,
      })),
    })
    .catch((error: unknown) => {
      console.error(
        `[Sixb] Could not queue the children of workflow run '${input.parent.runId}'; the runs pass will.`,
        error
      )
    })
}
