import { type ActionsRuntime, createActionsRuntime } from "../actions/execution"
import {
  type ActivityRuntime,
  createActivityCaptureRuntime,
  createActivityRuntime,
  registerActivityCaptureRuntime,
} from "../activity/execution"
import type { ActivityService } from "../activity/service"
import { type AgentRuntime, createAgentRuntime } from "../agents/execution"
import { type AiUsageRuntime, createAiUsageRuntime } from "../ai-usage"
import { registerCallerArtifacts } from "../artifacts/caller"
import { type ArtifactsRuntime, createArtifactsRuntime } from "../artifacts/execution"
import { type BlobsRuntime, createBlobsRuntime } from "../blob-storage/execution"
import type { BlobStorage } from "../blob-storage/types"
import type { SixbBranch } from "../branch-mode"
import { type BranchesRuntime, createBranchesRuntime } from "../branches/execution"
import type { BranchesUnavailable } from "../branches/hosting"
import { registerConnectorConnectionsRuntime } from "../connectors/connections/capability"
import type { ConnectorConnectionProcess } from "../connectors/connections/contracts"
import { createConnectorConnectionsRuntime } from "../connectors/connections/execution"
import { type ConnectorRuntime, createConnectorRuntime } from "../connectors/execution"
import type { ConnectorService } from "../connectors/service"
import { createDatasetsRuntime, type DatasetsRuntime } from "../datasets/execution"
import type { DatasetIngestRuntime } from "../datasets/ingest-flush"
import { createEventsRuntime, type EventsRuntime } from "../events/execution"
import type { ExecutionContext } from "../execution"
import { resolveExecutionScopeAuthorization } from "../execution/authorization"
import { assertAuthorizedObjectReaderBinding } from "../execution/authorized-object-reader"
import { registerRequestPreparation } from "../execution/preparation"
import type { LakeStorage } from "../lake-storage/types"
import { createLogsRuntime, type LogsRuntime } from "../logging/execution"
import type { LoggingService } from "../logging/service"
import { createDecisionRuntime } from "../models/decision/runtime"
import { createModelsRuntime } from "../models/execution"
import { ModelExecutionSession } from "../models/execution/session"
import type { ModelsRuntime } from "../models/generation-types"
import { createObjectsRuntime, type ObjectsRuntime } from "../objects/execution"
import { createPipelinesRuntime, type PipelinesRuntime } from "../pipelines/execution"
import { createProjectionsRuntime, type ProjectionsRuntime } from "../projections/execution"
import type { ProjectionRunDispatchPort } from "../projections/run-dispatch"
import { createRunsRuntime, type RunsRuntime } from "../runs/execution"
import type { SandboxDefinition } from "../sandboxes/configuration"
import { createSchedulesRuntime, type SchedulesRuntime } from "../schedules/execution"
import type { DatasetVersionMarkings } from "../security/dataset-version-markings"
import { createSharesRuntime, type SharesRuntime } from "../shares/execution"
import { createSyncConnections, visibleSyncConnectionIds } from "../syncs/connections"
import { createSyncsRuntime, type SyncsRuntime } from "../syncs/execution"
import {
  createUsersRuntime,
  type MembersRuntime,
  type UserProfileOf,
  type UsersRuntime,
} from "../users"
import { createWorkflowsRuntime, type WorkflowsRuntime } from "../workflows/execution"
import type { SixbDefinitions } from "./definitions"
import { shareOntologyMutationRuntime } from "./ontology-mutations"
import type { SixbRuntimeContext } from "./types"

