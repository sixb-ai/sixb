import { createSixbError } from "@sixb/core/internal/errors"
import type { WorkflowInterventionNodeDefinition } from "@sixb/core/internal/workflows"
import {
  snapshotWorkflowInterventionDefaultResponse,
  snapshotWorkflowInterventionInput,
  validateWorkflowInterventionInput,
  workflowInterventionRecordId,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeExecutor } from "../execution/node-executor"
import { parkWorkflowRun } from "../execution/park"
import { throwIfAborted } from "../normalize"
import { requireRecordInput, resolveNodeInput } from "./mapper"

export const interventionNodeExecutor: WorkflowNodeExecutor<WorkflowInterventionNodeDefinition> = {
  type: "intervention",

  prepare({ node, context }) {
    const rawInput = resolveNodeInput({
      mapper: node.mapper,
      declared: node.intervention.input,
      nodeId: node.id,
      context,
    })
    const nodeInput = requireRecordInput({
      value: rawInput,
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: node.id,
    })
    const interventionInput = validateWorkflowInterventionInput({
      workflowId: context.workflow.id,
      intervention: node.intervention,
      value: nodeInput,
      valueTypesById: context.valueTypesById,
    })
    const inputSnapshot = snapshotWorkflowInterventionInput({
      workflowId: context.workflow.id,
      intervention: node.intervention,
      value: interventionInput,
      valueTypesById: context.valueTypesById,
    })

    return {
      input: interventionInput,
      inputSnapshot,
    }
  },

  async execute({ node, nodeIndex, nodeRun, prepared, context }) {
    const interventionInput = requireRecordInput({
      value: prepared.input,
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: node.id,
      nodeRunId: nodeRun.id,
    })
    const defaultResponse = node.intervention.defaults
      ? await node.intervention.defaults({
          input: interventionInput,
          workflowInput: context.state.workflowInput,
          steps: context.state.steps,
        })
      : {}
    throwIfAborted(context.signal)

    const defaultResponseSnapshot = snapshotWorkflowInterventionDefaultResponse({
      workflowId: context.workflow.id,
      intervention: node.intervention,
      value: defaultResponse,
      valueTypesById: context.valueTypesById,
    })
    const requestedAt = new Date()
    const interventionRecordId = workflowInterventionRecordId(
      context.job.id,
      nodeIndex,
      nodeRun.attempt
    )
    const workflowInterventions = context.runtime.storage.workflowInterventions
    if (!workflowInterventions) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow '${context.workflow.id}' intervention node '${node.id}' requires storage.workflowInterventions.`,
        {
          details: {
            workflowId: context.workflow.id,
            workflowRunId: context.job.id,
            nodeId: node.id,
            nodeRunId: nodeRun.id,
            interventionId: node.intervention.id,
            interventionRecordId,
          },
        }
      )
    }

    context.markSideEffectBoundaryPassed()
    const park = await parkWorkflowRun({
      context,
      nodeRun,
      reason: "intervention",
      waitingAt: requestedAt,
      alongside: async (tx) => {
        if (!tx.workflowInterventions) {
          throw new Error(
            "[SixbWorkflowWorker] Workflow intervention storage is missing from the transaction."
          )
        }

        const intervention = await tx.workflowInterventions.create({
          id: interventionRecordId,
          projectId: context.runtime.projectId,
          workflowId: context.workflow.id,
          workflowRunId: context.job.id,
          nodeRunId: nodeRun.id,
          nodeIndex,
          nodeId: node.id,
          nodeKey: node.key,
          interventionId: node.intervention.id,
          input: prepared.inputSnapshot,
          defaultResponse: defaultResponseSnapshot,
          requestedAt,
        })

        return { value: intervention }
      },
    })

    return {
      status: "waiting",
      park,
      intervention: park.value,
    }
  },
}
