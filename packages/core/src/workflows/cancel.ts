import type { Principal } from "../auth"
import type { SixbFailure } from "../errors/types"
import type { DomainEventLog } from "../events"
import type { Queue, WorkflowQueueJob } from "../queues"
import type { Storage } from "../storage"
import type { AgentRunFailureCode } from "../storage/agents"
import { isStorageSerializationFailure } from "../storage/errors"
import type {
  CancelledWorkflowRun,
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
} from "../storage/workflow-runs"
import { wakeAfterWorkflowRunEnded } from "./children"
import { wakeNextWorkflowRun } from "./concurrency"

export interface CancelWorkflowRunWithWaitsInput {
  readonly projectId: string
  readonly runId: string
  readonly cancelledAt: Date
  readonly error: SixbFailure<WorkflowRunFailureCode>
  /** Why an agent step the run waits for ends. */
  readonly agentError: (node: WorkflowNodeRunRecord) => SixbFailure<AgentRunFailureCode>
  readonly cancelledBy?: Principal
}

/** A park or a node start that lands during a cancel makes it go round again; this many times. */
const CANCEL_ATTEMPTS = 5
const CANCEL_BACKOFF_MS = 20

/**
 * Ends a run `cancelled` with what it waits for, in one transaction: its pending review and its
 * agent step, then its nodes and the run. That is the order every writer of them takes their locks
 * in: an answer locks its review, then the run; an agent step its own row, its node, then the run;
 * a worker a node, then the run. A node that started or parked after the first read makes the
 * storage cancel refuse, and the cancel goes round again, so no wait outlives the run.
 */
export async function cancelWorkflowRunWithWaits(
  storage: Pick<Storage, "transaction">,
  input: CancelWorkflowRunWithWaitsInput
): Promise<CancelledWorkflowRun> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await cancelOnce(storage, input)
    } catch (error) {
      if (!isStorageSerializationFailure(error) || attempt >= CANCEL_ATTEMPTS) throw error
      await new Promise((resolve) => setTimeout(resolve, CANCEL_BACKOFF_MS * attempt))
    }
  }
}

async function cancelOnce(
  storage: Pick<Storage, "transaction">,
  input: CancelWorkflowRunWithWaitsInput
): Promise<CancelledWorkflowRun> {
  const { projectId, runId, cancelledAt } = input

  return storage.transaction(async (tx) => {
    const runs = tx.workflowRuns
    if (!runs) throw new Error("[Sixb] Workflow storage disappeared during cancellation.")

    const { nodes } = await runs.nodes.list({
      projectId,
      workflowRunId: runId,
      statuses: ["running", "waiting"],
      order: "asc",
    })

    for (const node of nodes) {
      if (node.nodeType === "agent") {
        const agentNode = await runs.agentNodes.getByNodeRunId({ projectId, nodeRunId: node.id })
        if (agentNode?.status !== "queued" && agentNode?.status !== "running") continue

        await runs.agentNodes.cancel({
          projectId,
          nodeRunId: node.id,
          completedAt: cancelledAt,
          error: input.agentError(node),
        })
      }

      if (node.nodeType === "intervention" && tx.workflowInterventions) {
        const pending = await tx.workflowInterventions.list({
          projectId,
          workflowRunId: runId,
          nodeRunId: node.id,
          statuses: ["pending"],
          limit: 1,
        })
        const intervention = pending.interventions[0]
        if (!intervention) continue

        await tx.workflowInterventions.cancel({
          projectId,
          id: intervention.id,
          cancelledAt,
          ...(input.cancelledBy ? { cancelledBy: input.cancelledBy } : {}),
        })
      }
    }

    return runs.cancel({
      projectId,
      id: runId,
      cancelledAt,
      error: input.error,
      nodeRunIds: nodes.map((node) => node.id),
    })
  })
}

/** Children one call ends at once: queued ones in one write, those in progress one by one. */
const CHILDREN_BATCH = 500

export interface CancelWorkflowChildrenInput
  extends Omit<CancelWorkflowRunWithWaitsInput, "runId"> {
  /** A run that ended: it starts no child from here on. */
  readonly parentRunId: string
  /** About how many runs one call ends: the rest is for the next call, `more` says so. */
  readonly budget: number
  readonly queue: Pick<Queue<WorkflowQueueJob>, "enqueue">
  readonly events: Pick<DomainEventLog, "emit">
  readonly source: string
}

