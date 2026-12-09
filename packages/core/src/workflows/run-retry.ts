import { randomUUID } from "node:crypto"
import {
  createPrimitiveExecutionRecord,
  ensureExecutionRecord,
  executionRecordInputFromRuntime,
} from "../execution/durable"
import type { ExecutionContext } from "../execution/types"
import type { SixbRuntimeContext } from "../runtime/types"
import {
  type WorkflowNodeRunRecord,
  WorkflowRunError,
  type WorkflowRunRecord,
  type WorkflowRunStorage,
} from "../storage/workflow-runs"
import { isParentBusy } from "../storage/workflow-runs/provider"
import { startedNodeChange } from "./definition-change"
import { WorkflowRunRetryError, type WorkflowRunRetryRefusal } from "./errors"
import type { WorkflowDefinition } from "./types"

/** Where a failed run restarts, or why it can't. */
export type WorkflowRunRetryPlan =
  | {
      readonly retryable: true
      /** The node it restarts at: the one that failed, or the one after the last that ran. */
      readonly nodeIndex: number
      /** That node, as the workflow declares it now. Absent when the run failed after its last. */
      readonly node?: { readonly type: string; readonly id: string; readonly key: string }
    }
  | {
      readonly retryable: false
      readonly reason: WorkflowRunRetryRefusal
      /** One sentence, for a developer: what stands in the way, and what to do instead. */
      readonly message: string
    }

/** What deciding a retry reads of a run: its nodes, its parent and the runs it started. */
export interface WorkflowRunRetryState {
  readonly run: WorkflowRunRecord
  /** The workflow as it is now: null when a deploy removed it. */
  readonly workflow: WorkflowDefinition | null
  /** The run's node runs, in node order. */
  readonly nodeRuns: readonly WorkflowNodeRunRecord[]
  /** For a child: its parent and the parent's node that waits on it. */
  readonly parent?: WorkflowRunRecord | null
  readonly parentNode?: WorkflowNodeRunRecord | null
  /** For a child: how many of its node's other children are in progress. */
  readonly siblingsActive?: number
  /** How many runs it started are still active. */
  readonly activeChildren: number
}

/**
 * Where a failed run restarts: at its first node that did not finish, or at the next one when
 * every node it reached did. It restarts on the workflow as it is now, which must still fit what
 * it did: each node it ran keeps its position, kind, id and key (the check a resume makes). The
 * stored outputs are checked again when the run restarts.
 */
export function planWorkflowRunRetry(state: WorkflowRunRetryState): WorkflowRunRetryPlan {
  const { run, workflow, nodeRuns } = state
  const refuse = (reason: WorkflowRunRetryRefusal, message: string): WorkflowRunRetryPlan => ({
    retryable: false,
    reason,
    message: `[Sixb] Workflow run '${run.id}' can't be retried: ${message}`,
  })

  if (run.status !== "failed") {
    return refuse("not_failed", `it is ${run.status}; only a failed run is retried.`)
  }

  if (!workflow) {
    return refuse("workflow_removed", `workflow '${run.workflowId}' is no longer deployed.`)
  }

  if (run.parentRunId !== undefined) {
    if (run.parentNodeRunId === undefined) {
      return refuse("replaced", "a retry of its parent started another run in its place.")
    }

    const parentWaits = state.parent?.status === "running" || state.parent?.status === "waiting"
    const nodeWaits =
      state.parentNode?.status === "running" || state.parentNode?.status === "waiting"
    if (!parentWaits || !nodeWaits) {
      return refuse(
        "parent_ended",
        `its parent run '${run.parentRunId}' no longer waits for it; retry the parent instead.`
      )
    }

    if (isParentBusy(state.parentNode, state.siblingsActive ?? 0)) {
      return refuse(
        "parent_busy",
        "its parent's step is starting or ending its runs; try again in a moment."
      )
    }
  }

  if (state.activeChildren > 0) {
    return refuse("children_active", "the runs it started are still stopping; try again shortly.")
  }

  for (const nodeRun of nodeRuns) {
    const change = startedNodeChange(workflow, nodeRun)
    if (change) return refuse("workflow_changed", `the workflow changed since it ran: ${change}`)
  }

  const restart = nodeRuns.find((nodeRun) => !isSettled(nodeRun))
  if (restart?.nodeType === "agent") {
    return refuse(
      "agent_step",
      `it failed at the AI step '${restart.nodeId}', which a retry can't restart yet; request a new run.`
    )
  }

  const nodeIndex = restart?.nodeIndex ?? nodeRuns.length
  const node = workflow.nodes[nodeIndex]

  return {
    retryable: true,
    nodeIndex,
    ...(node ? { node: { type: node.type, id: node.id, key: node.key } } : {}),
  }
}

