import { createHash } from "node:crypto"
import { stableJsonStringify } from "../json"
import { WorkflowDefinitionError } from "./errors"
import type {
  WorkflowDefinition,
  WorkflowForEachNodeDefinition,
  WorkflowForEachOptions,
  WorkflowIOSnapshot,
  WorkflowNodeDefinition,
} from "./types"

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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
