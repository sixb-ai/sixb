import type { JsonValue } from "@sixb/core"
import { createSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import {
  hashForEachItems,
  MAX_FOR_EACH_ITEMS,
  type WorkflowForEachNodeDefinition,
  type WorkflowIOSnapshot,
  workflowChildRunId,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { childFailed, runChildren } from "../execution/children"
import type {
  PreparedWorkflowNode,
  WorkflowNodeExecutionContext,
  WorkflowNodeExecutor,
} from "../execution/node-executor"
import { childInput, succeeded } from "./child-node-executors"
import { callWorkflowMapper } from "./mapper"

/** Outputs one read collects, for `results`. */
const RESULTS_PAGE = 500

/**
 * `.forEach(childWorkflow, items, options)`: starts one child per item, at most `concurrency` in
 * progress at once, and waits for all of them. The items are computed once, when the node starts:
 * the node records how many, and each item is stored in its child. Its output is `{ succeeded,
 * failed }`, and `results` when asked for.
 */
export const forEachNodeExecutor: WorkflowNodeExecutor<WorkflowForEachNodeDefinition> = {
  type: "forEach",

  prepare({ node, context }) {
    const items = forEachItems(node, context)
    return {
      input: items,
      inputSnapshot: { items: items.length, itemsHash: hashForEachItems(items) },
    }
  },

  // A resume reads the count only: the items are in the children.
  restore({ nodeRun }) {
    return { input: undefined, inputSnapshot: nodeRun.input }
  },

  execute({ node, nodeIndex, nodeRun, prepared, context }) {
    const expected = Number(nodeRun.input.items)
    const childId = (itemIndex: number) =>
      workflowChildRunId(context.job.id, nodeIndex, itemIndex, nodeRun.attempt)

    return runChildren({
      node,
      nodeRun,
      context,
      expected,
      siblingLimit: node.concurrency,
      children: (from) =>
        remainingItems(node, context, prepared, nodeRun)
          .slice(from)
          .map((input, offset) => ({
            id: childId(from + offset),
            workflow: node.workflow,
            input,
            itemIndex: from + offset,
          })),
      // Restarted by a retry, it keeps the children that succeeded and starts the items of the
      // others again, from the input each stored: the items are those it started from.
      replacements: {
        among: ["failed", "cancelled"],
        replace: (earlier) => {
          const itemIndex = earlier.itemIndex ?? 0
          const id = childId(itemIndex)
          if (earlier.id === id) return null

          return {
            id,
            workflow: node.workflow,
            input: earlier.input,
            itemIndex,
            replaces: earlier.id,
          }
        },
      },
      finish: async (counts) => {
        const failed = counts.failed + counts.cancelled

        if (failed > 0 && !node.allowFailures) {
          const child = await firstFailedChild(context, nodeRun.id)
          throw await childFailed({
            context,
            node,
            nodeRun,
            child,
            failed: { count: failed, total: counts.total },
          })
        }

        const results = node.results ? await collectResults(context, nodeRun.id) : undefined
        return succeeded(node.key, {
          succeeded: counts.succeeded,
          failed,
          ...(results === undefined ? {} : { results }),
        })
      },
    })
  },
}

function forEachItems(
  node: WorkflowForEachNodeDefinition,
  context: WorkflowNodeExecutionContext
): readonly WorkflowIOSnapshot[] {
  const items = callWorkflowMapper({
    mapper: node.items,
    workflowId: context.workflow.id,
    workflowRunId: context.job.id,
    nodeId: node.id,
    workflowInput: context.state.workflowInput,
    steps: context.state.steps,
  })

  if (!Array.isArray(items)) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${context.workflow.id}' .forEach(${node.id}) items must return an array of inputs for '${node.workflow.id}'.`,
      { details: { workflowId: context.workflow.id, workflowRunId: context.job.id } }
    )
  }

  if (items.length > MAX_FOR_EACH_ITEMS) {
    const message = `.forEach(${node.id}) returned ${items.length.toLocaleString("en-US")} items; a node takes at most ${MAX_FOR_EACH_ITEMS.toLocaleString("en-US")}. Split them across runs, for example one run per page of items.`
    const error = createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${context.workflow.id}' ${message}`,
      { details: { workflowId: context.workflow.id, workflowRunId: context.job.id } }
    )
    throw withFailureMessage(error, message)
  }

  return items.map((item) => childInput(node, context, item))
}

/**
 * The items still to start. A node that starts again after its worker stopped mid-way computes
 * them again from the steps it recorded, and goes on only with the items it started from: a deploy
 * that changed what `items` returns would mix the old items and the new ones.
 */
function remainingItems(
  node: WorkflowForEachNodeDefinition,
  context: WorkflowNodeExecutionContext,
  prepared: PreparedWorkflowNode,
  nodeRun: WorkflowNodeRunRecord
): readonly WorkflowIOSnapshot[] {
  if (prepared.input !== undefined) return prepared.input as readonly WorkflowIOSnapshot[]

  const items = forEachItems(node, context)
  const { items: count, itemsHash } = nodeRun.input
  if (items.length === count && hashForEachItems(items) === itemsHash) return items

  const reason = `.forEach(${node.id}) items changed since the node started: it started from ${String(count)} items, and would go on with ${items.length} others.`
  throw withFailureMessage(
    createSixbError(
      "workflow.definition_changed",
      `[SixbWorkflowWorker] Workflow run '${context.job.id}' can't resume on workflow '${context.workflow.id}' as it is now: ${reason}`,
      {
        details: {
          workflowId: context.workflow.id,
          workflowRunId: context.job.id,
          nodeRunId: nodeRun.id,
          nodeId: node.id,
        },
      }
    ),
    reason
  )
}

async function firstFailedChild(
  context: WorkflowNodeExecutionContext,
  parentNodeRunId: string
): Promise<WorkflowRunRecord> {
  const { runs } = await context.runtime.workflowRuns.list({
    projectId: context.runtime.projectId,
    parentNodeRunId,
    statuses: ["failed", "cancelled"],
    order: "asc",
    limit: 1,
  })

  const [child] = runs
  if (!child) throw new Error(`[SixbWorkflowWorker] Node run '${parentNodeRunId}' lost a child.`)
  return child
}

/** The children's outputs in item order, `null` for one that did not succeed. */
async function collectResults(
  context: WorkflowNodeExecutionContext,
  parentNodeRunId: string
): Promise<JsonValue[]> {
  const children: WorkflowRunRecord[] = []

  for (let offset = 0; ; offset += RESULTS_PAGE) {
    const page = await context.runtime.workflowRuns.list({
      projectId: context.runtime.projectId,
      parentNodeRunId,
      order: "asc",
      limit: RESULTS_PAGE,
      offset,
    })
    children.push(...page.runs)
    if (!page.hasMore) break
  }

  return children
    .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
    .map((child) => (child.status === "succeeded" ? (child.output ?? {}) : null))
}
