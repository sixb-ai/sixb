import { createSixbError } from "@sixb/core/internal/errors"
import {
  evaluateWorkflowCondition,
  type WorkflowIOSnapshot,
  type WorkflowNodeDefinition,
} from "@sixb/core/internal/workflows"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { isAbortError, throwIfAborted } from "../normalize"
import type { WorkflowRunRecorder } from "../recorder"
import type {
  PreparedWorkflowNode,
  WorkflowNodeExecutionContext,
  WorkflowNodeExecutor,
  WorkflowNodeExecutorRegistry,
  WorkflowNodeOutcome,
  WorkflowNodeStatePatch,
} from "./node-executor"
import { workflowNodeFailure } from "./node-failure"

export class WorkflowNodeRunner {
  constructor(
    private readonly dependencies: {
      readonly recorder: WorkflowRunRecorder
      readonly executors: WorkflowNodeExecutorRegistry
    }
  ) {}

  async runNode(input: {
    readonly node: WorkflowNodeDefinition
    readonly nodeIndex: number
    readonly context: WorkflowNodeExecutionContext
  }): Promise<WorkflowNodeRunResult> {
    const executor = this.executorFor(input.node)
    const recorded = this.dependencies.recorder.recoveredNodeAt(input.nodeIndex)

    // A node recorded running already passed its condition: recovery never evaluates it again.
    if (!recorded && !conditionHolds(input.node, input.context)) {
      await this.dependencies.recorder.skipNode({
        nodeIndex: input.nodeIndex,
        nodeType: input.node.type,
        nodeId: input.node.id,
        nodeKey: input.node.key,
      })
      return { status: "skipped" }
    }

    let prepared: PreparedWorkflowNode
    try {
      prepared =
        recorded && executor.restore
          ? executor.restore({ node: input.node, nodeRun: recorded, context: input.context })
          : await executor.prepare({ node: input.node, context: input.context })
    } catch (error) {
      throwNodeExecutionError(error, input)
    }
    const nodeRun = await this.dependencies.recorder.startNode({
      nodeIndex: input.nodeIndex,
      nodeType: input.node.type,
      nodeId: input.node.id,
      nodeKey: input.node.key,
      input: prepared.inputSnapshot,
    })

    throwIfAborted(input.context.signal)

    let outcome: WorkflowNodeOutcome
    try {
      outcome = await executor.execute({
        node: input.node,
        nodeIndex: input.nodeIndex,
        nodeRun,
        prepared,
        context: input.context,
      })
    } catch (error) {
      throwNodeExecutionError(error, input, nodeRun.id)
    }

    if (outcome.status === "waiting") {
      const { park, intervention } = outcome
      if (park.node.id !== nodeRun.id || (intervention && intervention.nodeRunId !== nodeRun.id)) {
        throw createSixbError(
          "internal.unexpected",
          `[SixbWorkflowWorker] Workflow '${input.context.workflow.id}' node '${input.node.id}' parked a different node run.`,
          {
            details: {
              workflowId: input.context.workflow.id,
              workflowRunId: input.context.job.id,
              nodeId: input.node.id,
              nodeRunId: nodeRun.id,
            },
          }
        )
      }

      if (intervention) await this.dependencies.recorder.recordInterventionRequested(intervention)
      await this.dependencies.recorder.recordParkedNode(park)

      return { status: "waiting", run: park.run }
    }

    const details = {
      workflowId: input.context.workflow.id,
      workflowRunId: input.context.job.id,
      nodeId: input.node.id,
      nodeRunId: nodeRun.id,
    }
    assertStatePatchIsPersistable(outcome.statePatch, outcome.outputSnapshot, details)

    try {
      await this.dependencies.recorder.finishNodeSucceeded({
        nodeRunId: nodeRun.id,
        output: outcome.outputSnapshot,
      })
    } catch (error) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow '${input.context.workflow.id}' node '${input.node.id}' completed, but failed to finalize node run '${nodeRun.id}'. The node run record may need repair.`,
        {
          cause: error,
          details: {
            workflowId: input.context.workflow.id,
            workflowRunId: input.context.job.id,
            nodeId: input.node.id,
            nodeRunId: nodeRun.id,
          },
        }
      )
    }

    applyStatePatch(input.context.state, outcome.statePatch, outcome.outputSnapshot, details)

    return { status: outcome.endsRun ? "ended" : "succeeded" }
  }

  private executorFor<TNode extends WorkflowNodeDefinition>(
    node: TNode
  ): WorkflowNodeExecutor<TNode> {
    return this.dependencies.executors[node.type] as WorkflowNodeExecutor<TNode>
  }
}

function throwNodeExecutionError(
  error: unknown,
  input: {
    readonly node: WorkflowNodeDefinition
    readonly context: WorkflowNodeExecutionContext
  },
  nodeRunId?: string
): never {
  if (input.context.signal.aborted || isAbortError(error)) {
    throw error
  }

  throw workflowNodeFailure(error, { ...input, ...(nodeRunId ? { nodeRunId } : {}) })
}

export type WorkflowNodeRunResult =
  | { readonly status: "succeeded" | "skipped" | "ended" }
  | { readonly status: "waiting"; readonly run: WorkflowRunRecord }

/** A node without a condition always runs. */
function conditionHolds(node: WorkflowNodeDefinition, context: WorkflowNodeExecutionContext) {
  if (node.condition === undefined) return true

  const { recorded } = context.state
  return evaluateWorkflowCondition(node.condition, {
    workflowInput: recorded.input,
    steps: recorded.steps,
  })
}

function assertStatePatchIsPersistable(
  patch: WorkflowNodeStatePatch | undefined,
  outputSnapshot: WorkflowIOSnapshot | undefined,
  details: Readonly<Record<string, string>>
): void {
  if (patch?.current !== undefined) {
    requireOutputSnapshot(outputSnapshot, details)
  }
}

function applyStatePatch(
  state: WorkflowNodeExecutionContext["state"],
  patch: WorkflowNodeStatePatch | undefined,
  outputSnapshot: WorkflowIOSnapshot | undefined,
  details: Readonly<Record<string, string>>
): void {
  if (!patch) {
    return
  }

  if (patch.current !== undefined) {
    state.current = patch.current
    state.currentSnapshot = requireOutputSnapshot(outputSnapshot, details)
  }

  if (patch.steps) {
    Object.assign(state.steps, patch.steps)

    const snapshot = requireOutputSnapshot(outputSnapshot, details)
    for (const key of Object.keys(patch.steps)) state.recorded.steps[key] = snapshot
  }
}

function requireOutputSnapshot(
  outputSnapshot: WorkflowIOSnapshot | undefined,
  details: Readonly<Record<string, string>>
): WorkflowIOSnapshot {
  if (outputSnapshot === undefined) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbWorkflowWorker] A workflow node that advances the dataflow must persist its output snapshot.",
      { details }
    )
  }
  return outputSnapshot
}
