import { createSixbError } from "@sixb/core/internal/errors"
import type { WorkflowSleepNodeDefinition } from "@sixb/core/internal/workflows"
import type { WorkflowNodeExecutionContext, WorkflowNodeExecutor } from "../execution/node-executor"
import { parkWorkflowRun } from "../execution/park"
import { isRecord } from "../normalize"
import { callWorkflowMapper } from "./mapper"

/**
 * Parks the run until a time, then lets the next node have the output of the one before. The wake
 * time is computed once, when the run reaches the sleep, and recorded as the node's input: a run
 * recovered or resumed reads it back, never computes it again.
 */
export const sleepNodeExecutor: WorkflowNodeExecutor<WorkflowSleepNodeDefinition> = {
  type: "sleep",

  prepare({ node, context }) {
    const until = wakeTime(node, context)
    return { input: until, inputSnapshot: { until: until.toISOString() } }
  },

  restore({ node, nodeRun, context }) {
    const until = recordedWakeTime(nodeRun.input.until, node, context)
    return { input: until, inputSnapshot: nodeRun.input }
  },

  async execute({ nodeRun, prepared, context }) {
    const wakeAt = prepared.input as Date
    const waitingAt = new Date()

    // Already due: the sleep is over before it parks.
    if (wakeAt.getTime() <= waitingAt.getTime()) return {}

    const park = await parkWorkflowRun({ context, nodeRun, reason: "sleep", waitingAt, wakeAt })
    return { status: "waiting", park }
  },
}

function wakeTime(node: WorkflowSleepNodeDefinition, context: WorkflowNodeExecutionContext): Date {
  if (node.durationMs !== undefined) return new Date(Date.now() + node.durationMs)

  const returned = callWorkflowMapper({
    mapper: node.until,
    workflowId: context.workflow.id,
    workflowRunId: context.job.id,
    nodeId: node.id,
    workflowInput: context.state.workflowInput,
    steps: context.state.steps,
  })

  return recordedWakeTime(isRecord(returned) ? returned.until : undefined, node, context)
}

/**
 * An ISO 8601 time with its offset, `Z` or `+01:00`: one without would be read in the worker's own
 * timezone, which differs between machines.
 */
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i

/** A valid Date, or an ISO 8601 time with its offset: anything else is the workflow's bug. */
function recordedWakeTime(
  value: unknown,
  node: WorkflowSleepNodeDefinition,
  context: WorkflowNodeExecutionContext
): Date {
  const until =
    value instanceof Date
      ? value
      : typeof value === "string" && ZONED_TIME.test(value)
        ? new Date(value)
        : undefined
  if (until && !Number.isNaN(until.getTime())) return until

  throw createSixbError(
    "internal.unexpected",
    `[SixbWorkflowWorker] Workflow '${context.workflow.id}' sleep '${node.id}' must return { until } as a valid Date or an ISO 8601 time with its offset, such as "2026-11-30T14:00:00Z". It returned ${describe(value)}.`,
    { details: { workflowId: context.workflow.id, workflowRunId: context.job.id, nodeId: node.id } }
  )
}

function describe(value: unknown): string {
  if (value instanceof Date) return "an invalid Date"
  return typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : typeof value
}
