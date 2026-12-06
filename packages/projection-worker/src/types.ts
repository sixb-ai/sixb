import type {
  LakeStorage,
  OntologyDefinitionCatalog,
  SixbDefinitions,
  SixbFailure,
} from "@sixb/core"
import type { ProjectionMaterializationIdentity } from "@sixb/core/internal/materialization"
import type {
  AuthUserStore,
  ProjectionRunClaim,
  ProjectionRunFailureCode,
  ProjectionRunRecord,
  ProjectionRunStorage,
  SyncRunStorage,
} from "@sixb/core/storage"

export interface ProjectionWorkerContext {
  readonly projectId: string
  readonly ontology: OntologyDefinitionCatalog
  readonly lakeStorage: LakeStorage
  readonly projectionRunsStorage: ProjectionRunStorage
  /** The sync runs a dataset version comes from, read for when its source was read. */
  readonly syncRuns?: Pick<SyncRunStorage, "getById">
  /** The member directory, for projections that resolve members by email or id. */
  readonly users?: Pick<AuthUserStore, "list">
  readonly datasets: Pick<SixbDefinitions["datasets"], "getById">
  readonly projections: Pick<SixbDefinitions["projections"], "getById">
}

export type ProjectionJob = ProjectionMaterializationIdentity & {
  /** The run's id, derived from its identity. */
  readonly id: string
}

export interface RunProjectionJobInput {
  readonly runtime: ProjectionWorkerContext
  /** The run, and the token of the execution holding it. */
  readonly claim: ProjectionRunClaim
  readonly signal?: AbortSignal
  /**
   * Clock for the missing-target grace window, measured from the run's own `startedAt`.
   *
   * A test seam: production reads `Date.now()`. Nothing else here needs a clock, so it is
   * not a general injection point.
   */
  readonly now?: () => number
  readonly onRunFailed?: ProjectionRunFailedHandler
}

export type ProjectionRunFailedHandler = (
  error: unknown,
  run: ProjectionRunRecord,
  failure: SixbFailure<ProjectionRunFailureCode>
) => void

export interface ProjectionJobResult {
  readonly run: ProjectionRunRecord
  /** True when the run had already ended by the time this execution failed. */
  readonly replayedTerminal: boolean
}

export type ClaimedProjectionExecution = ProjectionRunClaim
