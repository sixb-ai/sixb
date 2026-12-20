import type { LakeStorage, SixbDefinitions, SixbFailure, Storage } from "@sixb/core"
import type { LoggingService } from "@sixb/core/internal/logging"
import type { PrimitiveExecutionHost } from "@sixb/core/internal/primitive-execution"
import type { HeldRun } from "@sixb/core/internal/workers"
import type { DatasetVersion } from "@sixb/core/lake-storage"
import type {
  PipelineRunFailureCode,
  PipelineRunRecord,
  PipelineRunStorage,
  PipelineStepRunRecord,
} from "@sixb/core/storage"

export type PipelineLogSession = ReturnType<LoggingService["startExecution"]>

export interface PipelineWorkerContext {
  readonly id: string
  readonly storage: Pick<Storage, "transaction" | "events">
  readonly pipelineRunsStorage: PipelineRunStorage
  readonly lakeStorage: LakeStorage
  readonly logging?: LoggingService
  readonly datasets: Pick<SixbDefinitions["datasets"], "getById">
  readonly pipelines: Pick<SixbDefinitions["pipelines"], "getById">
}

export interface PipelineWorkerHost extends PrimitiveExecutionHost {
  readonly id: string
  readonly logging?: LoggingService
  readonly lakeStorage: LakeStorage
  readonly storage: Storage
  readonly definitions: Pick<SixbDefinitions, "pipelines" | "datasets">
}

export interface PipelineJob {
  readonly id: string
  readonly pipelineId: string
  /** Fences what this execution writes to the run's record. */
  readonly executionToken: string
  /** Ties the run's events together: its execution's. */
  readonly correlationId: string
}

export interface RunPipelineJobInput {
  readonly runtime: PipelineWorkerContext
  /** The run this worker holds, and whether an earlier execution already worked on it. */
  readonly claim: HeldRun<PipelineRunRecord>
  /** Ties the run's events together: its execution's. */
  readonly correlationId: string
  readonly signal?: AbortSignal
  readonly onRunFailed?: PipelineRunFailedHandler
}

export type PipelineRunFailedHandler = (
  error: unknown,
  run: PipelineRunRecord,
  failure: SixbFailure<PipelineRunFailureCode>
) => void

export interface PipelineStepRunResult {
  readonly run: PipelineStepRunRecord
  readonly version: DatasetVersion
  /** True only when this step created the returned dataset version. */
  readonly versionCreated: boolean
}

export interface PipelineRunResult {
  readonly run: PipelineRunRecord
  /** The steps this execution ran. Those an earlier one finished are on the durable run. */
  readonly steps: readonly PipelineStepRunResult[]
  readonly version?: DatasetVersion
}