/** Domain SDK bound to one immutable execution and one registered runtime authority. */
export interface Sixb<TParams extends Record<string, unknown> = Record<string, unknown>> {
  readonly execution: ExecutionContext
  /**
   * The branch this runs on, such as `{ name: "feature/invoices" }`, or
   * `null` in production and plain `sixb dev`. On a branch, nothing reaches an outside system.
   */
  readonly branch: SixbBranch | null
  readonly objects: ObjectsRuntime
  readonly actions: ActionsRuntime
  readonly datasets: DatasetsRuntime
  readonly workflows: WorkflowsRuntime
  readonly syncs: SyncsRuntime
  readonly pipelines: PipelinesRuntime
  readonly projections: ProjectionsRuntime
  /** What runs now, and how the last day went, whatever the kind of definition. */
  readonly runs: RunsRuntime
  readonly agent: AgentRuntime<TParams>
  readonly artifacts: ArtifactsRuntime
  readonly models: ModelsRuntime
  readonly aiUsage: AiUsageRuntime
  readonly events: EventsRuntime
  readonly logs: LogsRuntime
  readonly activity: ActivityRuntime
  readonly schedules: SchedulesRuntime
  readonly shares: SharesRuntime
  readonly users: UsersRuntime
  /** The branches that run next to production: open, refresh, stop and delete them. */
  readonly branches: BranchesRuntime
  readonly connector: ConnectorRuntime
  readonly blobs: BlobsRuntime
}

const boundSixbInstances = new WeakSet<object>()

export interface SixbDependencies {
  readonly sandbox?: {
    readonly definition: SandboxDefinition
    readonly supportsPersistence: boolean
  }
  /** The project has sandboxes, where canvas boards are pictured and documents print to PDF. */
  readonly rendersInSandboxes: boolean
  readonly definitions: SixbDefinitions
  readonly logging: LoggingService
  readonly activity: ActivityService
  readonly connectorService: ConnectorService
  readonly connectorConnections?: ConnectorConnectionProcess
  readonly previewDomain: string | null
  /** What production lacks to branch its data, or null when it can (`branches/hosting.ts`). */
  readonly branchesUnavailable: () => BranchesUnavailable | null
  /** A branch production runs: people sign in through production's handover, and no other way. */
  readonly signsInThroughProduction: boolean
  readonly members: MembersRuntime
  readonly userProfileOf: UserProfileOf
  readonly blobStorage: BlobStorage
  readonly apiPublicOrigin: () => string | undefined
  readonly lakeStorage: LakeStorage
  readonly datasetVersionMarkings: DatasetVersionMarkings
  readonly datasetIngest: DatasetIngestRuntime
  readonly projectionDispatcher: ProjectionRunDispatchPort
}

export function createBoundSixb<TParams extends Record<string, unknown> = Record<string, unknown>>(
  runtime: SixbRuntimeContext,
  dependencies: SixbDependencies,
  execution: ExecutionContext
): Sixb<TParams> {
  resolveExecutionScopeAuthorization(runtime.projectId, {
    execution,
    authorization: runtime.runtimeAuthorization,
  })
  assertAuthorizedObjectReaderBinding({
    reader: runtime.objectReader,
    scope: { execution, authorization: runtime.runtimeAuthorization },
  })
  const sixb: Sixb<TParams> = {
    execution,
    branch: runtime.branch,
    ...createExecutionFacades<TParams>(runtime, execution, dependencies),
  }
  shareOntologyMutationRuntime(runtime, sixb)
  registerActivityCaptureRuntime(sixb, createActivityCaptureRuntime(runtime, dependencies.activity))
  registerRequestPreparation(sixb, runtime, execution, dependencies.definitions.workflows)
  if (dependencies.connectorConnections) {
    registerConnectorConnectionsRuntime(
      sixb,
      createConnectorConnectionsRuntime(runtime, execution, dependencies.connectorConnections)
    )
  }
  boundSixbInstances.add(sixb)
  return sixb
}

/** Internal nominal guard for execution boundaries that accept a narrow structural host. */
export function isBoundSixb<TParams extends Record<string, unknown> = Record<string, unknown>>(
  value: unknown
): value is Sixb<TParams> {
  return typeof value === "object" && value !== null && boundSixbInstances.has(value)
}

