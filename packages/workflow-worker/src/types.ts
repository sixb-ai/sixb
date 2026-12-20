import type {
  Broker,
  OntologyDefinitionCatalog,
  Sixb,
  SixbFailure,
  Storage,
  WorkflowStepOutputs,
} from "@sixb/core"
import type { LoggingService } from "@sixb/core/internal/logging"
import type { HeldRun } from "@sixb/core/internal/workers"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunSimulation,
  WorkflowRunStorage,
} from "@sixb/core/storage"

export type WorkflowLogSession = ReturnType<LoggingService["startExecution"]>

export interface WorkflowWorkerContext {
  readonly projectId: string
  readonly ontology: OntologyDefinitionCatalog
  readonly storage: Storage
  readonly workflowRuns: WorkflowRunStorage
  /** Tells the agent steps of the children a failed run leaves to stop, when the host has one. */
  readonly broker?: Broker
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
  /** The run this claim holds, and whether an earlier execution already worked on it. */
  readonly claim: HeldRun<WorkflowRunRecord>
  readonly job: WorkflowJob
  readonly signal?: AbortSignal
  readonly onRunFailed?: WorkflowRunFailureReporter
}

export interface RunWorkflowResumeJobInput {
  readonly runtime: WorkflowWorkerContext
  readonly job: WorkflowResumeJob
  readonly signal?: AbortSignal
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
