import type {
  DatasetVersionCommittedEvent,
  DomainEvent,
  DomainEventLog,
  PipelineDefinition,
  ScheduleDefinition,
  ScheduleTriggeredEvent,
  SyncDefinition,
  WorkflowDefinition,
  WorkflowScheduleTriggerDefinition,
} from "@sixb/core"
import type {
  AutomaticPipelineRunDispatchInput,
  PipelineRunDispatchPort,
} from "@sixb/core/internal/pipelines"
import type {
  ProjectionDispatchDescriptor,
  ProjectionRunDispatchInput,
  ProjectionRunDispatchPort,
} from "@sixb/core/internal/projections"
import type { RuntimeEventScheduleDefinition } from "@sixb/core/internal/schedules"
import type { AutomaticSyncRunDispatchInput, SyncRunDispatchPort } from "@sixb/core/internal/syncs"
import type {
  AutomaticWorkflowRunDispatchInput,
  WorkflowRunDispatchPort,
} from "@sixb/core/internal/workflows"

export type RoutableProjectionDefinition = ProjectionDispatchDescriptor

type ScheduleTriggeredRouteKey =
  `${ScheduleTriggeredEvent["type"]}:${ScheduleTriggeredEvent["payload"]["scheduleId"]}`

type DatasetVersionCommittedRouteKey =
  `${DatasetVersionCommittedEvent["type"]}:${DatasetVersionCommittedEvent["payload"]["datasetId"]}`
type EventScheduleRouteKey = `event-schedule:${DomainEvent["type"]}:${string}`

export type OrchestratorRouteKey =
  | ScheduleTriggeredRouteKey
  | DatasetVersionCommittedRouteKey
  | EventScheduleRouteKey

export interface ProjectionDispatchRequest {
  readonly type: "projection.dispatch"
  readonly payload: ProjectionDispatchDescriptor
}

export interface WorkflowRunRequest {
  readonly type: "workflow.run.requested"
  readonly payload: {
    readonly workflowId: string
    readonly input?: Readonly<Record<string, unknown>>
  }
}

export interface SyncRunRequest {
  readonly type: "sync.run.requested"
  readonly payload: { readonly syncId: string }
}

export interface PipelineRunRequest {
  readonly type: "pipeline.run.requested"
  readonly payload: { readonly pipelineId: string }
}

export type OrchestratorDispatch =
  | { readonly dispatcher: "syncs"; readonly request: SyncRunRequest }
  | { readonly dispatcher: "pipelines"; readonly request: PipelineRunRequest }
  | { readonly dispatcher: "projections"; readonly request: ProjectionDispatchRequest }
  | { readonly dispatcher: "workflows"; readonly request: WorkflowRunRequest }

export type OrchestratorEventScheduleTarget =
  | { readonly dispatcher: "syncs"; readonly syncId: string }
  | { readonly dispatcher: "pipelines"; readonly pipelineId: string }
  | {
      readonly dispatcher: "workflows"
      readonly workflowId: string
      readonly mapper?: WorkflowScheduleTriggerDefinition["mapper"]
    }

export interface OrchestratorEventScheduleBinding {
  readonly schedule: RuntimeEventScheduleDefinition
  readonly targets: readonly OrchestratorEventScheduleTarget[]
}

export interface OrchestratorRoute {
  readonly eventType: DomainEvent["type"]
  readonly dispatches: readonly OrchestratorDispatch[]
  readonly eventSchedules?: readonly OrchestratorEventScheduleBinding[]
}

export type OrchestratorRoutes = ReadonlyMap<OrchestratorRouteKey, OrchestratorRoute>

/** One thing events start, and the routes that lead to it alone. */
export interface OrchestratorLane {
  /** Such as `pipeline:daily-sales`. The log keeps the lane's place under it, across deploys. */
  readonly target: string
  readonly dispatcher: keyof OrchestratorDispatchers
  readonly routes: OrchestratorRoutes
}

export interface CompileRoutesParams {
  readonly schedules: readonly ScheduleDefinition[]
  readonly syncs: readonly SyncDefinition[]
  readonly pipelines: readonly PipelineDefinition[]
  readonly projections?: readonly RoutableProjectionDefinition[]
  readonly workflows?: readonly WorkflowDefinition[]
}

export type ScheduleConsumerKind = "sync" | "pipeline" | "workflow"

export type CompileRoutesDiagnostic =
  | {
      readonly type: "schedule.reference.unknown"
      readonly scheduleId: string
      readonly consumerKind: ScheduleConsumerKind
      readonly consumerId: string
    }
  | {
      readonly type: "workflow.schedule.input-required"
      readonly workflowId: string
      readonly scheduleId: string
      readonly inputFields: readonly string[]
    }

export interface CompileRoutesResult {
  readonly routes: OrchestratorRoutes
  readonly diagnostics: readonly CompileRoutesDiagnostic[]
}

export type WorkflowDispatchInput = AutomaticWorkflowRunDispatchInput
export type WorkflowDispatcherPort = WorkflowRunDispatchPort
export type SyncDispatchInput = AutomaticSyncRunDispatchInput
export type SyncDispatcherPort = SyncRunDispatchPort
export type PipelineDispatchInput = AutomaticPipelineRunDispatchInput
export type PipelineDispatcherPort = PipelineRunDispatchPort
export type ProjectionDispatchInput = ProjectionRunDispatchInput
export type ProjectionDispatcherPort = ProjectionRunDispatchPort

export interface OrchestratorDispatchers {
  /** Required when the compiled routes contain automatic Sync triggers. */
  readonly syncs?: SyncDispatcherPort
  /** Required when the compiled routes contain automatic Pipeline triggers. */
  readonly pipelines?: PipelineDispatcherPort
  /** Required when the compiled routes contain automatic workflow triggers. */
  readonly workflows?: WorkflowDispatcherPort
  /** Required when the compiled routes contain Projection triggers. */
  readonly projections?: ProjectionDispatcherPort
}

export interface OrchestratorRuntimeOptions {
  readonly projectId: string
  readonly events: DomainEventLog
  readonly routes: OrchestratorRoutes
  readonly dispatchers: OrchestratorDispatchers
  /** Where a job that keeps failing is reported: the host. */
  readonly reporter: object
}
