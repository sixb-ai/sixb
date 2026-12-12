import type { SixbBranch } from "../branch-mode/mode"
import { createSixbError } from "../errors/internal"
import type { ActionRunSimulation, WorkflowRunSimulation } from "../storage"
import { normalizeActionRunSimulation } from "../storage/action-runs/record"
import { WorkflowValidationError } from "./errors"
import type { WorkflowDefinition } from "./types"

/**
 * What a workflow run's request decides for its steps' writebacks, checked against the workflow.
 *
 * Each key names a step: an action step with a writeback takes an action's decision, and a child
 * or `.forEach()` step a decision for its child workflow. Only a branch simulates writebacks:
 * production calls them all, so it ignores a step asked to run for real (`false`) and refuses any
 * other decision. A decision that decides nothing is no decision, so it is not stored.
 */
export function admitWorkflowSimulation(
  branch: SixbBranch | null,
  workflow: WorkflowDefinition,
  simulate: WorkflowRunSimulation | undefined
): WorkflowRunSimulation | undefined {
  if (simulate === undefined) return undefined

  const decided = normalizeWorkflowSimulation(workflow, simulate, workflow.id, !branch)
  if (decided !== undefined && !branch) {
    throw createSixbError(
      "action.simulated_in_production",
      `[Sixb] Workflow '${workflow.id}': production calls its actions' writebacks, so a request ` +
        "cannot simulate them. Simulate them on a branch."
    )
  }

  return decided
}

/** The decision a workflow run's request made for one action step, if it made one. */
export function actionStepSimulation(
  simulate: WorkflowRunSimulation | undefined,
  stepKey: string
): ActionRunSimulation | undefined {
  return decisionOf(simulate, stepKey) as ActionRunSimulation | undefined
}

/** The decision a workflow run's request made for the child runs one of its steps starts. */
export function childStepSimulation(
  simulate: WorkflowRunSimulation | undefined,
  stepKey: string
): WorkflowRunSimulation | undefined {
  return decisionOf(simulate, stepKey) as WorkflowRunSimulation | undefined
}

/** Own keys only: a step named `constructor` or `valueOf` inherits nothing it did not decide. */
function decisionOf(simulate: WorkflowRunSimulation | undefined, stepKey: string) {
  return simulate !== undefined && Object.hasOwn(simulate, stepKey) ? simulate[stepKey] : undefined
}

/** In production, a step asked to run for real is dropped: production runs every one for real. */
function normalizeWorkflowSimulation(
  workflow: WorkflowDefinition,
  simulate: WorkflowRunSimulation,
  path: string,
  production: boolean
): WorkflowRunSimulation | undefined {
  if (typeof simulate !== "object" || simulate === null || Array.isArray(simulate)) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow '${path}' simulate must map its step keys to what each one decides.`
    )
  }

  const decided: Record<string, ActionRunSimulation | WorkflowRunSimulation> = {}

  for (const [stepKey, decision] of Object.entries(simulate)) {
    const node = workflow.nodes.find((candidate) => candidate.key === stepKey)
    const stepPath = `${path}.${stepKey}`

    if (node?.type === "action" && node.action.phases.writeback) {
      const step = normalizeStepDecision(decision as ActionRunSimulation, stepPath)
      if (step !== false || !production) decided[stepKey] = step
      continue
    }

    if (node?.type === "workflow" || node?.type === "forEach") {
      const child = normalizeWorkflowSimulation(
        node.workflow,
        decision as WorkflowRunSimulation,
        stepPath,
        production
      )
      if (child !== undefined) decided[stepKey] = child
      continue
    }

    throw new WorkflowValidationError(
      `[Sixb] Workflow '${path}' has no step '${stepKey}' whose writeback a request can ` +
        "simulate: name an action step with a writeback, or a child workflow's step."
    )
  }

  return Object.keys(decided).length === 0 ? undefined : decided
}

function normalizeStepDecision(decision: ActionRunSimulation, path: string): ActionRunSimulation {
  try {
    return normalizeActionRunSimulation(decision, `[Sixb] Workflow step '${path}'`)
  } catch (error) {
    throw new WorkflowValidationError(error instanceof Error ? error.message : String(error))
  }
}
