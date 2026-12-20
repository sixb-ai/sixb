import { AsyncLocalStorage } from "node:async_hooks"
import type { Branches } from "../../provider-branches"
import type { ProviderScope } from "../../provider-scope"
import { InMemoryActionRunStorage } from "../action-runs"
import { type ActivityStorage, InMemoryActivityStorage } from "../activity"
import { type AgentStorage, InMemoryAgentStorage } from "../agents"
import { type AiAccountingAttribution, type AiCostStorage, InMemoryAiCostStorage } from "../ai-cost"
import { directModelCallAttribution } from "../ai-cost/attribution"
import { type AiLimitStorage, InMemoryAiLimitStorage } from "../ai-limits"
import { type AiUsageStorage, InMemoryAiUsageStorage } from "../ai-usage"
import { type ArtifactStorage, InMemoryArtifactStorage } from "../artifacts"
import { type AuthStorage, InMemoryAuthStorage } from "../auth"
import { type HostedBranchStorage, InMemoryHostedBranchStorage } from "../branches"
import {
  type ConnectorConnectionStorage,
  InMemoryConnectorConnectionStorage,
} from "../connector-connections"
import { type DatasetIngestStorage, InMemoryDatasetIngestStorage } from "../dataset-ingest"
import { StorageTransactionError } from "../errors"
import { type EventLogStorage, InMemoryEventLogStorage } from "../events"
import { inMemoryEventLogTransaction } from "../events/in-memory"
import { InMemoryExecutionStorage } from "../executions/in-memory"
import type { ExecutionStorage } from "../executions/types"
import {
  type FileDownloadGrantStorage,
  InMemoryFileDownloadGrantStorage,
} from "../file-download-grants"
import { type FileUploadSessionStore, InMemoryFileUploadSessions } from "../file-upload-sessions"
import { InMemoryJobStorage, type JobStorage } from "../jobs"
import {
  InMemoryLakeRetentionRunStorage,
  type LakeRetentionRunStorage,
} from "../lake-retention-runs"
import {
  InMemoryMaintenanceHeartbeatStorage,
  type MaintenanceHeartbeatStorage,
} from "../maintenance-heartbeats"
import type { ObjectStorage } from "../objects"
import { InMemoryObjectStorage } from "../objects/in-memory"
import type { OntologyStorage } from "../ontology"
import { InMemoryOntologyStorage } from "../ontology/in-memory"
import { ProviderMaterializationTransactionLifecycle } from "../ontology/provider"
import {
  createAgentOperationScope,
  createAuthOperationScope,
  createEventLogOperationScope,
  createJoinableRunOperationScope,
  createObjectOperationScope,
  createOntologyOperationScope,
  createOperationScopedFacade,
  createStorageOperationScope,
  createWorkflowRunOperationScope,
} from "../operation-scope"
import { InMemoryPipelineRunStorage, type PipelineRunStorage } from "../pipeline-runs"
import { InMemoryProjectionRunStorage } from "../projection-runs"
import { InMemoryLogStorage, type LogStorage } from "../run-logs"
import { InMemoryShareGrantStorage, type ShareGrantStorage } from "../share-grants"
import { InMemoryShareSessionStorage, type ShareSessionStorage } from "../share-sessions"
import { InMemorySyncRunStorage, type SyncRunStorage } from "../sync-runs"
import type { TimeseriesStorage } from "../timeseries"
import { InMemoryTimeseriesStorage } from "../timeseries/store"
import { createTransactionStorageProxy, throwNestedStorageTransaction } from "../transaction"
import type { Storage, StorageTransaction, StorageTransactionOptions } from "../types"
import { InMemoryWebhookRunStorage, type WebhookRunStorage } from "../webhook-runs"
import { announceReadyWork, InProcessWakeups, type WorkWakeups } from "../work-wakeups"
import { InMemoryWorkflowRunStorage, type WorkflowRunStorage } from "../workflow-runs"
import {
  branchCopyExecution,
  branchSnapshot,
  committedProjects,
  InMemoryStorageBranches,
  newCopyExecutionId,
} from "./branches"
import { registerInMemoryStorageTestingAdapter } from "./testing"

