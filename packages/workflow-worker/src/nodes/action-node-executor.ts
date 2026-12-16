import type { ActionSubject } from "@sixb/core"
import { ActionRunFailedError, isObjectActionDefinition } from "@sixb/core"
import { isRequestedFailure } from "@sixb/core/internal/actions"
import { createSixbError } from "@sixb/core/internal/errors"
import type { WorkflowActionNodeDefinition } from "@sixb/core/internal/workflows"
import {
  actionStepSimulation,
  snapshotWorkflowActionInput,
  workflowActionRunId,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeExecutor } from "../execution/node-executor"
import { markRequestedFailure } from "../execution/requested-failure"
import { isRecord } from "../normalize"
import { callWorkflowMapper } from "./mapper"

interface ActionMapperResult {
  readonly subject?: ActionSubject
  readonly params: Readonly<Record<string, unknown>>
}

export const actionNodeExecutor: WorkflowNodeExecutor<WorkflowActionNodeDefinition> = {
  type: "action",

  prepare({ node, context }) {
    const rawMapperResult =
      node.mapper === undefined
        ? context.state.current
        : callWorkflowMapper({
            mapper: node.mapper,
            workflowId: context.workflow.id,
            workflowRunId: context.job.id,
            nodeId: node.id,
            workflowInput: context.state.workflowInput,
            steps: context.state.steps,
          })
    const mapperResult = normalizeActionMapperResult({
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: node.id,
      action: node.action,
      value: rawMapperResult,
      mode: node.mapper === undefined ? "direct" : "mapped",
    })
    const inputSnapshot = snapshotWorkflowActionInput({
      subject: mapperResult.subject,
      params: mapperResult.params,
    })

    return {
      input: mapperResult,
      inputSnapshot,
    }
  },

  async execute({ node, nodeIndex, nodeRun, prepared, context }) {
    const mapperResult = normalizeActionMapperResult({
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: node.id,
      nodeRunId: nodeRun.id,
      action: node.action,
      value: prepared.input,
      mode: "mapped",
    })
    // A retry of the run restarts the node on a later attempt, which asks for the action afresh.
    const actionRunId = workflowActionRunId(context.job.id, nodeIndex, nodeRun.attempt)

    // No `signal`: the run is bounded by its own deadline, and cancelling it would record a run
    // that failed with `runtime.cancelled`, which a redelivery of this node, under the same run
    // id, could only report as a failure.
    const run = await context.runtime.sixb.actions.request({
      actionId: node.action.id,
      subject: mapperResult.subject,
      params: { ...mapperResult.params },
      runId: actionRunId,
      simulate: actionStepSimulation(context.job.simulate, node.key),
      onRequested: () => context.markSideEffectBoundaryPassed(),
    })
    if (run.status === "failed") {
      const error = new ActionRunFailedError({
        runId: run.id,
        actionId: run.actionId,
        subject: run.subject,
        error: run.error,
        finishedAt: run.finishedAt.toISOString(),
      })
      throw isRequestedFailure(run) ? markRequestedFailure(error) : error
    }

    return {
      outputSnapshot: { actionRunId },
    }
  },
}

function normalizeActionMapperResult(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
  readonly action: WorkflowActionNodeDefinition["action"]
  readonly value: unknown
  readonly mode: "direct" | "mapped"
}): ActionMapperResult {
  if (!isRecord(input.value)) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' input must be an object.`,
      { details: actionNodeErrorDetails(input) }
    )
  }

  const value = input.value

  if (input.mode === "direct") {
    return normalizeDirectActionInput({ ...input, value })
  }

  return normalizeMappedActionInput({ ...input, value })
}

function normalizeMappedActionInput(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
  readonly action: WorkflowActionNodeDefinition["action"]
  readonly value: Readonly<Record<string, unknown>>
}): ActionMapperResult {
  const { subject, params } = input.value

  if (!isRecord(params)) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' mapper must return params as an object.`,
      { details: actionNodeErrorDetails(input) }
    )
  }

  if (isObjectActionDefinition(input.action)) {
    return {
      subject: normalizeObjectActionSubject({
        workflowId: input.workflowId,
        workflowRunId: input.workflowRunId,
        nodeId: input.nodeId,
        nodeRunId: input.nodeRunId,
        action: input.action,
        value: subject,
      }),
      params,
    }
  }

  if (Object.hasOwn(input.value, "subject")) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' mapper must not return subject for a global action.`,
      { details: actionNodeErrorDetails(input) }
    )
  }

  return {
    params,
  }
}

function normalizeDirectActionInput(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
  readonly action: WorkflowActionNodeDefinition["action"]
  readonly value: Readonly<Record<string, unknown>>
}): ActionMapperResult {
  if (isObjectActionDefinition(input.action)) {
    if (!Object.hasOwn(input.value, "subject")) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' direct input must include subject for an object action.`,
        { details: actionNodeErrorDetails(input) }
      )
    }

    return {
      subject: normalizeObjectActionSubject({
        workflowId: input.workflowId,
        workflowRunId: input.workflowRunId,
        nodeId: input.nodeId,
        nodeRunId: input.nodeRunId,
        action: input.action,
        value: input.value.subject,
      }),
      params: pickActionParams(input.action, input.value),
    }
  }

  if (Object.hasOwn(input.value, "subject")) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' direct input must not include subject for a global action.`,
      { details: actionNodeErrorDetails(input) }
    )
  }

  return {
    params: pickActionParams(input.action, input.value),
  }
}

function pickActionParams(
  action: WorkflowActionNodeDefinition["action"],
  value: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const paramId of Object.keys(action.params)) {
    if (Object.hasOwn(value, paramId)) {
      params[paramId] = value[paramId]
    }
  }
  return params
}

function normalizeObjectActionSubject(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
  readonly action: WorkflowActionNodeDefinition["action"]
  readonly value: unknown
}): ActionSubject {
  if (isActionObjectSubject(input.value)) {
    return input.value
  }

  if (!isObjectRef(input.value)) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${input.workflowId}' action node '${input.nodeId}' mapper must return a valid subject object ref.`,
      { details: actionNodeErrorDetails(input) }
    )
  }

  return {
    kind: "object",
    objectTypeId: input.value.objectTypeId,
    primaryId: input.value.primaryId,
  }
}

function isActionObjectSubject(
  value: unknown
): value is Extract<ActionSubject, { kind: "object" }> {
  return isRecord(value) && value.kind === "object" && isObjectRef(value)
}

function isObjectRef(value: unknown): value is { objectTypeId: string; primaryId: string } {
  return (
    isRecord(value) &&
    typeof value.objectTypeId === "string" &&
    value.objectTypeId.trim().length > 0 &&
    typeof value.primaryId === "string" &&
    value.primaryId.trim().length > 0
  )
}

function actionNodeErrorDetails(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId?: string
  readonly action: WorkflowActionNodeDefinition["action"]
}): Readonly<Record<string, string>> {
  return {
    actionId: input.action.id,
    workflowId: input.workflowId,
    workflowRunId: input.workflowRunId,
    nodeId: input.nodeId,
    ...(input.nodeRunId ? { nodeRunId: input.nodeRunId } : {}),
  }
}
