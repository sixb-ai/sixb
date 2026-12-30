import type { ActionRunStorage } from "./action-runs"
import type { ActivityStorage } from "./activity"
import type { AgentStorage } from "./agents"
import type { AiCostStorage } from "./ai-cost"
import type { AiLimitStorage } from "./ai-limits"
import type { AiUsageStorage } from "./ai-usage"
import type { ArtifactStorage } from "./artifacts"
import type { AuthStorage } from "./auth"
import type { HostedBranchStorage } from "./branches"
import type { ConnectorConnectionStorage } from "./connector-connections"
import type { DatasetIngestStorage } from "./dataset-ingest"
import type { EventLogStorage, EventLogTransaction } from "./events"
import type { ExecutionStorage } from "./executions"
import type { FileDownloadGrantStorage } from "./file-download-grants"
import type { FileUploadSessionStore } from "./file-upload-sessions"
import type { JobStorage } from "./jobs"
import type { LakeRetentionRunStorage } from "./lake-retention-runs"
import type { MaintenanceHeartbeatStorage } from "./maintenance-heartbeats"
import type { ObjectStorage } from "./objects/types"
import type { OntologyStorage } from "./ontology"
import type { PipelineRunStorage } from "./pipeline-runs"
import type { ProjectionRunStorage } from "./projection-runs"
import type { LogStorage } from "./run-logs"
import type { ShareGrantStorage } from "./share-grants"
import type { ShareSessionStorage } from "./share-sessions"
import type { SyncRunStorage } from "./sync-runs"
import type { TimeseriesStorage } from "./timeseries/types"
import type { WebhookRunStorage } from "./webhook-runs"
import type { WorkflowRunStorage } from "./workflow-runs"