/** Reads what {@link planWorkflowRunRetry} decides from. */
export async function readWorkflowRunRetryState(
  storage: WorkflowRunStorage,
  run: WorkflowRunRecord,
  workflow: WorkflowDefinition | null
): Promise<WorkflowRunRetryState> {
  const { projectId, parentRunId, parentNodeRunId } = run

  const [nodes, active, parent, parentNode, siblings] = await Promise.all([
    storage.nodes.list({ projectId, workflowRunId: run.id, order: "asc" }),
    storage.list({
      projectId,
      parentRunId: run.id,
      statuses: ["queued", "running", "waiting"],
      limit: 1,
    }),
    parentRunId === undefined ? undefined : storage.getById({ projectId, id: parentRunId }),
    parentNodeRunId === undefined
      ? undefined
      : storage.nodes.getById({ projectId, id: parentNodeRunId }),
    parentNodeRunId === undefined
      ? undefined
      : storage.children.count({ projectId, parentNodeRunId }),
  ])

  return {
    run,
    workflow,
    nodeRuns: nodes.nodes,
    activeChildren: active.total,
    ...(parent === undefined ? {} : { parent }),
    ...(parentNode === undefined ? {} : { parentNode }),
    ...(siblings === undefined
      ? {}
      : { siblingsActive: siblings.queued + siblings.running + siblings.waiting }),
  }
}

export interface WorkflowRunRetryResult {
  /** The run, queued again under its id. */
  readonly run: WorkflowRunRecord
  readonly nodeIndex: number
}

/**
 * Takes a failed run back to the queue, to restart where it failed. Whoever asks is recorded with
 * an execution of their own, caused by their request, beside the run's: the run keeps its
 * requester and runs as it did, and the activity shows who retried it. Its job is asked for after
 * commit; a lost one costs a wait, as for any queued run, which the runs pass finds.
 *
 * The caller has checked that its principal may see the run and start its workflow.
 */
export async function retryWorkflowRun(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  run: WorkflowRunRecord,
  workflow: WorkflowDefinition | null
): Promise<WorkflowRunRetryResult> {
  const storage = runtime.storage.workflowRuns
  if (!storage) throw new Error("[Sixb] Workflow run storage is not configured.")

  const plan = planWorkflowRunRetry(await readWorkflowRunRetryState(storage, run, workflow))
  if (!plan.retryable) throw new WorkflowRunRetryError(plan.reason, plan.message)

  const caller = await ensureExecutionRecord(
    runtime.storage.executions,
    executionRecordInputFromRuntime({
      execution,
      runtimeAuthorization: runtime.runtimeAuthorization,
    })
  )
  const retriedAt = new Date()

  const retried = await runtime.storage
    .transaction(async (tx) => {
      if (!tx.workflowRuns) throw new Error("[Sixb] Workflow run storage is not configured.")

      await tx.executions.create(
        createPrimitiveExecutionRecord({
          id: `exec_${randomUUID()}`,
          primitive: { kind: "workflow", id: run.workflowId, runId: run.id },
          origin: { type: "execution", parent: caller },
        })
      )

      return tx.workflowRuns.retry({
        projectId: run.projectId,
        id: run.id,
        nodeIndex: plan.nodeIndex,
        retriedAt,
      })
    })
    .catch(async (error: unknown) => {
      if (!(error instanceof WorkflowRunError)) throw error
      throw await refusalSince(storage, run, workflow)
    })

  // A child waits for its node to admit it, which asks for its job then.
  if (retried.siblingLimit === undefined || retried.admittedAt !== undefined) {
    await runtime.queues.workflows
      .enqueue({
        projectId: run.projectId,
        jobs: [
          {
            id: run.id,
            type: "workflow.run.requested",
            payload: { runId: run.id },
            replace: true,
          },
        ],
      })
      .catch((error: unknown) => {
        console.error(
          `[Sixb] Could not queue the retry of workflow run '${run.id}'; the runs pass will.`,
          error
        )
      })
  }

  await runtime.events.emit(
    {
      events: [
        {
          type: "workflow.run.retried",
          payload: {
            workflowId: run.workflowId,
            runId: run.id,
            nodeIndex: plan.nodeIndex,
            ...(plan.node ? { nodeId: plan.node.id } : {}),
            retriedAt: retriedAt.toISOString(),
            ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
          },
        },
      ],
      correlationId: caller.correlationId,
    },
    { source: "Sixb" }
  )

  return { run: retried, nodeIndex: plan.nodeIndex }
}

/**
 * Why the store refused a retry the plan allowed: the run moved in between, retried by another
 * request first, or its children or parent changed. Said as any refusal is.
 */
async function refusalSince(
  storage: WorkflowRunStorage,
  run: WorkflowRunRecord,
  workflow: WorkflowDefinition | null
): Promise<WorkflowRunRetryError> {
  const now = await storage.getById({ projectId: run.projectId, id: run.id })
  const plan = now
    ? planWorkflowRunRetry(await readWorkflowRunRetryState(storage, now, workflow))
    : null

  return plan && !plan.retryable
    ? new WorkflowRunRetryError(plan.reason, plan.message)
    : new WorkflowRunRetryError(
        "not_failed",
        `[Sixb] Workflow run '${run.id}' can't be retried: it changed while the retry was asked for.`
      )
}

function isSettled(nodeRun: WorkflowNodeRunRecord): boolean {
  return nodeRun.status === "succeeded" || nodeRun.status === "skipped"
}
