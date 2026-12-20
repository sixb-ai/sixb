import type { OntologyCommitStorage } from "./commits"
import type { OntologyMaterializationStorage } from "./materializations"
import type { OntologyMigrationStorage } from "./migrations"
import type { OntologyOutboxStorage } from "./outbox"
import type { OntologyReplacementPlanStorage } from "./replacement-plans"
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
  LockMaterializationInput,
  MaterializationApplyPhase,
  MaterializationCardinalityOccupantWorkRecord,
  MaterializationCasState,
  MaterializationClassificationWorkRecord,
  MaterializationEventWorkRecord,
  MaterializationIncidentObjectWorkRecord,
  MaterializationLinkScopeRevision,
  MaterializationLinkScopeState,
  MaterializationLinkState,
  MaterializationObjectExistence,
  MaterializationObjectExistenceWorkRecord,
  MaterializationObjectLocks,
  MaterializationObjectState,
  MaterializationPlanFinalization,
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
  SourceActivationWrite,
  SourceReplacementLinkState,
  SourceReplacementObjectState,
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
  OntologyReplacementPlanStorage,
  OpenedReplacementPlan,
  OpenReplacementPlanInput,
  PlannedReplacementIdentity,
  PurgeReplacementPlansInput,
  ReplacementPlanRef,
  ReplacementPlanStatePage,
  ReplacementPlanStatus,
  StageReplacementPlanInput,
  StreamReplacementPlanStateInput,
} from "./replacement-plans"
export type {
  AbandonRunSourceMaterializationInput,
  AbandonSourceMaterializationCandidateInput,
  AbandonSourceMaterializationInput,
  ActiveOntologySource,
  AdoptedSourceMaterialization,
  AdoptSourceMaterializationInput,
  AssertSourceMaterializationExecution,
  AssertSourceMaterializationExecutionInput,
  BeginSourceMaterializationInput,
  CleanupTerminalSourceMaterializationsInput,
  CleanupTerminalSourceMaterializationsResult,
  GetActiveOntologySourceInput,
  ListActiveOntologySourcesInput,
  ListCreatedObjectsInput,
  ListLiveSourceRootsInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  MarkSourceMaterializationReadyInput,
  OntologySourceMaterializationStatus,
  OntologySourceRecord,
  OntologySourceStorage,
  PurgeAbandonedSourceMaterializationsInput,
  ReadLiveSourceRootsInput,
  ReadSourceRootsInput,
  SourceApplication,
  SourceChunkStep,
  SourceRootWrite,
  SourceVersion,
  StageSourceAssertion,
  StageSourceRoot,
  StageSourceRowsInput,
  StageSourceRowsResult,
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
  readonly replacementPlans: OntologyReplacementPlanStorage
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