export type {
  PinnedDatasetVersion,
  ProjectionExecution,
  ProjectionMaterializationIdentity,
} from "../materialization/model"
export type {
  ActionRunFailure,
  ActionRunFailureCode,
  ActionRunFailureDetails,
  ActionRunParams,
  ActionRunPhase,
  ActionRunRecord,
  ActionRunStatus,
  ActionRunStorage,
  ListActionRunSpansInput,
  ListActionRunsInput,
  ListActionRunsResult,
  RecordActionEffectsInput,
  RecordActionRunInput,
} from "./action-runs"
export { ACTION_RUN_FAILURE_CODES, ACTION_RUN_PHASES, ActionRunError } from "./action-runs"
export type {
  AgentMessageRecord,
  AgentRunExecution,
  AgentRunFailureCode,
  AgentRunKind,
  AgentRunRecord,
  AgentStorage,
  AgentThreadRecord,
  AgentThreadSandboxParams,
  AgentThreadSandboxState,
  AppendAgentMessageInput,
  ConfirmAgentRunExecutionOwnershipInput,
  ConversationAgentRunRecord,
  ConversationAgentRunSpec,
  CreateAgentRunInput,
  CreateAgentThreadInput,
  CreateSubagentRunInput,
  FinishAgentRunInput,
  FinishQueuedAgentRunInput,
  ListAgentMessagesInput,
  ListAgentMessagesResult,
  ListAgentRunsInput,
  ListAgentRunsResult,
  ListAgentThreadsInput,
  ListAgentThreadsResult,
  ReclaimAgentRunInput,
  RequestAgentRunCancelInput,
  StartAgentRunInput,
  SubagentRunFile,
  SubagentRunRecord,
  SubagentRunResult,
  SubagentRunSpec,
  TransitionAgentThreadSandboxInput,
} from "./agents"
export { AGENT_RUN_FAILURE_CODES, AgentStorageError } from "./agents"
export type {
  AiLimitConsumption,
  AiLimitMeter,
  AiLimitPeriod,
  AiLimitPeriodKind,
  AiLimitPolicy,
  AiLimitPolicyStatus,
  AiLimitQuantity,
  AiLimitReservationBucket,
  AiLimitStorage,
  AiLimitStorageErrorCode,
  AiLimitSubject,
  AiModelCallReservation,
  AiModelCallReservationIdentity,
  AiModelCallReservationState,
  CreateAiLimitPolicyInput,
  DeleteAiLimitPolicyInput,
  GetAiLimitPolicyInput,
  ListAiLimitPoliciesInput,
  ListAiLimitPolicyStatusesInput,
  MarkAiModelCallReservationUnknownInput,
  ReconcileAiModelCallInput,
  RecordAiModelCallLimitActualsInput,
  ReserveAiModelCallInput,
  ReserveAiModelCallResult,
  UpdateAiLimitPolicyInput,
} from "./ai-limits"
export { AiLimitStorageError, aiLimitCalendarMonth } from "./ai-limits"
export type {
  AiModelCallUsage,
  AiModelCallUsageInput,
  AiModelCallUsageRecord,
  AiUsageExecutionSummary,
  AiUsageReportingStatus,
  AiUsageStorage,
  AiUsageStorageErrorCode,
  RecordAiModelCallInput,
  RecordAiModelCallResult,
  SummarizeAiUsageExecutionInput,
  SummarizeAiUsageExecutionsInput,
} from "./ai-usage"
export {
  AiUsageStorageError,
  aggregateAiModelCallUsage,
  assertAiUsageExecutionId,
  normalizeAiModelCallRecord,
  normalizeAiModelCallUsage,
} from "./ai-usage"
export type {
  AuthGroupMembershipStore,
  AuthInvitationStore,
  AuthMagicLinkStore,
  AuthOidcAuthorizationAttemptStore,
  AuthSessionStore,
  AuthStorage,
  AuthStorageErrorCode,
  AuthUserIdentityStore,
  AuthUserStore,
  CompleteAuthSessionInput,
  CompleteMagicLinkSignInInput,
  CompleteOidcSignInInput,
  CompleteSignInResult,
  CreateAuthMagicLinkInput,
  CreateAuthSessionInput,
  CreateAuthUserInput,
  CreateOidcAuthorizationAttemptInput,
  CreateOrUpdateAuthInvitationInput,
  GroupMembershipRecord,
  GroupMembershipSource,
  InvitationRecord,
  InvitationStatus,
  ListAuthInvitationsInput,
  ListAuthInvitationsResult,
  ListAuthUsersInput,
  ListAuthUsersResult,
  MagicLinkRecord,
  OidcAuthorizationAttemptRecord,
  ReconcileAuthServiceAccountGroupMembershipsInput,
  SessionRecord,
  SuspendUserAndRevokeSessionsInput,
  UpdateAuthUserProfileInput,
  UpdateAuthUserResult,
  UpdateAuthUserStatusInput,
  UpsertAuthGroupMembershipInput,
  UpsertAuthUserIdentityInput,
  UserIdentityRecord,
  UserRecord,
  UserStatus,
} from "./auth"
export { AuthStorageError } from "./auth"
export type { StorageTransactionErrorCode, StorageTransactionErrorOptions } from "./errors"
export {
  isStorageSerializationFailure,
  ObjectStorageError,
  StorageTransactionError,
} from "./errors"
export type {
  CreateFileUploadSessionInput,
  FileUploadSession,
  FileUploadSessionStore,
  FileUploadStatus,
  FileUploadStrategy,
} from "./file-upload-sessions"
export { FileUploadSessionError } from "./file-upload-sessions"
export type {
  LinkDirection,
  ObjectLinkRow,
  ObjectQueryCapabilities,
  ObjectQueryCapabilityMap,
  ObjectRow,
  ObjectStorage,
  QueryObjectsInput,
  QueryObjectsResult,
} from "./objects/types"
export type {
  FinishPipelineRunInput,
  FinishPipelineStepRunInput,
  ListPipelineRunSpansInput,
  ListPipelineRunsInput,
  ListPipelineRunsResult,
  ListPipelineStepRunsInput,
  ListPipelineStepRunsResult,
  PipelineRunFailureCode,
  PipelineRunRecord,
  PipelineRunStatus,
  PipelineRunStorage,
  PipelineStepRunRecord,
  PipelineStepRunStatus,
  QueuePipelineRunInput,
  StartPipelineStepRunInput,
} from "./pipeline-runs"
export { PipelineRunError } from "./pipeline-runs"
export type {
  AdvanceProjectionTelemetryCheckpointInput,
  ClaimedProjectionRun,
  FinishProjectionRunInput,
  LinkProjectionRunRecord,
  LinkProjectionTarget,
  ListProjectionRunSpansInput,
  ListProjectionRunsInput,
  ListProjectionRunsResult,
  ListTelemetryWritersInput,
  LockProjectionRunForMaterializationInput,
  LockProjectionRunForMaterializationOptions,
  ObjectProjectionRunRecord,
  ObjectProjectionTarget,
  ProjectionKind,
  ProjectionRunClaim,
  ProjectionRunFailureCode,
  ProjectionRunProgress,
  ProjectionRunRecord,
  ProjectionRunStatus,
  ProjectionRunStorage,
  ProjectionTarget,
  ProjectionTelemetryCheckpoint,
  TelemetryProjectionRunRecord,
  UpdateProjectionRunInput,
} from "./projection-runs"
export { PROJECTION_RUN_FAILURE_CODES, ProjectionRunError } from "./projection-runs"
export type {
  CreateShareGrantInput,
  GetShareGrantByIdInput,
  ListShareGrantsInput,
  ListShareGrantsResult,
  RevokeShareGrantInput,
  ShareAuthoritySnapshot,
  ShareAuthoritySnapshotV1,
  ShareGrantRecord,
  ShareGrantStorage,
  ShareGrantStorageErrorCode,
} from "./share-grants"
export { ShareGrantStorageError } from "./share-grants"
export type {
  CreateShareSessionInput,
  GetShareSessionByIdInput,
  RenewShareSessionIfValidInput,
  RevokeShareSessionInput,
  ShareSessionRecord,
  ShareSessionStorage,
  ShareSessionStorageErrorCode,
} from "./share-sessions"
export { ShareSessionStorageError } from "./share-sessions"
export type {
  FinishSyncRunInput,
  ListSyncRunSpansInput,
  ListSyncRunsInput,
  ListSyncRunsResult,
  PrepareSyncRunCommitInput,
  QueueSyncRunInput,
  SyncRunFailureCode,
  SyncRunMode,
  SyncRunRecord,
  SyncRunStatus,
  SyncRunStorage,
} from "./sync-runs"
export { SyncRunError } from "./sync-runs"
export type {
  TimeseriesHistoryBatchInput,
  TimeseriesHistoryBatchResult,
  TimeseriesHistorySeriesInput,
  TimeseriesPoint,
  TimeseriesStorage,
} from "./timeseries/types"
export type {
  FinishWebhookRunInput,
  FinishWebhookRunStatus,
  GetWebhookRunByDeliveryInput,
  ListWebhookRunSpansInput,
  ListWebhookRunsInput,
  ListWebhookRunsResult,
  RenewWebhookRunInput,
  RestartWebhookRunInput,
  StartWebhookRunInput,
  WebhookRunExecution,
  WebhookRunFailureCode,
  WebhookRunRecord,
  WebhookRunStatus,
  WebhookRunStorage,
} from "./webhook-runs"
export { WEBHOOK_RUN_FAILURE_CODES, WebhookRunError } from "./webhook-runs"
export type { WatchWorkInput, WorkTopic, WorkWakeups, WorkWatch } from "./work-wakeups"
export type {
  CancelLostWorkflowRunInput,
  CancelledWorkflowRun,
  CancelWorkflowAgentNodeRunInput,
  CancelWorkflowRunInput,
  ClaimNextWorkflowRunInput,
  CreateWorkflowAgentNodeRunInput,
  FinishWorkflowAgentNodeRunInput,
  FinishWorkflowNodeRunInput,
  FinishWorkflowRunInput,
  HandBackWorkflowAgentNodeRunInput,
  ListDueWorkflowRunsInput,
  ListLostWorkflowRunsInput,
  ListWorkflowAgentNodeRunsInput,
  ListWorkflowAgentNodeRunsResult,
  ListWorkflowNodeRunsInput,
  ListWorkflowNodeRunsResult,
  ListWorkflowRunSpansInput,
  ListWorkflowRunsInput,
  ListWorkflowRunsResult,
  LostWorkflowRunRecord,
  ParkedWorkflowRun,
  ParkWorkflowRunInput,
  QueueWorkflowRunInput,
  RecordWorkflowRunDefinitionInput,
  RecordWorkflowRunJoinInput,
  RegisterWorkflowDefinitionsInput,
  RenewWorkflowAgentNodeRunInput,
  ResumedWorkflowRun,
  ResumeWorkflowRunInput,
  StartWorkflowNodeRunInput,
  WakeWorkflowRunInput,
  WokenWorkflowRun,
  WorkflowAgentNodeRunExecution,
  WorkflowAgentNodeRunRecord,
  WorkflowAgentNodeRunStatus,
  WorkflowAgentNodeRunStorage,
  WorkflowConcurrencyKeyInput,
  WorkflowContractShape,
  WorkflowDefinitionRecord,
  WorkflowDefinitionRef,
  WorkflowDefinitionStorage,
  WorkflowFieldShape,
  WorkflowIOSnapshot,
  WorkflowNodeRunRecord,
  WorkflowNodeRunStatus,
  WorkflowNodeRunStorage,
  WorkflowNodeRunType,
  WorkflowNodeShape,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunJoinRecord,
  WorkflowRunJoinStorage,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowRunStorage,
  WorkflowRunWait,
  WorkflowSchemaShape,
  WorkflowShape,
  WorkflowWaitReason,
} from "./workflow-runs"
export { WORKFLOW_RUN_FAILURE_CODES, WorkflowRunError } from "./workflow-runs"

