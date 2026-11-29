import type { WorkflowStepOutputs } from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import type { WorkflowNodeExecutionContext } from "../execution/node-executor"
import { isRecord } from "../normalize"

type RuntimeWorkflowMapper = (context: {
  readonly input: Readonly<Record<string, unknown>>
  readonly steps: WorkflowStepOutputs
}) => unknown

export function callWorkflowMapper(input: {
  readonly mapper: unknown
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly workflowInput: Readonly<Record<string, unknown>>
  readonly steps: WorkflowStepOutputs
}): unknown {
  if (typeof input.mapper !== "function") {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' node '${input.nodeId}' mapper must be a function.`,
      { details: workflowNodeErrorDetails(input) }
    )
  }

  return (input.mapper as RuntimeWorkflowMapper)({
    input: input.workflowInput,
    steps: input.steps,
  })
}

/**
 * What a node is given: its mapper's result, or else the output of the node before it, cut to the
 * fields this node declares. That output may carry more fields than the node takes, which
 * typechecks, so the flow hands on only what the node asks for. A mapper's extra fields stay an
 * error: the mapper was written for this node.
 */
export function resolveNodeInput(input: {
  readonly mapper: unknown
  readonly declared: Readonly<Record<string, unknown>>
  readonly nodeId: string
  readonly context: WorkflowNodeExecutionContext
}): unknown {
  const { context } = input

  if (input.mapper !== undefined) {
    return callWorkflowMapper({
      mapper: input.mapper,
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: input.nodeId,
      workflowInput: context.state.workflowInput,
      steps: context.state.steps,
    })
  }

  const current = context.state.current
  const declared = Object.keys(input.declared).filter((field) => Object.hasOwn(current, field))

  return Object.fromEntries(declared.map((field) => [field, current[field]]))
}

export function requireRecordInput(input: {
  readonly value: unknown
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
}): Readonly<Record<string, unknown>> {
  if (!isRecord(input.value)) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' node '${input.nodeId}' input must be an object.`,
      { details: workflowNodeErrorDetails(input) }
    )
  }

  return input.value
}

function workflowNodeErrorDetails(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
}): Readonly<Record<string, string>> {
  return {
    workflowId: input.workflowId,
    workflowRunId: input.workflowRunId,
    nodeId: input.nodeId,
    ...(input.nodeRunId ? { nodeRunId: input.nodeRunId } : {}),
  }
}