/**
 * In-memory {@link Storage} used for dev and tests.
 *
 * Every top-level storage call ("root operation") serializes against a single promise-chain lock
 * unless a transaction is already active, which is what gives {@link InMemoryStorage.transaction}
 * snapshot/rollback atomicity. The provider owns one operation scope and applies it to every async
 * root capability. Transaction calls reuse the already-active scope and therefore never reacquire
 * its non-reentrant lock.
 */
export interface InMemoryStorageOptions {
  readonly connectorConnections?: {
    /** Storage-authoritative clock override for deterministic development and tests. */
    readonly now?: () => Date
  }
}

export class InMemoryStorage implements Storage {
  readonly scope: ProviderScope = "process"
  readonly objects: ObjectStorage
  readonly timeseries: TimeseriesStorage
  readonly ontology: OntologyStorage
  private readonly objectStorage = new InMemoryObjectStorage()
  private readonly timeseriesStorage = new InMemoryTimeseriesStorage()
  private readonly ontologyStorage: InMemoryOntologyStorage
  private readonly authStorage = new InMemoryAuthStorage()
  private readonly shareGrantStorage = new InMemoryShareGrantStorage()
  private readonly shareSessionStorage = new InMemoryShareSessionStorage(this.shareGrantStorage)
  private readonly executionStorage: InMemoryExecutionStorage = new InMemoryExecutionStorage(
    this.authStorage,
    {
      shareSessions: this.shareSessionStorage,
      workflowRuns: () => this.workflowRunStorage,
    }
  )
  private readonly agentStorage = new InMemoryAgentStorage(this.executionStorage)
  private readonly artifactStorage = new InMemoryArtifactStorage(this.agentStorage)
  private readonly aiUsageStorage = new InMemoryAiUsageStorage(this.executionStorage)
  private readonly aiCostStorage = new InMemoryAiCostStorage(this.aiUsageStorage, {
    resolve: (input) => this.resolveAiAccountingAttribution(input),
    requester: async (input) => {
      const execution = await this.executionStorage.getById({
        projectId: input.projectId,
        id: input.executionId,
      })
      const by = execution?.requestedBy
      return by?.type === "user" || by?.type === "serviceAccount"
        ? { type: by.type, id: by.id }
        : undefined
    },
    resolveGroup: async (input) => {
      const attribution = await this.resolveAiAccountingAttribution(input)
      if (attribution?.kind !== "subagent") return { executionId: input.executionId, attribution }
      const parent = await this.agentStorage.runs.getById({
        projectId: input.projectId,
        id: attribution.parentRunId,
      })
      if (!parent) throw new Error("[Sixb] Subagent accounting parent is missing.")
      return {
        executionId: parent.executionId,
        attribution: await this.resolveAiAccountingAttribution({
          ...input,
          executionId: parent.executionId,
        }),
      }
    },
  })
  private readonly aiLimitStorage = new InMemoryAiLimitStorage({
    resolveExecution: ({ projectId, executionId }) =>
      this.executionStorage.getById({ projectId, id: executionId }),
    resolveUsageRecord: ({ projectId, usageRecordId }) =>
      this.aiUsageStorage.getRecord(projectId, usageRecordId),
    resolveCostRecord: ({ projectId, usageRecordId }) =>
      this.aiCostStorage.getRecord(projectId, usageRecordId),
    listUsageRecords: ({ projectId }) => this.aiUsageStorage.listRecords(projectId),
  })
  private readonly actionRunStorage = new InMemoryActionRunStorage(this.executionStorage)
  private readonly syncRunStorage = new InMemorySyncRunStorage(this.executionStorage)
  private readonly pipelineRunStorage = new InMemoryPipelineRunStorage(this.executionStorage)
  private readonly projectionRunStorage = new InMemoryProjectionRunStorage({
    executions: this.executionStorage,
  })
  private readonly workflowRunStorage: InMemoryWorkflowRunStorage = new InMemoryWorkflowRunStorage(
    this.executionStorage
  )
  private readonly webhookRunStorage = new InMemoryWebhookRunStorage(this.executionStorage)
  private readonly fileUploadSessionStorage = new InMemoryFileUploadSessions()
  private readonly datasetIngestStorage = new InMemoryDatasetIngestStorage()
  private readonly fileDownloadGrantStorage = new InMemoryFileDownloadGrantStorage()
  private readonly branchStorage = new InMemoryHostedBranchStorage()
  private readonly maintenanceHeartbeatStorage = new InMemoryMaintenanceHeartbeatStorage()
  private readonly lakeRetentionRunStorage = new InMemoryLakeRetentionRunStorage()
  private readonly eventLog = new InMemoryEventLogStorage()
  private readonly jobStorage = new InMemoryJobStorage()
  private readonly connectorConnectionStorage: InMemoryConnectorConnectionStorage
  private readonly activityStorage = new InMemoryActivityStorage()
  readonly auth: AuthStorage
  readonly executions: ExecutionStorage
  readonly agents: AgentStorage
  readonly artifacts: ArtifactStorage
  readonly aiUsage: AiUsageStorage
  readonly aiCosts: AiCostStorage
  readonly aiLimits: AiLimitStorage
  readonly actionRuns: InMemoryActionRunStorage
  readonly syncRuns: SyncRunStorage
  readonly pipelineRuns: PipelineRunStorage
  readonly projectionRuns: InMemoryProjectionRunStorage
  readonly workflowRuns: WorkflowRunStorage
  readonly webhookRuns: WebhookRunStorage
  readonly shareGrants: ShareGrantStorage
  readonly shareSessions: ShareSessionStorage
  readonly fileUploadSessions: FileUploadSessionStore
  readonly datasetIngest: DatasetIngestStorage
  readonly fileDownloadGrants: FileDownloadGrantStorage
  readonly hostedBranches: HostedBranchStorage
  readonly maintenanceHeartbeats: MaintenanceHeartbeatStorage
  readonly lakeRetentionRuns: LakeRetentionRunStorage
  readonly events: EventLogStorage
  readonly logs: LogStorage
  readonly jobs: JobStorage
  private readonly ownWakeups = new InProcessWakeups()
  readonly wakeups: WorkWakeups = this.ownWakeups
  readonly connectorConnections: ConnectorConnectionStorage
  readonly activity: ActivityStorage

