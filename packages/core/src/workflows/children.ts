import type { Queue, WorkflowQueueJob } from "../queues"
import type { WorkflowRunRecord, WorkflowRunStorage } from "../storage/workflow-runs"
import { resumeJobId } from "../workers/job-ids"
import { wakeNextWorkflowRun } from "./concurrency"
import { WorkflowDefinitionError } from "./errors"
import type { WorkflowDefinition, WorkflowNodeDefinition } from "./types"
import { enqueueWorkflowResume } from "./wake"

/** A node that starts child runs: `.then(childWorkflow)`. */
export type WorkflowParentNodeDefinition = Extract<
  WorkflowNodeDefinition,
  { readonly type: "workflow" }
>

/**
 * The id of the run a `.then(childWorkflow)` node starts: `<parentRunId>:workflow:<nodeIndex>`.
 * Deterministic, so a node that starts its child again after a crash finds the one it started.
 *
 * Retrying a failed run (later) restarts a node under the same run id: the ids it derives then
 * have to carry the node's attempt.
 */
export function workflowChildRunId(parentRunId: string, nodeIndex: number): string {
  return `${parentRunId}:workflow:${nodeIndex}`
}

/** The fields a child node's output always has: the child's declared output, or its run id. */
export function childNodeOutputFields(
  node: WorkflowParentNodeDefinition
): Readonly<Record<string, unknown>> {
  return node.workflow.output ?? { runId: "string" }
}

/**
 * Every child a workflow starts is registered, and no workflow reaches itself through its
 * children: a run would wait on a run of its own workflow, which waits on another, without end.
 */
export function assertWorkflowChildren(workflows: readonly WorkflowDefinition[]): void {
  const byId = new Map(workflows.map((workflow) => [workflow.id, workflow]))

  for (const workflow of workflows) {
    for (const node of workflow.nodes) {
      if (node.type !== "workflow") continue

      if (byId.get(node.workflow.id) === undefined) {
        throw new WorkflowDefinitionError(
          `Workflow "${workflow.id}" runs workflow "${node.workflow.id}", which is not registered. Export it from 'workflows/' or add it to 'workflows' in createSixb().`
        )
      }
    }
  }

  const done = new Set<string>()
  const visit = (workflow: WorkflowDefinition, path: readonly string[]): void => {
    if (done.has(workflow.id)) return

    if (path.includes(workflow.id)) {
      const cycle = [...path.slice(path.indexOf(workflow.id)), workflow.id]
      throw new WorkflowDefinitionError(
        `Workflow "${workflow.id}" runs itself through its children: ${cycle.map((id) => `"${id}"`).join(" → ")}. A run would wait on a run of its own workflow without end.`
      )
    }

    for (const node of workflow.nodes) {
      if (node.type !== "workflow") continue

      const child = byId.get(node.workflow.id)
      if (child) visit(child, [...path, workflow.id])
    }

    done.add(workflow.id)
  }

  for (const workflow of workflows) visit(workflow, [])
}

/**
 * What a run that ended lets go on, once its end committed:
 * - the next run of its key;
 * - its parent, which its end woke in that transaction when it was the last of its node's
 *   children to end;
 * - its own children, when it ended any other way than with all of them ended: its resume job
 *   ends them in batches, on a worker (see `cancelWorkflowChildren`).
 *
 * A lost ask costs a wait, never the run: the runs pass finds a parent due, and children whose
 * parent has ended.
 */
export async function wakeAfterWorkflowRunEnded(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  runs: Pick<WorkflowRunStorage, "oldestQueued" | "children" | "getById" | "list">,
  run: WorkflowRunRecord
): Promise<void> {
  await wakeNextWorkflowRun(queue, runs, run)

  try {
    await cascadeFromEndedRun(queue, runs, run)

    const { parentRunId, parentNodeRunId } = run
    if (parentRunId === undefined || parentNodeRunId === undefined) return

    const parent = await runs.getById({ projectId: run.projectId, id: parentRunId })
    if (parent?.status !== "waiting" || parent.wait?.nodeRunId !== parentNodeRunId) return

    const wakeAt = parent.wait.wakeAt
    if (wakeAt && wakeAt.getTime() <= Date.now()) {
      await enqueueWorkflowResume(queue, { projectId: run.projectId, run: parent })
    }
  } catch (error) {
    console.error(`[Sixb] Could not wake what waits on workflow run '${run.id}'.`, error)
  }
}

/**
 * A run that failed or was cancelled may leave children running: its resume job, which a worker
 * delivers to an ended run only to end them, asks the cascade to go on. A run that succeeded
 * waited for all of them.
 */
async function cascadeFromEndedRun(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  runs: Pick<WorkflowRunStorage, "list">,
  run: WorkflowRunRecord
): Promise<void> {
  if (run.status !== "failed" && run.status !== "cancelled") return

  const active = await runs.list({
    projectId: run.projectId,
    parentRunId: run.id,
    statuses: ["queued", "running", "waiting"],
    limit: 1,
  })
  if (active.runs.length > 0) await enqueueChildrenCascade(queue, run)
}

/** The resume job of an ended run that still has children, which ends a batch of them. */
export async function enqueueChildrenCascade(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  run: Pick<WorkflowRunRecord, "projectId" | "id" | "currentNodeIndex">
): Promise<void> {
  await queue.enqueue({
    projectId: run.projectId,
    jobs: [
      {
        id: resumeJobId(run.id),
        type: "workflow.run.resume.requested",
        payload: { runId: run.id, nodeRunId: `${run.id}:node:${run.currentNodeIndex ?? 0}` },
        replace: true,
      },
    ],
  })
}
