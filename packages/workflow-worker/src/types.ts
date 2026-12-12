import type {
  DomainEventLog,
  OntologyDefinitionCatalog,
  Queues,
  Sixb,
  SixbFailure,
  Storage,
  WorkflowStepOutputs,
} from "@sixb/core"
import type { LoggingService } from "@sixb/core/internal/logging"
import type { HeldRunClaim } from "@sixb/core/internal/workers"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunSimulation,
  WorkflowRunStorage,
  WorkflowWaitReason,
} from "@sixb/core/storage"

export type WorkflowLogSession = ReturnType<LoggingService["startExecution"]>

export interface WorkflowWorkerContext {
  readonly projectId: string
  readonly ontology: OntologyDefinitionCatalog
  readonly storage: Storage
  readonly queues: Queues
  readonly workflowRuns: WorkflowRunStorage
  /** Where the children a workflow node starts are announced. */
  readonly events: Pick<DomainEventLog, "emit">
  readonly sixb: Sixb
  readonly logging?: LoggingService
}

export interface WorkflowJob {
  readonly id: string
  readonly workflowId: string
  readonly input?: Readonly<Record<string, unknown>>
  /** What the run's request decided for its steps' writebacks, on a branch. */
  readonly simulate?: WorkflowRunSimulation
  readonly execution: WorkflowRunExecution
  /** This worker's shape hash for the workflow: what the run is checked against and records. */
  readonly definitionHash?: string
}

export interface WorkflowResumeJob {
  readonly id: string
  readonly workflowId: string
  readonly nodeRunId: string
  /** What the run's request decided for its steps' writebacks, on a branch. */
  readonly simulate?: WorkflowRunSimulation
  readonly execution: WorkflowRunExecution
  /** This worker's shape hash for the workflow: what the run is checked against and records. */
  readonly definitionHash?: string
}

export type WorkflowRunFailureReporter = (
  error: unknown,
  run: WorkflowRunRecord,
  failure: SixbFailure<WorkflowRunFailureCode>
) => void

export interface RunWorkflowJobInput {
  readonly runtime: WorkflowWorkerContext
  /** The run this delivery holds, and whether an earlier execution already worked on it. */
  readonly claim: HeldRunClaim<WorkflowRunRecord>
  readonly job: WorkflowJob
  readonly signal?: AbortSignal
  readonly observer?: WorkflowRunObserver
  readonly onRunFailed?: WorkflowRunFailureReporter
}

export interface RunWorkflowResumeJobInput {
  readonly runtime: WorkflowWorkerContext
  readonly job: WorkflowResumeJob
  readonly signal?: AbortSignal
  readonly observer?: WorkflowRunObserver
  readonly onRunFailed?: WorkflowRunFailureReporter
}

export interface WorkflowRunResult {
  readonly id: string
  readonly workflowId: string
  readonly status: WorkflowRunRecord["status"]
  readonly run: WorkflowRunRecord
  readonly nodes: readonly WorkflowNodeRunRecord[]
  readonly steps: WorkflowStepOutputs
}

export interface WorkflowNodeLifecycleContext {
  readonly totalNodes: number
}

export interface WorkflowWaitingLifecycleContext {
  readonly waitingAt: Date
  readonly reason: WorkflowWaitReason
  /** Set when the wait ends at a known time. */
  readonly wakeAt?: Date
}

export interface WorkflowRunObserver {
  onRunStarted(run: WorkflowRunRecord): Promise<void>
  onNodeStarted(node: WorkflowNodeRunRecord, context: WorkflowNodeLifecycleContext): Promise<void>
  onRunWaiting?(run: WorkflowRunRecord, context: WorkflowWaitingLifecycleContext): Promise<void>
  /** A waiting run that a delivery took up again: its wait ended. */
  onRunResumed?(run: WorkflowRunRecord, context: { readonly resumedAt: Date }): Promise<void>
  onNodeWaiting?(
    node: WorkflowNodeRunRecord,
    context: WorkflowNodeLifecycleContext & WorkflowWaitingLifecycleContext
  ): Promise<void>
  /** A node whose condition was false, recorded `skipped`. */
  onNodeSkipped?(node: WorkflowNodeRunRecord, context: WorkflowNodeLifecycleContext): Promise<void>
  onNodeFinished(node: WorkflowNodeRunRecord, context: WorkflowNodeLifecycleContext): Promise<void>
  onRunFinished(run: WorkflowRunRecord): Promise<void>
}
