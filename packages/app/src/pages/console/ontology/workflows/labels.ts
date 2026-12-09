import type { GetWorkflowRunResponse } from "@sixb/client"
import { humanize } from "../../../section-ui"
import type { WorkflowMessages } from "./messages"
import type { WorkflowNodeKind } from "./node-kinds"
import { conditionLabel, type WorkflowNode } from "./utils"

type Failure = NonNullable<GetWorkflowRunResponse["run"]["error"]>
type Condition = NonNullable<WorkflowNode["condition"]>

const KINDS: ReadonlySet<string> = new Set([
  "step",
  "action",
  "agent",
  "sleep",
  "end",
  "workflow",
  "forEach",
])

/** A node's kind, or a step's for a kind a newer release recorded. */
export function nodeKind(type: string): Exclude<WorkflowNodeKind, "start"> {
  return KINDS.has(type) ? (type as Exclude<WorkflowNodeKind, "start">) : "step"
}

/** A step's key as people read it, in sentence case: `classifyTicket` → "Classify ticket". */
export function stepLabel(key: string): string {
  const words = humanize(key).split(" ")
  return words
    .map((word, index) => (index === 0 || /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase()))
    .join(" ")
}

/** A workflow's id as people read it, as a step's: "Triage ticket". */
export const workflowLabel = stepLabel

/** What the project's code said when a step failed, recorded beside the public message. */
export function failureReason(failure: Failure | undefined): string | undefined {
  const details = failure?.details
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined

  const reason = (details as Record<string, unknown>).reason
  return typeof reason === "string" && reason.trim() ? reason : undefined
}

/** Whether a failure is a model's, which the page says in plain words. */
export function isModelFailure(failure: Failure | undefined): boolean {
  const details = failure?.details
  return Boolean(
    details &&
      typeof details === "object" &&
      !Array.isArray(details) &&
      "modelFailure" in (details as Record<string, unknown>)
  )
}

const NEGATED: Readonly<Record<string, string>> = {
  eq: "≠",
  notEq: "=",
  gt: "≤",
  gte: "<",
  lt: "≥",
  lte: ">",
}

/** Why a node was skipped, as the opposite of its condition: "kind ≠ refund". */
export function skippedBecause(
  condition: Condition,
  messages: WorkflowMessages["condition"]
): string {
  if (condition.kind === "property") {
    const field = condition.propertyId.split(".").at(-1) ?? condition.propertyId
    if (condition.op === "isPresent") return messages.isMissing(field)
    if (condition.op === "isMissing") return messages.isSet(field)

    const negated = NEGATED[condition.op]
    if (negated) return `${field} ${negated} ${String(condition.value)}`
  }

  return messages.not(conditionLabel(condition, messages))
}

/** A run named for people: its workflow, and the object it is about. */
export function runTitle(
  run: Pick<GetWorkflowRunResponse["run"], "workflowId" | "subject">
): string {
  const workflow = workflowLabel(run.workflowId)
  return run.subject ? `${workflow} · ${run.subject.primaryId}` : workflow
}
