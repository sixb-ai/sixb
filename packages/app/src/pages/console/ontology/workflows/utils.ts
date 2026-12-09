import type {
  GetWorkflowAgentNodeExecutionResponse,
  GetWorkflowResponse,
  GetWorkflowRunResponse,
  ListWorkflowRunsResponse,
  ListWorkflowsResponse,
} from "@sixb/client"
import { formatDuration as formatSpan } from "../../../section-ui"
import { fieldRecordSchema } from "../../../values"
import type { WorkflowMessages } from "./messages"

export type WorkflowSummary = ListWorkflowsResponse[number]
export type WorkflowDetail = GetWorkflowResponse
export type WorkflowNode = WorkflowDetail["nodes"][number]
type WorkflowRunSummary = ListWorkflowRunsResponse["runs"][number]
export type WorkflowRunDetail = GetWorkflowRunResponse["run"]
export type WorkflowRunNode = GetWorkflowRunResponse["nodes"][number]
export type WorkflowAgentNodeExecution = GetWorkflowAgentNodeExecutionResponse
export type WorkflowRunStatus = WorkflowRunSummary["status"]
export type WorkflowNodeStatus = WorkflowRunNode["status"]
export function isActiveRunStatus(status: WorkflowRunStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting"
}

export function formatDate(value?: string): string {
  if (!value) return "Not recorded"

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date)
}

export function formatRunDuration(run: WorkflowRunSummary | WorkflowRunDetail): string {
  return formatDuration(
    run.queuedAt ?? run.startedAt,
    run.finishedAt,
    isActiveRunStatus(run.status)
  )
}

export function formatNodeDuration(node: WorkflowRunNode): string {
  return formatDuration(
    node.startedAt,
    node.finishedAt,
    node.status === "running" || node.status === "waiting"
  )
}

/**
 * The declared schemas of what a node's runs record, as `object` schemas.
 * `output` is null where nothing declares it: an action node records only the
 * id of the action run it requested.
 */
export function workflowNodeIoSchemas(node: WorkflowNode): {
  readonly input: unknown
  readonly output: unknown | null
} {
  switch (node.type) {
    case "step":
    case "agent":
      return { input: fieldRecordSchema(node.input), output: fieldRecordSchema(node.output) }
    case "action":
      // Recorded as `{ params, subject? }`. The subject is the run's own
      // `{ kind, objectTypeId, primaryId }` record, not a declared value.
      return {
        input: {
          type: "object",
          properties: { params: { schema: fieldRecordSchema(node.params) } },
        },
        output: null,
      }
    case "sleep":
      // Records its wake time as `{ until }`, and passes the output before it on.
      return { input: fieldRecordSchema({ until: "string" }), output: null }
    case "end":
      // Records what the run ended with: the workflow's declared output, if any.
      return { input: fieldRecordSchema({}), output: null }
    case "workflow":
    case "forEach":
      // The child's input, or `{ items }`, and what it gave back: the child workflow declares them.
      return { input: null, output: null }
  }
}

type WorkflowCondition = NonNullable<WorkflowNode["condition"]>
type ConditionMessages = WorkflowMessages["condition"]

const CONDITION_OPERATORS: Record<string, string> = {
  eq: "=",
  notEq: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
}

/**
 * A node's condition in a line, as its edge on the canvas shows it: "kind = invoice". A field is
 * named without the step it comes from; the node's panel says more.
 */
export function conditionLabel(condition: WorkflowCondition, messages: ConditionMessages): string {
  switch (condition.kind) {
    case "all":
    case "any":
      return condition.predicates
        .map((child) => {
          const label = conditionLabel(child as WorkflowCondition, messages)
          return isCombined(child) ? `(${label})` : label
        })
        .join(` ${condition.kind === "all" ? messages.and : messages.or} `)
    case "not":
      return messages.not(conditionLabel(condition.predicate as WorkflowCondition, messages))
    case "property": {
      const field = condition.propertyId.split(".").at(-1) ?? condition.propertyId
      if (condition.op === "isPresent") return messages.isSet(field)
      if (condition.op === "isMissing") return messages.isMissing(field)
      return `${field} ${CONDITION_OPERATORS[condition.op] ?? condition.op} ${String(condition.value)}`
    }
    default:
      return messages.unknown
  }
}

function isCombined(condition: unknown): boolean {
  const kind = (condition as { kind?: unknown }).kind
  return kind === "all" || kind === "any"
}

/** Every schema a workflow declares, as sources of value types. */
export function workflowSchemas(workflow: WorkflowDetail): unknown[] {
  return [
    fieldRecordSchema(workflow.input),
    ...workflow.nodes.flatMap((node) => {
      const io = workflowNodeIoSchemas(node)
      return io.output === null ? [io.input] : [io.input, io.output]
    }),
  ]
}

// A run still going is measured up to now.
function formatDuration(start: string | undefined, end: string | undefined, active: boolean) {
  return formatSpan(start, end ?? (active ? new Date().toISOString() : undefined))
}
