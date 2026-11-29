import { createHash } from "node:crypto"
import { stableJsonStringify } from "../json"
import type { Queue, WorkflowQueueJob } from "../queues"
import type { WorkflowRunRecord, WorkflowRunStorage } from "../storage/workflow-runs"
import { resumeJobId } from "../workers/job-ids"
import { wakeNextWorkflowRun } from "./concurrency"
import { WorkflowDefinitionError } from "./errors"
import type {
  WorkflowDefinition,
  WorkflowForEachNodeDefinition,
  WorkflowForEachOptions,
  WorkflowIOSnapshot,
  WorkflowNodeDefinition,
} from "./types"
import { enqueueWorkflowResume } from "./wake"

/**
 * The fingerprint of a `.forEach()` node's items, as their children store them: a node recovered
 * mid-dispatch computes its items again, and goes on only when they are the ones it started from.
 */
export function hashForEachItems(items: readonly WorkflowIOSnapshot[]): string {
  return createHash("sha256").update(stableJsonStringify(items)).digest("hex")
}

/** Items one `.forEach()` node may start a child for. */
export const MAX_FOR_EACH_ITEMS = 10_000

const DEFAULT_FOR_EACH_CONCURRENCY = 10
const MAX_FOR_EACH_CONCURRENCY = 100

/** A node that starts child runs: `.then(childWorkflow)` or `.forEach(childWorkflow, items)`. */
export type WorkflowParentNodeDefinition = Extract<
  WorkflowNodeDefinition,
  { readonly type: "workflow" | "forEach" }
>

/** `.forEach()`'s options, checked once, when the workflow is defined, defaults filled in. */
export function forEachPolicy(input: {
  readonly workflowId: string
  readonly childId: string
  readonly options: unknown
}): Pick<WorkflowForEachNodeDefinition, "concurrency" | "results" | "allowFailures"> {
  const subject = `Workflow "${input.workflowId}" .forEach(${input.childId}, …)`
  const given = input.options ?? {}

  if (!isRecord(given)) {
    throw new WorkflowDefinitionError(
      `${subject} options must be an object: { concurrency, results, allowFailures }.`
    )
  }

  const known = ["concurrency", "results", "allowFailures"]
  const unknown = Object.keys(given).filter((name) => !known.includes(name))
  if (unknown.length > 0) {
    throw new WorkflowDefinitionError(
      `${subject} has unknown option ${unknown.map((name) => `"${name}"`).join(", ")}. Use concurrency, results and allowFailures.`
    )
  }

  const {
    concurrency = DEFAULT_FOR_EACH_CONCURRENCY,
    results = false,
    allowFailures = false,
  } = given as WorkflowForEachOptions

  if (
    typeof concurrency !== "number" ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_FOR_EACH_CONCURRENCY
  ) {
    throw new WorkflowDefinitionError(
      `${subject} concurrency must be an integer from 1 to ${MAX_FOR_EACH_CONCURRENCY}.`
    )
  }

  if (typeof results !== "boolean" || typeof allowFailures !== "boolean") {
    throw new WorkflowDefinitionError(`${subject} results and allowFailures must be true or false.`)
  }

  return { concurrency, results, allowFailures }
}

/**
 * The id of a run a node starts: `<parentRunId>:workflow:<nodeIndex>` for `.then(childWorkflow)`,
 * with `:<itemIndex>` after it for one item of a `.forEach()`. Deterministic, so a node that
 * starts its children again after a crash finds the ones it already started.
 *
 * A retry of the run restarts the node on a later attempt, under the same run id: from attempt 2,
 * `:attempt:<attempt>` follows the node's index, so the node asks for its children afresh. A word
 * stands before the number, so it never reads as an item index: `…:workflow:3:attempt:2:17` is
 * item 17 of attempt 2, and `…:workflow:3:17` item 17 of attempt 1.
 */
export function workflowChildRunId(
  parentRunId: string,
  nodeIndex: number,
  itemIndex?: number,
  attempt = 1
): string {
  const base = `${parentRunId}:workflow:${nodeIndex}${attemptSegment(attempt)}`
  return itemIndex === undefined ? base : `${base}:${itemIndex}`
}

/**
 * The id of the action run an action node asks for, `<runId>:action:<nodeIndex>`, with
 * `:attempt:<attempt>` after it from attempt 2: a retry of the run asks for the action afresh,
 * instead of getting the failed run its first attempt recorded.
 */
export function workflowActionRunId(runId: string, nodeIndex: number, attempt = 1): string {
  return `${runId}:action:${nodeIndex}${attemptSegment(attempt)}`
}

/** The id of the review a review node asks for, `<runId>:intervention:<nodeIndex>`, as above. */
export function workflowInterventionRecordId(
  runId: string,
  nodeIndex: number,
  attempt = 1
): string {
  return `${runId}:intervention:${nodeIndex}${attemptSegment(attempt)}`
}

function attemptSegment(attempt: number): string {
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new RangeError(`[Sixb] A node's attempt is an integer from 1, not ${attempt}.`)
  }

  return attempt === 1 ? "" : `:attempt:${attempt}`
}

/**
 * The fields a child node's output always has: the child's declared output, or its run id; for a
 * `.forEach()`, its counts.
 */
export function childNodeOutputFields(
  node: WorkflowParentNodeDefinition
): Readonly<Record<string, unknown>> {
  if (node.type === "forEach") return { succeeded: "integer", failed: "integer" }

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
      if (node.type !== "workflow" && node.type !== "forEach") continue

      if (byId.get(node.workflow.id) === undefined) {
        throw new WorkflowDefinitionError(
          `Workflow "${workflow.id}" runs workflow "${node.workflow.id}", which is not registered. Export it from 'workflows/' or add it to 'workflows' in createSixb().`
        )
      }

      if (node.type === "forEach" && node.results && node.workflow.output === undefined) {
        throw new WorkflowDefinitionError(
          `Workflow "${workflow.id}" .forEach(${node.workflow.id}, …, { results: true }) collects outputs "${node.workflow.id}" does not declare. Add .output({...}) to it, or leave results off.`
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
      if (node.type !== "workflow" && node.type !== "forEach") continue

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
 * - the children of its node its end admitted, in the same transaction, and only those;
 * - its parent, which its end woke in that transaction when it was the last of its node's
 *   children to end;
 * - its own children, when it ended any other way than with all of them ended: its resume job
 *   ends them in batches, on a worker (see `cancelWorkflowChildren`).
 *
 * A lost ask costs a wait, never the run: the runs pass finds a parent due, a child admitted
 * without a job, and children whose parent has ended.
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

    if (run.siblingLimit !== undefined && run.finishedAt) {
      await enqueueAdmittedChildren(queue, runs, {
        projectId: run.projectId,
        parentNodeRunId,
        admittedAt: run.finishedAt,
      })
    }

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

/**
 * Asks for the jobs of the children a node admitted at `admittedAt`: in the transaction that
 * queued them, or that ended one of their siblings. Exactly those, under their own ids, with
 * `replace`, so a job a delivery settled before the child was admitted is asked for again.
 */
export async function enqueueAdmittedChildren(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  runs: Pick<WorkflowRunStorage, "children">,
  admission: {
    readonly projectId: string
    readonly parentNodeRunId: string
    readonly admittedAt: Date
  }
): Promise<void> {
  const admitted = await runs.children.admitted(admission)
  if (admitted.length === 0) return

  await queue.enqueue({
    projectId: admission.projectId,
    jobs: admitted.map((child) => ({
      id: child.id,
      type: "workflow.run.requested" as const,
      payload: { runId: child.id },
      replace: true as const,
    })),
  })
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
