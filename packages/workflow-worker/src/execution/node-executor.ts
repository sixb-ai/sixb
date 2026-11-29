import type { ValueType, WorkflowDefinition, WorkflowStepOutputs } from "@sixb/core"
import type { WorkflowIOSnapshot, WorkflowNodeDefinition } from "@sixb/core/internal/workflows"
import type { WorkflowInterventionRecord, WorkflowNodeRunRecord } from "@sixb/core/storage"
import type { WorkflowJob, WorkflowLogSession, WorkflowWorkerContext } from "../types"
import type { WorkflowPark } from "./park"

export interface WorkflowExecutionState {
  readonly workflowInput: Readonly<Record<string, unknown>>
  current: Readonly<Record<string, unknown>>
  currentSnapshot: WorkflowIOSnapshot
  readonly steps: WorkflowStepOutputs
  /**
   * The input and each node's output as the run records them. Conditions read these, so a run
   * evaluates the same values live and once recovered: a `Date` a step returned reads as the
   * string it was recorded as.
   */
  readonly recorded: {
    readonly input: WorkflowIOSnapshot
    readonly steps: Record<string, WorkflowIOSnapshot>
  }
}

export interface WorkflowNodeExecutionContext {
  readonly runtime: WorkflowWorkerContext
  readonly workflow: WorkflowDefinition
  readonly job: WorkflowJob
  readonly valueTypesById: ReadonlyMap<string, ValueType>
  readonly signal: AbortSignal
  readonly logSession: WorkflowLogSession
  readonly state: WorkflowExecutionState
  markSideEffectBoundaryPassed(): void
}

export interface PreparedWorkflowNode {
  readonly input: unknown
  readonly inputSnapshot: WorkflowIOSnapshot
}

export interface WorkflowNodeStatePatch {
  readonly current?: Readonly<Record<string, unknown>>
  readonly steps?: WorkflowStepOutputs
}

export type WorkflowNodeOutcome =
  | {
      readonly status?: "succeeded"
      readonly outputSnapshot?: WorkflowIOSnapshot
      readonly statePatch?: WorkflowNodeStatePatch
      /** An `.endIf()` that holds: the run ends here, with this output. */
      readonly endsRun?: true
    }
  | {
      readonly status: "waiting"
      readonly park: WorkflowPark<unknown>
      /** The review the run now waits on, which is announced with the park. */
      readonly intervention?: WorkflowInterventionRecord
    }

export interface WorkflowNodePrepareInput<TNode extends WorkflowNodeDefinition> {
  readonly node: TNode
  readonly context: WorkflowNodeExecutionContext
}

export interface WorkflowNodeExecuteInput<TNode extends WorkflowNodeDefinition> {
  readonly node: TNode
  readonly nodeIndex: number
  readonly nodeRun: WorkflowNodeRunRecord
  readonly prepared: PreparedWorkflowNode
  readonly context: WorkflowNodeExecutionContext
}

export interface WorkflowNodeExecutor<
  TNode extends WorkflowNodeDefinition = WorkflowNodeDefinition,
> {
  readonly type: TNode["type"]
  prepare(
    input: WorkflowNodePrepareInput<TNode>
  ): PreparedWorkflowNode | Promise<PreparedWorkflowNode>
  /**
   * For a node whose input is computed once, such as a sleep's wake time: what it was given, read
   * back from its record when a run recovers it, instead of computing it again.
   */
  restore?(
    input: WorkflowNodePrepareInput<TNode> & { readonly nodeRun: WorkflowNodeRunRecord }
  ): PreparedWorkflowNode
  execute(
    input: WorkflowNodeExecuteInput<TNode>
  ): WorkflowNodeOutcome | Promise<WorkflowNodeOutcome>
}

export type WorkflowNodeExecutorRegistry = {
  readonly [TType in WorkflowNodeDefinition["type"]]: WorkflowNodeExecutor<
    Extract<WorkflowNodeDefinition, { type: TType }>
  >
}
