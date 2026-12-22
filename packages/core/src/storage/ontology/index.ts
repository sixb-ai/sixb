import type { OntologyCommitStorage } from "./commits"
import type { OntologyMaterializationStorage } from "./materializations"
import type { OntologyMigrationStorage } from "./migrations"
import type { OntologyOutboxStorage } from "./outbox"
import type { OntologySourceStorage } from "./sources"
import type { OntologyTypeShapeStorage } from "./type-shapes"
import type { OntologyUniqueValueStorage } from "./unique-values"
import type { OntologyVectorIndexingStorage } from "./vector-indexing"
import type { OntologyVectorStorage } from "./vectors"

export type { ProjectionExecution } from "../../materialization/model"
export type {
  EditOntologyCommitIntent,
  GetOntologyCommitByIdempotencyKeyInput,
  GetOntologyCommitByIdInput,
  GetOntologyCommitByOriginInput,
  ListOntologyCommitsInput,
  ListOntologyCommitsResult,
  OntologyCommitOriginSelector,
  OntologyCommitRecord,
  OntologyCommitRunSelector,
  OntologyCommitStorage,
  OntologyCommitWrite,
  ProjectionOntologyCommitIntent,
  TelemetryOntologyCommitIntent,
} from "./commits"
export type {
  AppliedMaterialization,
  ApplyMaterializationInput,
  ApplyMaterializationResult,
  ArtifactHolder,
  ExactArtifactHolderWrite,
  ExactEffectiveLinkDelete,
  ExactEffectiveLinkWrite,
  ExactEffectiveObjectDelete,
  ExactEffectiveObjectWrite,
  ExactLinkOverrideDelete,
  ExactLinkOverrideWrite,
  ExactLinkSlotOverrideDelete,
  ExactLinkSlotOverrideWrite,
  ExactObjectOverrideDelete,
  ExactObjectOverrideWrite,
  ExactTimeseriesPointWrite,
  ExactUniqueValueClaim,
  ExactUniqueValueWrite,
  ExpectedSourceRevision,
  ExpectedTimeseriesPointRevision,
  FinalizeMaterializationInput,
  IncidentLinkKind,
  IncidentLinkPage,
  IncidentLinkPosition,
  ListIncidentLinksInput,
  LockMaterializationInput,
  MaterializationApplyPhase,
  MaterializationCasState,
  MaterializationClassificationWorkRecord,
  MaterializationEventWorkRecord,
  MaterializationLinkScopeRevision,
  MaterializationLinkScopeState,
  MaterializationLinkState,
  MaterializationObjectLocks,
  MaterializationObjectState,
  MaterializationPlanHeader,
  MaterializationPlanWorkItem,
  MaterializationPlanWorkRecord,
  MaterializationSession,
  MaterializationState,
  MaterializationStatePage,
  MaterializationStateRequestChunk,
  MaterializationTypeLocks,
  MaterializationVectorChange,
  MaterializationVectorChangePage,
  MaterializationWorkEntityKind,
  MaterializationWorkRecord,
  OntologyMaterializationStorage,
  ReadMaterializationStateInput,
  StageMaterializationWorkInput,
  StoredLinkOverride,
  StoredLinkSlotOverride,
  StoredObjectOverride,
  StoredTelemetryPoint,
  StreamMaterializationStateInput,
  StreamMaterializationVectorChangesInput,
  UniqueValueRef,
} from "./materializations"
export type {
  ApplyOntologyMigrationBatchInput,
  ListMigrationValueTargetsInput,
  MigrationHeldUniqueProperty,
  MigrationUniqueCollision,
  OntologyMigrationCounts,
  OntologyMigrationLane,
  OntologyMigrationLaneCursor,
  OntologyMigrationLaneRecord,
  OntologyMigrationRunPlan,
  OntologyMigrationRunRecord,
  OntologyMigrationRunType,
  OntologyMigrationStorage,
  OntologyMigrationStoreStep,
  OntologyMigrationValueStorage,
  OntologyMigrationVectorMove,
  SettledMigration,
  StagedObjectValues,
  StagedUniqueKeys,
  StagedVectorRequest,
  StartOntologyMigrationRunInput,
} from "./migrations"
export type {
  ClaimedOntologyOutboxRow,
  ClaimOntologyOutboxInput,
  CompleteOntologyOutboxLeaseInput,
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
  OntologyOutboxFailure,
  OntologyOutboxFailureCode,
  OntologyOutboxRecord,
  OntologyOutboxStorage,
  OntologyOutboxSummary,
  PurgePublishedOntologyOutboxInput,
  RescheduleOntologyOutboxLeaseInput,
  SummarizeOntologyOutboxInput,
} from "./outbox"
export { ONTOLOGY_OUTBOX_FAILURE_CODES } from "./outbox"
export type {
  ActiveOntologySource,
  GetActiveOntologySourceInput,
  ListActiveOntologySourcesInput,
  ListCreatedObjectsInput,
  ListLinksPendingInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  OntologySourceRecord,
  OntologySourceStorage,
  PurgeRetiredSourceRootsInput,
  ReadLiveSourceRootsInput,
  ReadSourceRootsInput,
  SourceApplication,
  SourceChunkStep,
  SourceLinksPendingWrite,
  SourceRootWrite,
  SourceScopeLink,
  SourceVersion,
  StoredSourceAssertion,
  StoredSourceLinkAssertion,
  StoredSourceObjectAssertion,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "./sources"
export type {
  ListObjectEditsInput,
  OntologyTypeShapeStorage,
  StoredObjectEdit,
  StoredTypeShape,
  TypeShapeProbe,
  TypeShapeProbeInput,
  TypeShapeWrite,
} from "./type-shapes"
export type {
  OntologyUniqueValueStorage,
  PreparedUniqueProperty,
  UniquePropertyRef,
  UniqueValueEntry,
} from "./unique-values"

export type { ObjectVectorState, OntologyVectorStorage, StoredObjectVector } from "./vectors"

export interface OntologyStorage {
  readonly vectorIndexing?: OntologyVectorIndexingStorage
  readonly vectors?: OntologyVectorStorage
  readonly commits: OntologyCommitStorage
  readonly sources: OntologySourceStorage
  readonly materializations: OntologyMaterializationStorage
  readonly outbox: OntologyOutboxStorage
  readonly uniqueValues: OntologyUniqueValueStorage
  readonly typeShapes: OntologyTypeShapeStorage
  /** Applies ontology migrations. Without it, a deploy a migration must run on refuses. */
  readonly migrations?: OntologyMigrationStorage
}

export type {
  OntologyVectorIndexingStorage,
  VectorIndexingFailureCode,
  VectorIndexingRequest,
  VectorIndexingUpdate,
  VectorIndexingWork,
} from "./vector-indexing"