  /**
   * Production's data at one moment, each branch a storage of its own; see `./branches`. A branch's
   * storage has none: branches are created from production only.
   */
  get branches(): Branches<InMemoryStorage> | undefined {
    return this.#branches
  }

  #branches: Branches<InMemoryStorage> | undefined
  readonly #options: InMemoryStorageOptions

  constructor(options: InMemoryStorageOptions = {}) {
    this.#options = options
    this.#branches = new InMemoryStorageBranches(() => this.branchCopy())
    this.connectorConnectionStorage = new InMemoryConnectorConnectionStorage(
      options.connectorConnections
    )
    announceReadyWork(
      {
        syncRuns: this.syncRunStorage,
        pipelineRuns: this.pipelineRunStorage,
        projectionRuns: this.projectionRunStorage,
        workflowRuns: this.workflowRunStorage,
        agents: this.agentStorage,
        events: this.eventLog,
        jobs: this.jobStorage,
      },
      this.ownWakeups
    )

    const scope = createStorageOperationScope(
      (run) => this.withStorageOperation(run),
      () => this.assertRootOperationAvailable()
    )
    this.objects = createObjectOperationScope(this.objectStorage, scope)
    this.timeseries = createOperationScopedFacade(this.timeseriesStorage, scope)
    this.logs = createOperationScopedFacade(new InMemoryLogStorage(), scope)
    this.auth = createAuthOperationScope(this.authStorage, scope)
    this.executions = createOperationScopedFacade(this.executionStorage, scope)
    this.agents = createAgentOperationScope(this.agentStorage, scope)
    this.artifacts = createOperationScopedFacade(this.artifactStorage, scope)
    this.aiUsage = createOperationScopedFacade(this.aiUsageStorage, scope)
    this.aiCosts = createOperationScopedFacade(this.aiCostStorage, scope)
    this.aiLimits = createOperationScopedFacade(this.aiLimitStorage, scope)
    this.actionRuns = createOperationScopedFacade(this.actionRunStorage, scope)
    this.syncRuns = createJoinableRunOperationScope(this.syncRunStorage, scope)
    this.pipelineRuns = createJoinableRunOperationScope(this.pipelineRunStorage, scope)
    this.projectionRuns = createOperationScopedFacade(this.projectionRunStorage, scope)
    this.workflowRuns = createWorkflowRunOperationScope(this.workflowRunStorage, scope)
    this.webhookRuns = createOperationScopedFacade(this.webhookRunStorage, scope)
    this.shareGrants = createOperationScopedFacade(this.shareGrantStorage, scope)
    this.shareSessions = createOperationScopedFacade(this.shareSessionStorage, scope)
    this.fileUploadSessions = createOperationScopedFacade(this.fileUploadSessionStorage, scope)
    this.datasetIngest = createOperationScopedFacade(this.datasetIngestStorage, scope)
    this.fileDownloadGrants = createOperationScopedFacade(this.fileDownloadGrantStorage, scope)
    this.hostedBranches = createOperationScopedFacade(this.branchStorage, scope)
    this.maintenanceHeartbeats = createOperationScopedFacade(
      this.maintenanceHeartbeatStorage,
      scope
    )
    this.lakeRetentionRuns = createOperationScopedFacade(this.lakeRetentionRunStorage, scope)
    this.events = createEventLogOperationScope(this.eventLog, scope)
    this.jobs = createOperationScopedFacade(this.jobStorage, scope)
    this.connectorConnections = createOperationScopedFacade(this.connectorConnectionStorage, scope)
    this.activity = createOperationScopedFacade(this.activityStorage, scope)
    this.ontologyStorage = new InMemoryOntologyStorage(this.objectStorage, this.timeseriesStorage, {
      runRootOperation: async (run) => run(),
      getTransactionToken: () => this.getActiveTransactionToken(),
      getMaterializationLifecycle: () => this.getActiveMaterializationLifecycle(),
      readExecution: (projectId, executionId) =>
        this.executionStorage.getById({ projectId, id: executionId }),
      events: inMemoryEventLogTransaction(this.eventLog),
    })
    this.ontology = createOntologyOperationScope(this.ontologyStorage, scope)
    this.ontologyStorage.registerTestingAlias(this.ontology)
    registerInMemoryStorageTestingAdapter(this, { snapshot: () => this.snapshot() })
  }

