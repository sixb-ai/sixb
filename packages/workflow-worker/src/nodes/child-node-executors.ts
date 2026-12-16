import { createSixbError } from "@sixb/core/internal/errors"
import {
  snapshotWorkflowInput,
  validateWorkflowInput,
  validateWorkflowOutput,
  type WorkflowChildNodeDefinition,
  type WorkflowForEachNodeDefinition,
  type WorkflowIOSnapshot,
  workflowChildRunId,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { childFailed, runChildren } from "../execution/children"
import type {
  WorkflowNodeExecutionContext,
  WorkflowNodeExecutor,
  WorkflowNodeOutcome,
} from "../execution/node-executor"
import { requireRecordInput, resolveNodeInput } from "./mapper"

/**
 * `.then(childWorkflow)`: starts one run of the child, with the node's input as its input, and
 * waits for it. Its output is the child's declared output, or `{ runId }`.
 */
export const workflowNodeExecutor: WorkflowNodeExecutor<WorkflowChildNodeDefinition> = {
  type: "workflow",

  prepare({ node, context }) {
    const value = resolveNodeInput({
      mapper: node.mapper,
      declared: node.workflow.input,
      nodeId: node.id,
      context,
    })
    const input = childInput(node, context, value)
    return { input, inputSnapshot: input }
  },

  // The child has the input already: a run resumed or recovered reads it, never maps it again.
  restore({ nodeRun }) {
    return { input: nodeRun.input, inputSnapshot: nodeRun.input }
  },

  execute({ node, nodeIndex, nodeRun, prepared, context }) {
    const id = workflowChildRunId(context.job.id, nodeIndex, undefined, nodeRun.attempt)
    const child = { id, workflow: node.workflow, input: prepared.inputSnapshot }

    return runChildren({
      node,
      nodeRun,
      context,
      expected: 1,
      children: () => [child],
      // Restarted by a retry, it asks for its child afresh, however the last one ended.
      replacements: {
        among: ["succeeded", "failed", "cancelled"],
        replace: (earlier) => (earlier.id === id ? null : { ...child, replaces: earlier.id }),
      },
      finish: async () => {
        const child = await requireChild(context, nodeRun)
        if (child.status !== "succeeded") throw await childFailed({ context, node, nodeRun, child })

        return succeeded(node.key, childOutput(node, context, child))
      },
    })
  },
}

export function succeeded(key: string, output: WorkflowIOSnapshot): WorkflowNodeOutcome {
  return { outputSnapshot: output, statePatch: { current: output, steps: { [key]: output } } }
}

/** A child's input, checked against the child workflow's and recorded as its run will store it. */
export function childInput(
  node: WorkflowChildNodeDefinition | WorkflowForEachNodeDefinition,
  context: WorkflowNodeExecutionContext,
  value: unknown
): WorkflowIOSnapshot {
  const record = requireRecordInput({
    value,
    workflowId: context.workflow.id,
    workflowRunId: context.job.id,
    nodeId: node.id,
  })
  const input = validateWorkflowInput({
    workflow: node.workflow,
    value: record,
    valueTypesById: context.valueTypesById,
  })

  return snapshotWorkflowInput({
    workflow: node.workflow,
    value: input,
    valueTypesById: context.valueTypesById,
  })
}

/** What the next node gets from a child that succeeded: its declared output, or its run id. */
function childOutput(
  node: WorkflowChildNodeDefinition,
  context: WorkflowNodeExecutionContext,
  child: WorkflowRunRecord
): WorkflowIOSnapshot {
  if (node.workflow.output === undefined) return { runId: child.id }

  const output = child.output ?? {}
  validateWorkflowOutput({
    workflowId: node.workflow.id,
    output: node.workflow.output,
    value: output,
    valueTypesById: context.valueTypesById,
  })

  return output
}

/**
 * The node's one child: the run it started, or, for a node a retry restarted, the run of an
 * earlier attempt that a retry of its own kept in its place.
 */
async function requireChild(
  context: WorkflowNodeExecutionContext,
  nodeRun: WorkflowNodeRunRecord
): Promise<WorkflowRunRecord> {
  const { runs } = await context.runtime.workflowRuns.list({
    projectId: context.runtime.projectId,
    parentNodeRunId: nodeRun.id,
    limit: 1,
  })
  const child = runs[0]
  if (!child) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow run '${context.job.id}' lost the child run of node run '${nodeRun.id}'.`,
      { details: { workflowId: context.workflow.id, workflowRunId: context.job.id } }
    )
  }

  return child
}