function createExecutionFacades<TParams extends Record<string, unknown>>(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: SixbDependencies
): Omit<Sixb<TParams>, "execution" | "branch"> {
  const artifacts = createArtifactsRuntime(runtime, dependencies.blobStorage, {
    rendersInSandboxes: dependencies.rendersInSandboxes,
    transcribesMedia: dependencies.definitions.models?.audio?.transcription !== undefined,
    security: dependencies.definitions.security,
    signsInThroughProduction: dependencies.signsInThroughProduction,
  })
  // An Action run this caller requests, from `actions` or from an object, reaches artifacts as
  // the caller does.
  registerCallerArtifacts(runtime, artifacts)

  const actions = createActionsRuntime(runtime, execution)
  const syncConnections = createSyncConnections(dependencies.connectorService)
  const workflows = createWorkflowsRuntime(runtime, execution, dependencies.definitions.workflows)
  // One session per execution: the facade's model calls and the Agent's decisions share its
  // accounting, AI limits and cancellation.
  const session = runtime.modelExecution ?? new ModelExecutionSession(runtime, execution)
  const agent = createAgentRuntime<TParams>(
    runtime,
    execution,
    dependencies.definitions.models,
    createDecisionRuntime(
      runtime,
      execution,
      dependencies.definitions.models,
      session,
      "agent.run"
    ),
    dependencies.sandbox,
    dependencies.definitions.security,
    dependencies.blobStorage
  )
  const syncs = createSyncsRuntime(
    runtime,
    execution,
    dependencies.definitions.syncs,
    syncConnections
  )
  const pipelines = createPipelinesRuntime(runtime, execution, dependencies.definitions.pipelines)
  const projections = createProjectionsRuntime(
    runtime,
    dependencies.definitions.projections,
    dependencies.projectionDispatcher
  )
  return {
    objects: createObjectsRuntime(runtime, execution, dependencies.blobStorage, {
      projections: dependencies.definitions.projections,
      lakeStorage: dependencies.lakeStorage,
    }),
    actions,
    datasets: createDatasetsRuntime(
      runtime,
      execution,
      dependencies.definitions.datasets,
      dependencies.lakeStorage,
      dependencies.blobStorage,
      dependencies.datasetVersionMarkings,
      dependencies.datasetIngest
    ),
    workflows,
    syncs,
    pipelines,
    projections,
    runs: createRunsRuntime(runtime, {
      actions,
      pipelines,
      projections,
      syncs,
      syncConnections,
      workflows,
      webhooks: () =>
        dependencies.definitions.connectors.list().flatMap((connector) =>
          (connector.adapter.webhooks ?? []).map((webhook) => ({
            connectorId: connector.id,
            webhookId: webhook.id,
          }))
        ),
    }),
    agent,
    artifacts,
    models: createModelsRuntime(
      runtime,
      execution,
      dependencies.definitions.models,
      session,
      {
        canViewActionRun: async (id) => (await actions.runs.getById(id)) !== null,
        canViewWorkflowRun: async (id) => (await workflows.runs.getById(id)) !== null,
        canViewAgentRun: async (id) => (await agent.runs.getById(id)) !== null,
      },
      dependencies.blobStorage,
      dependencies.apiPublicOrigin
    ),
    aiUsage: createAiUsageRuntime(runtime, dependencies.definitions.security),
    events: createEventsRuntime(runtime, {
      visibleSyncConnectionIds: (syncIds) =>
        visibleSyncConnectionIds(
          runtime,
          execution,
          syncIds.map((syncId) => dependencies.definitions.syncs.getById(syncId)),
          syncConnections
        ),
    }),
    logs: createLogsRuntime(runtime, dependencies.logging),
    activity: createActivityRuntime(runtime, dependencies.activity),
    schedules: createSchedulesRuntime(runtime, dependencies.definitions),
    shares: createSharesRuntime(runtime, execution, dependencies.definitions.shares, {
      signsInThroughProduction: dependencies.signsInThroughProduction,
    }),
    users: createUsersRuntime(runtime, dependencies.members, dependencies.userProfileOf),
    branches: createBranchesRuntime(runtime, execution, {
      previewDomain: dependencies.previewDomain,
      unavailable: dependencies.branchesUnavailable,
    }),
    connector: createConnectorRuntime(runtime, execution, dependencies.connectorService),
    blobs: createBlobsRuntime(
      runtime,
      execution,
      dependencies.blobStorage,
      dependencies.apiPublicOrigin
    ),
  }
}