  private async resolveAiAccountingAttribution(input: {
    readonly projectId: string
    readonly executionId: string
  }): Promise<AiAccountingAttribution | undefined> {
    const execution = await this.executionStorage.getById({
      projectId: input.projectId,
      id: input.executionId,
    })
    if (!execution) return undefined
    if (execution.executor.type !== "agent") {
      const executor = execution.executor
      return directModelCallAttribution(
        executor.type === "primitive" ? executor.kind : executor.type,
        executor.type === "request"
          ? executor.requestId
          : executor.type === "primitive"
            ? executor.runId
            : null,
        execution.authorizationRef.type === "trustedPrimitive"
          ? execution.authorizationRef.primitive.id
          : null
      )
    }
    const directRun = await this.agentStorage.runs.getById({
      projectId: input.projectId,
      id: execution.executor.runId,
    })
    if (directRun?.kind === "conversation") {
      return {
        kind: "agent",
        agentRunId: directRun.id,
        threadId: directRun.threadId,
      }
    }
    if (directRun?.kind === "subagent") {
      return {
        kind: "subagent",
        subagentRunId: directRun.id,
        parentRunId: directRun.parentRunId,
      }
    }
    const agentRun = await this.workflowRunStorage.agentNodes.getByNodeRunId({
      projectId: input.projectId,
      nodeRunId: execution.executor.runId,
    })
    if (!agentRun) return undefined
    const node = await this.workflowRunStorage.nodes.getById({
      projectId: input.projectId,
      id: agentRun.nodeRunId,
    })
    if (!node) return undefined
    return {
      kind: "workflowAgent",
      agentStepId: node.nodeId,
      nodeRunId: agentRun.nodeRunId,
      workflowId: node.workflowId,
      workflowRunId: node.workflowRunId,
    }
  }