export interface CancelledWorkflowChildren {
  /** Every run the cascade ended, children of children included. */
  readonly runs: readonly WorkflowRunRecord[]
  /** The nodes it ended, for the agent steps among them to be told. */
  readonly nodes: readonly WorkflowNodeRunRecord[]
  /** Whether children are left, past the budget: another call goes on. */
  readonly more: boolean
}

/**
 * Ends what an ended run started, and what those started, `cancelled`, up to about `budget` runs:
 * queued children in batches of one write, those in progress one at a time with what they wait
 * for. The parent ended first, so it starts none meanwhile, and a claim refuses its queued ones.
 * The caller goes on while `more` (a worker, with the parent's resume job); a child that cannot be
 * ended now is left to the runs pass, which finishes a cascade a crash cut short
 * (`children.listOrphaned`).
 */
export async function cancelWorkflowChildren(
  storage: Pick<Storage, "transaction" | "workflowRuns" | "executions">,
  input: CancelWorkflowChildrenInput
): Promise<CancelledWorkflowChildren> {
  const runs = storage.workflowRuns
  if (!runs) throw new Error("[Sixb] Workflow run storage is not configured.")

  const { projectId, parentRunId } = input
  const batch = Math.max(Math.min(CHILDREN_BATCH, input.budget), 1)
  const ended: WorkflowRunRecord[] = []
  const nodes: WorkflowNodeRunRecord[] = []

  // Queued ones first, a batch at a time: they have nothing to wait for, nor children.
  while (ended.length < input.budget) {
    const queued = await runs.children.cancelQueued({
      projectId,
      parentRunId,
      limit: batch,
      cancelledAt: input.cancelledAt,
      error: input.error,
    })
    ended.push(...queued)
    await announceCancelled(storage, input, queued)

    if (queued.length < batch) break
  }

  // Then those in progress, with what they wait for. Each that ended asks for its own children's
  // cascade, as any run that ends does: a tree ends a level at a time, never in one call. A child
  // that could not be ended stays active, and is tried once per call: a page reads past them.
  const tried = new Set<string>()
  const untried = async (statuses: WorkflowRunRecord["status"][], limit: number) => {
    const { runs: listed } = await runs.list({
      projectId,
      parentRunId,
      statuses,
      limit: limit + tried.size,
    })
    return listed.filter((child) => !tried.has(child.id)).slice(0, limit)
  }

  while (ended.length < input.budget) {
    const next = await untried(["running", "waiting"], batch)
    if (next.length === 0) break

    for (const child of next) {
      tried.add(child.id)

      const cancelled = await cancelWorkflowRunWithWaits(storage, {
        ...input,
        runId: child.id,
      }).catch((error: unknown) => {
        console.error(
          `[Sixb] Could not cancel workflow run '${child.id}' with its parent; the runs pass will.`,
          error
        )
        return null
      })
      if (!cancelled) continue

      ended.push(cancelled.run)
      nodes.push(...cancelled.nodes)
      await announceCancelled(storage, input, [cancelled.run])
      await wakeAfterWorkflowRunEnded(input.queue, runs, cancelled.run)
    }
  }

  // More is left when a child this call has not tried is still active: past the budget, or one a
  // worker claimed meanwhile. Those it tried and could not end are the runs pass's.
  const left = await untried(["queued", "running", "waiting"], 1)
  return { runs: ended, nodes, more: left.length > 0 }
}

/** The finished events of children a cascade ended, and the next run of a queued one's key. */
async function announceCancelled(
  storage: Pick<Storage, "workflowRuns" | "executions">,
  input: CancelWorkflowChildrenInput,
  cancelled: readonly WorkflowRunRecord[]
): Promise<void> {
  const [first] = cancelled
  if (!first || !storage.workflowRuns) return

  // Children share their parent's correlation, as they share its requester.
  const execution = await storage.executions.getById({
    projectId: input.projectId,
    id: first.executionId,
  })
  await input.events.emit(
    {
      events: cancelled.map((run) => ({
        type: "workflow.run.finished" as const,
        payload: {
          workflowId: run.workflowId,
          runId: run.id,
          status: "cancelled" as const,
          finishedAt: (run.finishedAt ?? input.cancelledAt).toISOString(),
          error: input.error,
          ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
        },
      })),
      ...(execution ? { correlationId: execution.correlationId } : {}),
    },
    { source: input.source }
  )

  for (const run of cancelled) {
    // A queued child that ends lets the next run of its key go; one in progress did, as it ended.
    if (run.concurrencyKey !== undefined && run.attempt === 0) {
      await wakeNextWorkflowRun(input.queue, storage.workflowRuns, run)
    }
  }
}