import type { Branches } from "../provider-branches"
import type { ProviderScope } from "../provider-scope"
import type { WorkWakeups } from "./work-wakeups"

export interface StorageTransactionOptions {
  /**
   * `readCommitted` asks for it explicitly, for a transaction whose correctness rests on a lock it
   * takes rather than on a snapshot: under `default`, the database's own level applies. Providers
   * that run one write transaction at a time ignore it.
   */
  readonly isolation?: "default" | "readCommitted" | "serializable"
  /**
   * The transaction reads and writes a few rows by id, which nothing holds for long. A provider that
   * makes transactions take turns lets it through, so what starts with it is not held up by the
   * edits of others. If a lock does hold it up for seconds, it fails as `storage.unavailable`,
   * having written nothing.
   */
  readonly short?: boolean
}

export interface Storage {
  /**
   * `"process"` when no other process can read these rows. Work waits in them, so production roles
   * refuse to start on such a storage: a worker there would claim only what its own process wrote.
   * A storage that leaves it out is taken to reach every process that opens it.
   */
  readonly scope?: ProviderScope
  /**
   * How many operations this provider runs side by side in this process; further ones wait their
   * turn. Workers size the runs they start at once from it. A provider that leaves it out is taken
   * to run one at a time.
   */
  readonly maxConcurrentOperations?: number
  objects: ObjectStorage
  timeseries: TimeseriesStorage
  ontology: OntologyStorage
  executions: ExecutionStorage
  auth?: AuthStorage
  agents?: AgentStorage
  artifacts?: ArtifactStorage
  aiUsage?: AiUsageStorage
  aiCosts?: AiCostStorage
  aiLimits?: AiLimitStorage
  actionRuns?: ActionRunStorage
  syncRuns?: SyncRunStorage
  pipelineRuns?: PipelineRunStorage
  projectionRuns?: ProjectionRunStorage
  workflowRuns?: WorkflowRunStorage
  webhookRuns?: WebhookRunStorage
  shareGrants?: ShareGrantStorage
  shareSessions?: ShareSessionStorage
  fileUploadSessions?: FileUploadSessionStore
  datasetIngest?: DatasetIngestStorage
  fileDownloadGrants?: FileDownloadGrantStorage
  /** The branches that run next to production, hosted by a branch worker. */
  hostedBranches?: HostedBranchStorage
  maintenanceHeartbeats?: MaintenanceHeartbeatStorage
  lakeRetentionRuns?: LakeRetentionRunStorage
  /** What happened in the project, written with the change that caused it. */
  readonly events: EventLogStorage
  /** What the project's runs logged. */
  readonly logs: LogStorage
  /** Work that belongs to no run, claimed and leased as runs are. */
  jobs: JobStorage
  /** Wakes idle workers when there is work to claim. Without it, they look every second. */
  readonly wakeups?: WorkWakeups
  connectorConnections?: ConnectorConnectionStorage
  activity?: ActivityStorage

  /** Branches of this storage: production's data at one moment, in this storage's own place. */
  readonly branches?: Branches<Storage>

  /** Lightweight reachability probe. It must not open a write transaction or run migrations. */
  ping(): Promise<void>

  /**
   * Runs every capability exposed on `tx` on one atomic transaction/connection. If the callback
   * throws, writes performed through any of those capabilities must roll back together.
   */
  transaction<T>(
    run: (tx: StorageTransaction) => Promise<T> | T,
    options?: StorageTransactionOptions
  ): Promise<T>

  /**
   * Release external resources (connections, pools, file handles).
   *
   * Optional: a provider that owns none omits it. Hosts must close storage
   * *after* whatever reads it: the event subscriptions and the workers stop first.
   */
  close?(): void | Promise<void>
}

/**
 * A storage inside one of its transactions. It writes the event log, and cannot read it. Log lines
 * are written beside transactions, never in one.
 */
export interface StorageTransaction extends Omit<Storage, "events" | "logs"> {
  readonly events: EventLogTransaction
}