  /**
   * A storage holding what a branch keeps of this one's data, taken under its lock: later writes
   * to either never reach the other.
   */
  private async branchCopy(): Promise<InMemoryStorage> {
    const branch = new InMemoryStorage(this.#options)
    branch.#branches = undefined

    const executionId = newCopyExecutionId()
    const production = await this.withStorageOperation(() => this.snapshot())
    branch.restore(branchSnapshot(production, branch.snapshot(), executionId))

    for (const projectId of committedProjects(production)) {
      await branch.executions.create(branchCopyExecution(projectId, executionId))
    }
    return branch
  }

  private readonly transactionScope = new AsyncLocalStorage<object>()
  private readonly activeTransactionTokens = new WeakSet<object>()
  private readonly materializationLifecycles = new WeakMap<
    object,
    ProviderMaterializationTransactionLifecycle
  >()
  private transactionTail: Promise<void> = Promise.resolve()

  async ping(): Promise<void> {
    await this.withStorageOperation(() => undefined)
  }

  /**
   * Run `run` against a transactional view of this storage.
   *
   * Atomicity is achieved by snapshotting every store before the callback and restoring that
   * snapshot if it throws. The snapshot is a full structural clone of the in-memory dataset, so
   * its cost scales with total dataset size rather than changeset size. That is acceptable for the
   * dev/test role of {@link InMemoryStorage} but is the reason it is not intended for large
   * datasets under heavy transactional load — the SQL providers use real database transactions.
   *
   * The `isolation` option is intentionally ignored: the promise-chain lock serializes
   * transactions one at a time, which is at least as strong as `serializable`.
   */
  async transaction<T>(
    run: (tx: StorageTransaction) => Promise<T> | T,
    _options: StorageTransactionOptions = {}
  ): Promise<T> {
    const inheritedTransactionToken = this.transactionScope.getStore()
    if (inheritedTransactionToken && this.activeTransactionTokens.has(inheritedTransactionToken)) {
      throwNestedStorageTransaction()
    }

    const transact = async () => {
      const snapshot = this.snapshot()
      let active = true
      const tx = createTransactionStorageProxy(this.createTransactionStorage(), () => active)
      const transactionToken = {}
      const materializationLifecycle = new ProviderMaterializationTransactionLifecycle()
      this.activeTransactionTokens.add(transactionToken)
      this.materializationLifecycles.set(transactionToken, materializationLifecycle)

      try {
        const result = await this.transactionScope.run(transactionToken, async () => {
          try {
            return await run(tx)
          } finally {
            await this.aiLimitStorage.settleOperations()
          }
        })
        materializationLifecycle.assertCommittable()
        return result
      } catch (error) {
        // A failed rollback leaves the store in an unknown state. Surface that explicitly instead
        // of letting the restore error silently replace (mask) the original transaction error.
        try {
          this.restore(snapshot)
        } catch (restoreError) {
          throw new StorageTransactionError(
            `[Sixb] In-memory storage failed to roll back after a transaction error; state may be inconsistent. Original transaction error: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: restoreError }
          )
        }
        throw error
      } finally {
        this.ontologyStorage.completeTransaction(transactionToken)
        materializationLifecycle.deactivate()
        this.activeTransactionTokens.delete(transactionToken)
        active = false
      }
    }

    return this.withTransactionLock(() => this.ownWakeups.afterCommit(transact))
  }

  private async withStorageOperation<T>(run: () => Promise<T> | T): Promise<T> {
    this.assertRootOperationAvailable()
    return this.withTransactionLock(async () => run())
  }

  private assertRootOperationAvailable(): void {
    if (!this.getActiveTransactionToken()) return
    throw new StorageTransactionError(
      "[Sixb] Root storage cannot be used inside a transaction callback; use the provided tx storage."
    )
  }

  private getActiveTransactionToken(): object | null {
    const token = this.transactionScope.getStore()
    return token && this.activeTransactionTokens.has(token) ? token : null
  }

  private getActiveMaterializationLifecycle(): ProviderMaterializationTransactionLifecycle | null {
    const token = this.getActiveTransactionToken()
    return token ? (this.materializationLifecycles.get(token) ?? null) : null
  }

  private async withTransactionLock<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.transactionTail
    let release!: () => void
    this.transactionTail = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous
    try {
      return await run()
    } finally {
      release()
    }
  }

  private createTransactionStorage(): StorageTransaction {
    return {
      objects: this.objectStorage,
      timeseries: this.timeseriesStorage,
      ontology: this.ontologyStorage,
      auth: this.authStorage,
      executions: this.executionStorage,
      agents: this.agentStorage,
      artifacts: this.artifactStorage,
      aiUsage: this.aiUsageStorage,
      aiCosts: this.aiCostStorage,
      aiLimits: this.aiLimitStorage,
      actionRuns: this.actionRunStorage,
      syncRuns: this.syncRunStorage,
      pipelineRuns: this.pipelineRunStorage,
      projectionRuns: this.projectionRunStorage,
      workflowRuns: this.workflowRunStorage,
      webhookRuns: this.webhookRunStorage,
      shareGrants: this.shareGrantStorage,
      shareSessions: this.shareSessionStorage,
      fileUploadSessions: this.fileUploadSessionStorage,
      datasetIngest: this.datasetIngestStorage,
      fileDownloadGrants: this.fileDownloadGrantStorage,
      hostedBranches: this.branchStorage,
      maintenanceHeartbeats: this.maintenanceHeartbeatStorage,
      lakeRetentionRuns: this.lakeRetentionRunStorage,
      events: inMemoryEventLogTransaction(this.eventLog),
      jobs: this.jobStorage,
      connectorConnections: this.connectorConnectionStorage,
      activity: this.activityStorage,
      ping: async () => undefined,
      transaction: async <T>(): Promise<T> => {
        throwNestedStorageTransaction()
      },
    }
  }

  private snapshot(): InMemoryStorageSnapshot {
    return {
      objects: this.objectStorage.snapshot(),
      timeseries: this.timeseriesStorage.snapshot(),
      ontology: this.ontologyStorage.snapshot(),
      auth: this.authStorage.snapshot(),
      executions: this.executionStorage.snapshot(),
      agents: this.agentStorage.snapshot(),
      artifacts: this.artifactStorage.snapshot(),
      aiUsage: this.aiUsageStorage.snapshot(),
      aiCosts: this.aiCostStorage.snapshot(),
      aiLimits: this.aiLimitStorage.snapshot(),
      actionRuns: this.actionRunStorage.snapshot(),
      syncRuns: this.syncRunStorage.snapshot(),
      pipelineRuns: this.pipelineRunStorage.snapshot(),
      projectionRuns: this.projectionRunStorage.snapshot(),
      workflowRuns: this.workflowRunStorage.snapshot(),
      webhookRuns: this.webhookRunStorage.snapshot(),
      shareGrants: this.shareGrantStorage.snapshot(),
      shareSessions: this.shareSessionStorage.snapshot(),
      fileUploadSessions: this.fileUploadSessionStorage.snapshot(),
      datasetIngest: this.datasetIngestStorage.snapshot(),
      fileDownloadGrants: this.fileDownloadGrantStorage.snapshot(),
      hostedBranches: this.branchStorage.snapshot(),
      maintenanceHeartbeats: this.maintenanceHeartbeatStorage.snapshot(),
      lakeRetentionRuns: this.lakeRetentionRunStorage.snapshot(),
      events: this.eventLog.snapshot(),
      jobs: this.jobStorage.snapshot(),
      connectorConnections: this.connectorConnectionStorage.snapshot(),
      activity: this.activityStorage.snapshot(),
    }
  }

  private restore(snapshot: InMemoryStorageSnapshot): void {
    this.objectStorage.restore(snapshot.objects)
    this.timeseriesStorage.restore(snapshot.timeseries)
    this.ontologyStorage.restore(snapshot.ontology)
    this.authStorage.restore(snapshot.auth)
    this.executionStorage.restore(snapshot.executions)
    this.agentStorage.restore(snapshot.agents)
    this.artifactStorage.restore(snapshot.artifacts)
    this.aiUsageStorage.restore(snapshot.aiUsage)
    this.aiCostStorage.restore(snapshot.aiCosts)
    this.aiLimitStorage.restore(snapshot.aiLimits)
    this.actionRunStorage.restore(snapshot.actionRuns)
    this.syncRunStorage.restore(snapshot.syncRuns)
    this.pipelineRunStorage.restore(snapshot.pipelineRuns)
    this.projectionRunStorage.restore(snapshot.projectionRuns)
    this.workflowRunStorage.restore(snapshot.workflowRuns)
    this.webhookRunStorage.restore(snapshot.webhookRuns)
    this.shareGrantStorage.restore(snapshot.shareGrants)
    this.shareSessionStorage.restore(snapshot.shareSessions)
    this.fileUploadSessionStorage.restore(snapshot.fileUploadSessions)
    this.datasetIngestStorage.restore(snapshot.datasetIngest)
    this.fileDownloadGrantStorage.restore(snapshot.fileDownloadGrants)
    this.branchStorage.restore(snapshot.hostedBranches)
    this.maintenanceHeartbeatStorage.restore(snapshot.maintenanceHeartbeats)
    this.lakeRetentionRunStorage.restore(snapshot.lakeRetentionRuns)
    this.eventLog.restore(snapshot.events)
    this.jobStorage.restore(snapshot.jobs)
    this.connectorConnectionStorage.restore(snapshot.connectorConnections)
    this.activityStorage.restore(snapshot.activity)
  }
}

export interface InMemoryStorageSnapshot {
  readonly objects: ReturnType<InMemoryObjectStorage["snapshot"]>
  readonly timeseries: ReturnType<InMemoryTimeseriesStorage["snapshot"]>
  readonly ontology: ReturnType<InMemoryOntologyStorage["snapshot"]>
  readonly auth: ReturnType<InMemoryAuthStorage["snapshot"]>
  readonly executions: ReturnType<InMemoryExecutionStorage["snapshot"]>
  readonly agents: ReturnType<InMemoryAgentStorage["snapshot"]>
  readonly artifacts: ReturnType<InMemoryArtifactStorage["snapshot"]>
  readonly aiUsage: ReturnType<InMemoryAiUsageStorage["snapshot"]>
  readonly aiCosts: ReturnType<InMemoryAiCostStorage["snapshot"]>
  readonly aiLimits: ReturnType<InMemoryAiLimitStorage["snapshot"]>
  readonly actionRuns: ReturnType<InMemoryActionRunStorage["snapshot"]>
  readonly syncRuns: ReturnType<InMemorySyncRunStorage["snapshot"]>
  readonly pipelineRuns: ReturnType<InMemoryPipelineRunStorage["snapshot"]>
  readonly projectionRuns: ReturnType<InMemoryProjectionRunStorage["snapshot"]>
  readonly workflowRuns: ReturnType<InMemoryWorkflowRunStorage["snapshot"]>
  readonly webhookRuns: ReturnType<InMemoryWebhookRunStorage["snapshot"]>
  readonly shareGrants: ReturnType<InMemoryShareGrantStorage["snapshot"]>
  readonly shareSessions: ReturnType<InMemoryShareSessionStorage["snapshot"]>
  readonly fileUploadSessions: ReturnType<InMemoryFileUploadSessions["snapshot"]>
  readonly datasetIngest: ReturnType<InMemoryDatasetIngestStorage["snapshot"]>
  readonly fileDownloadGrants: ReturnType<InMemoryFileDownloadGrantStorage["snapshot"]>
  readonly hostedBranches: ReturnType<InMemoryHostedBranchStorage["snapshot"]>
  readonly maintenanceHeartbeats: ReturnType<InMemoryMaintenanceHeartbeatStorage["snapshot"]>
  readonly lakeRetentionRuns: ReturnType<InMemoryLakeRetentionRunStorage["snapshot"]>
  readonly events: ReturnType<InMemoryEventLogStorage["snapshot"]>
  readonly jobs: ReturnType<InMemoryJobStorage["snapshot"]>
  readonly connectorConnections: ReturnType<InMemoryConnectorConnectionStorage["snapshot"]>
  readonly activity: ReturnType<InMemoryActivityStorage["snapshot"]>
}
