import {
  type SchemaOrRef,
  type ValueType,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "@sixb/core"
import { withFailureMessage } from "@sixb/core/internal/errors"
import {
  snapshotWorkflowOutput,
  type WorkflowEndNodeDefinition,
  type WorkflowIOSnapshot,
} from "@sixb/core/internal/workflows"
import type { WorkflowExecutionState, WorkflowNodeExecutor } from "../execution/node-executor"
import { callWorkflowMapper, requireRecordInput } from "./mapper"

/**
 * `.endIf()`, once its condition held (the runner skips it otherwise): the run ends here. Its
 * output is the mapper's, or the current one, recorded on the node and then on the run, so a run
 * recovered after this node ends with what it recorded.
 */
export const endNodeExecutor: WorkflowNodeExecutor<WorkflowEndNodeDefinition> = {
  type: "end",

  prepare() {
    return { input: {}, inputSnapshot: {} }
  },

  execute({ node, context }) {
    const { workflow, state, valueTypesById } = context

    // A mapper is only taken with a declared output: the workflow's validation sees to that.
    const output =
      node.mapper === undefined || workflow.output === undefined
        ? currentRunOutput({ workflow, state, valueTypesById })
        : declaredRunOutput(
            workflow.id,
            workflow.output,
            requireRecordInput({
              value: callWorkflowMapper({
                mapper: node.mapper,
                workflowId: workflow.id,
                workflowRunId: context.job.id,
                nodeId: node.id,
                workflowInput: state.workflowInput,
                steps: state.steps,
              }),
              workflowId: workflow.id,
              workflowRunId: context.job.id,
              nodeId: node.id,
            }),
            valueTypesById
          )

    return {
      outputSnapshot: output.snapshot,
      statePatch: { current: output.value },
      endsRun: true,
    }
  },
}

/**
 * What a run returns when it ends with the output of the last node that ran: the fields a
 * declared `.output()` names, checked, or that output as it was recorded. Like the flow from node
 * to node, the declared fields alone are kept.
 */
export function currentRunOutput(input: {
  readonly workflow: WorkflowDefinition
  readonly state: WorkflowExecutionState
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): { readonly value: Readonly<Record<string, unknown>>; readonly snapshot: WorkflowIOSnapshot } {
  const { workflow, state } = input
  if (workflow.output === undefined)
    return { value: state.current, snapshot: state.currentSnapshot }

  const declared = Object.keys(workflow.output).filter((field) =>
    Object.hasOwn(state.current, field)
  )
  const value = Object.fromEntries(declared.map((field) => [field, state.current[field]]))

  return declaredRunOutput(workflow.id, workflow.output, value, input.valueTypesById)
}

function declaredRunOutput(
  workflowId: string,
  output: Readonly<Record<string, SchemaOrRef>>,
  value: Readonly<Record<string, unknown>>,
  valueTypesById: ReadonlyMap<string, ValueType>
): { readonly value: Readonly<Record<string, unknown>>; readonly snapshot: WorkflowIOSnapshot } {
  try {
    return {
      value,
      snapshot: snapshotWorkflowOutput({ workflowId, output, value, valueTypesById }),
    }
  } catch (error) {
    if (!(error instanceof WorkflowValidationError)) throw error
    throw withFailureMessage(error, outputMismatch(workflowId, output, value, valueTypesById))
  }
}

/**
 * Why an output does not fit `.output()`, in the run's durable record: field names from the
 * declaration and the output's keys, never a value.
 */
function outputMismatch(
  workflowId: string,
  output: Readonly<Record<string, SchemaOrRef>>,
  value: Readonly<Record<string, unknown>>,
  valueTypesById: ReadonlyMap<string, ValueType>
): string {
  const declared = Object.keys(output)
  const missing = declared.filter((field) => value[field] === undefined)
  const extra = Object.keys(value).filter((field) => !Object.hasOwn(output, field))
  const invalid = declared.filter((field) => {
    if (value[field] === undefined) return false
    try {
      snapshotWorkflowOutput({
        workflowId,
        output: { [field]: output[field] as SchemaOrRef },
        value: { [field]: value[field] },
        valueTypesById,
      })
      return false
    } catch {
      return true
    }
  })

  const issues = [
    ...missing.map((field) => `"${field}" is missing`),
    ...invalid.map((field) => `"${field}" does not match its schema`),
    ...extra.map((field) => `"${field}" is not declared`),
  ]
  return `The run's output does not fit the workflow's .output(): ${issues.join(", ")}.`
}
