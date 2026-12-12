import type { WorkflowDefinition } from "@sixb/core"
import {
  hashWorkflowShape,
  workflowConcurrencyLimits,
  workflowShape,
} from "@sixb/core/internal/workflows"
import type {
  ClaimNextWorkflowRunInput,
  RegisterWorkflowDefinitionsInput,
} from "@sixb/core/storage"

/**
 * What a workflow worker claims for, from the workflows it defines: their shapes, which a run it
 * starts records, and their concurrency limits. The worker's claims and the orchestrator's count
 * of its work read the same, so the orchestrator starts a worker only for runs it would take.
 */
export interface WorkflowClaimScope
  extends Required<Pick<ClaimNextWorkflowRunInput, "definitionHashes" | "concurrencyLimits">> {
  readonly definitions: RegisterWorkflowDefinitionsInput["definitions"]
}

export function workflowClaimScope(workflows: readonly WorkflowDefinition[]): WorkflowClaimScope {
  const definitions = workflows.map((workflow) => {
    const shape = workflowShape(workflow)
    return { workflowId: workflow.id, hash: hashWorkflowShape(shape), shape }
  })

  return {
    definitions,
    definitionHashes: new Map(definitions.map((shape) => [shape.workflowId, shape.hash])),
    concurrencyLimits: workflowConcurrencyLimits(workflows),
  }
}
