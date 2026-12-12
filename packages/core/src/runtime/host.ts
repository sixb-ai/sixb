/**
 * SixbHost is the configured composition root.
 *
 * It owns providers, registered definitions, and process lifecycle. Domain operations live on a
 * {@link Sixb} SDK bound to one execution through {@link SixbHost.withScope}.
 */

import { resolve } from "node:path"
import { ActionRunExecutor, registerActionRunExecutor } from "../actions/run/executor"
import type { ActionDefinition } from "../actions/types"
import { type ActivityOptions, ActivityService } from "../activity/service"
import type { AgentDefinitionsInput, AgentToolDefinition } from "../agents"
import {
  createAgentApprovalExecutor,
  registerAgentApprovalExecutor,
} from "../agents/approval-executor"
import { createAgentTurnIndexing, registerAgentTurnIndexing } from "../agents/turn-vectors/indexing"
import { createMediaTranscriber, registerMediaTranscriber } from "../artifacts/media/transcriber"
import {
  AuthRuntime,
  AuthRuntimeError,
  isMagicLinkAuthStrategy,
  isOidcAuthStrategy,
  type SixbAuthConfig,
} from "../auth"
import type { BlobStorage } from "../blob-storage"
import {
  branchTransportId,
  namespaceBroker,
  namespaceQueues,
  resolveHostBranch,
  type SixbBranch,
} from "../branch-mode"
import { productionStorageOf } from "../branch-mode/production"
import { BRANCH_HANDOVER_STRATEGY_ID } from "../branches/handover"
import { branchesUnavailable, branchSandboxUnavailable } from "../branches/hosting"
import { captureProjectSource, type ProjectSource } from "../branches/source"
import type { Broker } from "../broker"
import { canonicalTimeZone } from "../calendar"
import {
  registerConnectorConnectionCallbackProcess,
  registerSandboxConnectionTokenAccess,
} from "../connectors/connections/capability"
import {
  type ConnectorCredentialProtector,
  createConnectorCredentialProtectorFromKey,
} from "../connectors/credentials"
import { assertPersonalConnectionRequester } from "../connectors/execution"
import { ConnectorService } from "../connectors/service"
import {
  type ConnectorConnectionOptions,
  type ConnectorDefinition,
  isOAuthConnectorDefinition,
} from "../connectors/types"
import {
  createDatasetIngestRuntime,
  type DatasetIngestRuntime,
  registerDatasetIngestRuntime,
} from "../datasets/ingest-flush"
import type { DatasetDefinition } from "../datasets/types"
import { attachSixbErrorReporter, shareSixbErrorReporter } from "../error-reporting/capability"
import type { ErrorReporter } from "../error-reporting/reporter"
import {
  reportEventDeliveryFailure,
  reportMaintenancePassFailure,
} from "../error-reporting/reports"
import type { SixbErrorHandler } from "../error-reporting/types"
import {
  createDomainEventService,
  type DomainEventLog,
  type DomainEventService,
  type EventsAppendInput,
  OntologyOutboxDispatcher,
} from "../events"
import {
  captureExecutionScope,
  resolveExecutionScopeAuthorization,
} from "../execution/authorization"
import { createAuthorizedObjectReader } from "../execution/authorized-object-reader"
import type { ExecutionScope } from "../execution/types"
import type { LakeStorage } from "../lake-storage"
import type { LoggerProvider } from "../logging"
import { LoggingService, type ObservabilityOptions } from "../logging/service"
import type {
  OntologyMaintenanceHandle,
  OntologyMaintenanceOptions,
  OntologyOperationalStatus,
  SixbReadiness,
} from "../maintenance"
import { storageHeartbeat } from "../maintenance/heartbeat"
import {
  getLakeRetentionRuntime,
  type LakeMaintenanceOptions,
  LakeRetention,
  registerLakeRetentionRuntime,
} from "../maintenance/lake-retention"
import { type MaintenanceFailure, MaintenanceLoop, type MaintenancePass } from "../maintenance/loop"
import { OntologyMaintenance } from "../maintenance/ontology-maintenance"
import { cronPass } from "../maintenance/passes/cron-pass"
import { directoryPass } from "../maintenance/passes/directory-pass"
import { lakeRetentionPass } from "../maintenance/passes/lake-retention-pass"
import { ontologyPass } from "../maintenance/passes/ontology-pass"
import { createOntologyMaterializer, type OntologyMaterializerContract } from "../materializer"
import type { MigrationDefinition } from "../migrations"
import type { ModelCatalogInput } from "../models"
import { bindEmbeddingModels } from "../models/execution/embedding"
import { bindRerankingModels } from "../models/execution/reranking"
import { ModelExecutionSession } from "../models/execution/session"
import { createVectorIndexingRuntime } from "../objects/vectors/indexing"
import { VectorIndexingDispatcher } from "../objects/vectors/indexing-dispatch"
import { registerVectorIndexingRuntime } from "../objects/vectors/indexing-runtime"
import type { PipelineDefinition } from "../pipelines/types"
import { registerProjectionRegistry } from "../projections/internal"
import type { ProjectionDefinition } from "../projections/types"
import type { Queues } from "../queues"
import type { SandboxFactory } from "../sandboxes"
import {
  createSandboxDefinition,
  type InferSandboxParams,
  type SandboxDefinition,
  sandboxCredentialIssue,
} from "../sandboxes/configuration"
import { SandboxError } from "../sandboxes/errors"
import type { ScheduleDefinition } from "../schedules"
import { isSyncRun, runsStartedBy } from "../schedules/execution"
import type {
  GroupDefinition,
  MarkingDefinition,
  MembershipPolicyDefinition,
  RoleDefinition,
  SecurityDefinitionCatalog,
} from "../security"
import { type AppliedMarkings, createAppliedMarkings } from "../security/applied-markings"
import { registerAppliedMarkings } from "../security/applied-markings-host"
import {
  createDatasetVersionMarkings,
  type DatasetVersionMarkings,
  registerDatasetVersionMarkings,
} from "../security/dataset-version-markings"
import { assertViewConditionsReadable } from "../security/view-conditions"
import type { ParamsConfig } from "../shared/params/types"
import type { ShareDefinition } from "../shares"
import type { Storage } from "../storage"
import type { SyncDefinition } from "../syncs"
import { createSyncConnections, registerSyncConnections } from "../syncs/connections"
import type { RegisteredWebhook } from "../webhooks"
import { WebhookRegistry, WebhookValidationError } from "../webhooks"
import type { WorkflowDefinition } from "../workflows"
import type { DefinitionFolderIndex, SixbDefinitions } from "./definitions"
import { RuntimeError } from "./errors"
import { canonicalLocale, DEFAULT_PROJECT_LOCALE, DEFAULT_PROJECT_TIME_ZONE } from "./locale"
import {
  createOntologyMutationRuntime,
  registerOntologyMutationRuntime,
} from "./ontology-mutations"
import { getApiPublicOrigin } from "./public-origin"
import { resolveDefinitions } from "./resolve-definitions"
import { createBoundSixb, type Sixb, type SixbDependencies } from "./sixb"
import { StorageReadiness } from "./storage-readiness"
import type { OntologySource, SixbHostContext, SixbRuntimeContext } from "./types"

export interface SixbHostOptions<in out TParams extends ParamsConfig = ParamsConfig> {
  id?: string
  /** BCP 47 language of the project. Defaults to `"en"`. */
  locale?: string
  /** IANA time zone of the project. Defaults to `"UTC"`. */
  timeZone?: string
  ontology: readonly OntologySource[]
  broker: Broker
  storage: Storage
  lakeStorage: LakeStorage
  /** Automatic retention of replaced dataset versions and their files. On by default. */
  lakeMaintenance?: LakeMaintenanceOptions
  blobStorage: BlobStorage
  queues: Queues
  sandboxes?: SandboxFactory<TParams>
  /** Optional process-level output provider. Omit for broker-only logging. */
  logger?: LoggerProvider
  /** Broker capture controls, independent from the output provider. */
  observability?: ObservabilityOptions
  /** Records visits and page views in the project's app. Off by default. */
  activity?: ActivityOptions
  /** Observes runtime failures without changing their outcome. */
  onError?: SixbErrorHandler
  /** Recovery and retention settings. The runtime constructor never starts maintenance timers. */
  ontologyMaintenance?: OntologyMaintenanceOptions
  projectRoot?: string
  actions?: readonly ActionDefinition[]
  datasets?: readonly DatasetDefinition[]
  /** Connector definitions registered with this host. */
  connectors?: readonly ConnectorDefinition[]
  /** Persistent connector connection settings. Required for OAuth with durable storage. */
  connectorConnections?: ConnectorConnectionOptions
  schedules?: readonly ScheduleDefinition[]
  syncs?: readonly SyncDefinition[]
  pipelines?: readonly PipelineDefinition[]
  projections?: readonly ProjectionDefinition[]
  workflows?: readonly WorkflowDefinition[]
  models?: ModelCatalogInput
  /** Project tools available to Agent runtimes. */
  tools?: readonly AgentToolDefinition[]
  /** The project files the Agent reads. createSixb() discovers them. */
  agent?: AgentDefinitionsInput
  markings?: readonly MarkingDefinition[]
  groups?: readonly GroupDefinition[]
  roles?: readonly RoleDefinition[]
  membershipPolicies?: readonly MembershipPolicyDefinition[]
  shares?: readonly ShareDefinition[]
  migrations?: readonly MigrationDefinition[]
  /** The folder each definition sits in below its directory. createSixb() discovers them. */
  definitionFolders?: DefinitionFolderIndex
  auth?: SixbAuthConfig
  /** Where the project's code lives, so production can run its git branches. */
  source?: ProjectSource
}

// Invariant by declaration, like `SixbHostOptions`: left to measurement, TypeScript probes `TParams`
// through the whole bound SDK and overflows (TS2589) on code as ordinary as a function typed to
// return `SixbHost` that returns `new SixbHost(options)`.
export class SixbHost<in out TParams extends ParamsConfig = ParamsConfig> {
  readonly projectId: string
  /**
   * The branch this runtime runs as, set by whatever starts the branch, or `null`.
   * On a branch, core refuses what would reach outside it: see `branch-mode/README.md`.
   */
  readonly branch: SixbBranch | null
  /** Canonical BCP 47 language of the project. */
  readonly locale: string
  /** Canonical IANA time zone of the project. */
  readonly timeZone: string
  private readonly webhookRegistry: WebhookRegistry
  private readonly hostContext: SixbHostContext
  private readonly committedFacts: OntologyOutboxDispatcher
  private readonly vectorIndexing?: VectorIndexingDispatcher
  private readonly eventService: DomainEventService
  private readonly ontologyMaintenance: OntologyMaintenance
  private readonly onMaintenanceFailure: (error: unknown, failure: MaintenanceFailure) => void
  private readonly storageReadiness: StorageReadiness
  private readonly connectorService: ConnectorService
  private readonly connectorDefinitions: readonly ConnectorDefinition[]
  private readonly credentialProtector: ConnectorCredentialProtector | undefined
  /** On a branch handed production's storage, once a real writeback first reached for it. */
  private productionConnectors: ConnectorService | undefined
  private readonly materializer: OntologyMaterializerContract
  private readonly datasetVersionMarkings: DatasetVersionMarkings
  private readonly datasetIngest: DatasetIngestRuntime
  private readonly appliedMarkings: AppliedMarkings
  readonly sandboxDefinition?: SandboxDefinition
  readonly definitions: SixbDefinitions
  readonly broker: Broker
  readonly events: DomainEventLog
  readonly logging: LoggingService
  readonly activity: ActivityService
  readonly storage: Storage
  readonly lakeStorage: LakeStorage
  readonly blobStorage: BlobStorage
  readonly queues: Queues
  readonly sandboxes?: Pick<
    SandboxFactory,
    | "create"
    | "resume"
    | "destroy"
    | "stop"
    | "sharesHost"
    | "runsBranches"
    | "forwardsRequestCredentials"
    | "servesOnLoopback"
  >
  /**
   * The variables the sandbox recipe sets, by name. Its provider gives them to every sandbox it
   * makes, so a hosted branch refuses a recipe that sets any.
   */
  readonly sandboxRecipeEnv: readonly string[]
  readonly projectRoot: string
  /** Where the project's code lives, or null when the project named no repository. */
  readonly source: ProjectSource | null
  private readonly cron: MaintenancePass
  private readonly errorReporter: ErrorReporter
  /** What every execution in this process runs on once it has bound a script; see `withScope`. */
  private scriptProcess: { readonly context: SixbHostContext; readonly enqueues: boolean } | null =
    null
  readonly auth: AuthRuntime

  constructor(options: SixbHostOptions<TParams>) {
    // The host says whether this process runs as a branch, as it says NODE_ENV, before core loads,
    // and a host on a branch runs only on providers opened on it (see `resolveHostBranch`). First
    // thing, so no provider is used and every report below already knows.
    this.branch = resolveHostBranch(options)
    const errorReporter = attachSixbErrorReporter(this, options.onError, this.branch)
    this.errorReporter = errorReporter
    this.projectId = options.id ?? "default"
    this.locale = resolveProjectLocale(options.locale)
    this.timeZone = resolveProjectTimeZone(options.timeZone)
    const transportId = this.branch && branchTransportId(this.projectId, this.branch)
    this.broker = transportId ? namespaceBroker(options.broker, transportId) : options.broker
    this.eventService = createDomainEventService({
      projectId: this.projectId,
      broker: this.broker,
      errorReporter,
    })
    this.events = this.eventService
    this.logging = new LoggingService({
      projectId: this.projectId,
      broker: this.broker,
      logger: options.logger,
      observability: options.observability?.logs,
    })
    this.storage = options.storage
    this.activity = new ActivityService(this.projectId, this.storage.activity, options.activity)
    this.storageReadiness = new StorageReadiness(this.storage)
    this.lakeStorage = options.lakeStorage
    this.blobStorage = options.blobStorage
    this.queues = transportId
      ? namespaceQueues(options.queues, this.projectId, transportId)
      : options.queues
    this.sandboxes = options.sandboxes
    this.sandboxRecipeEnv = Object.keys(options.sandboxes?.configuration?.env ?? {})
    this.projectRoot = resolve(options.projectRoot ?? process.cwd())
    this.source =
      options.source === undefined
        ? null
        : captureProjectSource(options.source, authCookieDomain(options.auth))

    const definitions = resolveDefinitions(options)
    assertViewConditionsReadable({
      projectId: this.projectId,
      conditions: definitions.security.listViewConditions(),
      objectStorage: this.storage.objects,
      getSubTypes: (objectTypeId) => definitions.ontology.listSubTypes(objectTypeId),
    })
    this.definitions = definitions
    this.sandboxDefinition =
      options.sandboxes?.configuration === undefined
        ? undefined
        : createSandboxDefinition(options.sandboxes.configuration, definitions.ontology)
    assertSandboxCredentials(options.sandboxes)
    registerProjectionRegistry(this, definitions.projections)

    this.datasetVersionMarkings = createDatasetVersionMarkings({
      datasets: definitions.datasets,
      lakeStorage: this.lakeStorage,
    })
    registerDatasetVersionMarkings(this, this.datasetVersionMarkings)

    this.appliedMarkings = createAppliedMarkings({
      projectId: this.projectId,
      ontology: definitions.ontology,
      projections: definitions.projections,
      revisionOf: (projectionId) =>
        definitions.projections.resolveDispatch(projectionId).projectionRevision,
      pipelines: definitions.pipelines.list(),
      versionMarkings: this.datasetVersionMarkings,
      lakeStorage: this.lakeStorage,
      sources: this.storage.ontology.sources,
    })
    registerAppliedMarkings(this, this.appliedMarkings)

    this.auth = new AuthRuntime({
      projectId: this.projectId,
      storage: this.storage,
      security: definitions.security,
      config: options.auth,
      events: this.eventService,
      branch: this.branch,
      onUserSuspended: (userId) => this.connectorService.revokeUserConnections(userId),
    })
    validateAuthStrategySecurityReferences(this.auth.getStrategy(), definitions.security)
    const connectors = definitions.connectors.list()
    const hasOAuthConnectors = connectors.some(isOAuthConnectorDefinition)
    const credentialProtector =
      hasOAuthConnectors && options.connectorConnections?.encryptionKey !== undefined
        ? createConnectorCredentialProtectorFromKey(options.connectorConnections.encryptionKey)
        : undefined
    this.connectorDefinitions = connectors
    this.credentialProtector = credentialProtector
    this.connectorService = new ConnectorService(this.projectId, connectors, {
      storage: this.storage,
      credentialProtector,
      events: this.eventService,
      branch: this.branch,
    })
    if (this.connectorService.connectionProcess) {
      registerConnectorConnectionCallbackProcess(
        this,
        this.connectorService.connectionProcess.callbackProcess
      )
      registerSyncConnections(this, createSyncConnections(this.connectorService))
    }
    registerSandboxConnectionTokenAccess(this, ({ connector, selector, requestedBy }) => {
      assertPersonalConnectionRequester(connector, requestedBy, selector)
      return this.connectorService.createConnectionTokenSource(connector, selector)
    })
    assertWebhookRunStorage(connectors, this.storage)
    this.webhookRegistry = new WebhookRegistry({ connectors })

    this.materializer = createOntologyMaterializer({
      projectId: this.projectId,
      ontology: definitions.ontology,
      projections: definitions.projections,
      storage: this.storage,
    })
    this.committedFacts = new OntologyOutboxDispatcher({
      projectId: this.projectId,
      storage: this.storage,
      events: this.eventService,
      onDeliveryFailure: (error, failure) =>
        reportEventDeliveryFailure(errorReporter, error, {
          projectId: this.projectId,
          ...failure,
        }),
    })
    const vectorIndexing = this.storage.ontology.vectorIndexing
    if (
      vectorIndexing &&
      definitions.ontology
        .listObjectTypes()
        .some((type) => Object.keys(type.search?.vectors ?? {}).length > 0)
    ) {
      this.vectorIndexing = new VectorIndexingDispatcher(
        this.projectId,
        vectorIndexing,
        this.queues.vectorIndexing
      )
    }
    this.onMaintenanceFailure = (error, failure) =>
      reportMaintenancePassFailure(errorReporter, error, { projectId: this.projectId, ...failure })
    this.ontologyMaintenance = new OntologyMaintenance({
      projectId: this.projectId,
      storage: this.storage,
      dispatcher: this.committedFacts,
      vectorIndexing: this.vectorIndexing,
      blobStorage: this.blobStorage,
      options: options.ontologyMaintenance,
      onError: this.onMaintenanceFailure,
    })

    this.hostContext = {
      embeddingModels: definitions.models?.embedding,
      rerankingModels: definitions.models?.reranking,
      projectId: this.projectId,
      branch: this.branch,
      broker: this.broker,
      ontology: definitions.ontology,
      actionRegistry: definitions.actions,
      events: this.eventService,
      storage: this.storage,
      queues: this.queues,
    }
    registerProjectionRegistry(this.hostContext, definitions.projections)
    shareSixbErrorReporter(this, this.hostContext)
    // Bound SDKs run requested Actions through the context; the host drains them on shutdown.
    const executor = new ActionRunExecutor(this)
    registerActionRunExecutor(this, executor)
    registerActionRunExecutor(this.hostContext, executor)
    // Deciding on a held Agent call runs it under another execution than the decider's.
    const approvals = createAgentApprovalExecutor(this)
    registerAgentApprovalExecutor(this, approvals)
    registerAgentApprovalExecutor(this.hostContext, approvals)
    registerVectorIndexingRuntime(
      this,
      createVectorIndexingRuntime(this.hostContext, this.materializer)
    )
    // The render worker transcribes the media it derives through this, on the project's budget.
    registerMediaTranscriber(this, createMediaTranscriber(this.hostContext, definitions.models))

    // The agent worker keeps each conversation's turn vectors current through it.
    registerAgentTurnIndexing(this, createAgentTurnIndexing(this.hostContext))

    const lakeRetention = new LakeRetention({
      projectId: this.projectId,
      options: options.lakeMaintenance,
      lakeStorage: this.lakeStorage,
      storage: this.storage,
      sources: this.storage.ontology.sources,
      datasetCount: definitions.datasets.list().length,
    })
    registerLakeRetentionRuntime(this, lakeRetention)

    // `ingest` stores changes in the inbox; a worker writes them to the lake through this.
    this.datasetIngest = createDatasetIngestRuntime({
      projectId: this.projectId,
      inbox: this.storage.datasetIngest,
      lakeStorage: this.lakeStorage,
      blobStorage: this.blobStorage,
      events: this.eventService,
      queue: this.queues.lake,
      datasets: definitions.datasets,
      reporter: this,
    })
    registerDatasetIngestRuntime(this, this.datasetIngest)

    this.cron = cronPass({
      schedules: definitions.schedules.list(),
      events: this.eventService,
      timeZone: this.timeZone,
    })
  }

  /** Bind an existing opaque scope. This method never creates or escalates authority. */
  withScope(scope: ExecutionScope): Sixb<InferSandboxParams<TParams>> {
    const capturedScope = captureExecutionScope(scope)
    const authorization = resolveExecutionScopeAuthorization(this.projectId, capturedScope)
    if (authorization.type === "unrestricted" && authorization.ref.type === "kernel") {
      throw new Error("[Sixb] Kernel authority cannot be bound to the domain SDK.")
    }

    if (capturedScope.execution.executor.type === "script") this.enterScriptProcess()
    const hostContext = this.scriptProcess?.context ?? this.hostContext
    const enqueues = this.scriptProcess?.enqueues ?? true

    const modelExecution = new ModelExecutionSession(
      { ...hostContext, runtimeAuthorization: capturedScope.authorization },
      capturedScope.execution
    )
    const embeddingModels = bindEmbeddingModels(this.hostContext.embeddingModels, modelExecution)
    const rerankingModels = bindRerankingModels(this.hostContext.rerankingModels, modelExecution)
    const objectReader = createAuthorizedObjectReader({
      scope: capturedScope,
      ontology: this.hostContext.ontology,
      objectStorage: this.storage.objects,
      embeddingModels,
      rerankingModels,
      appliedMarkings: this.appliedMarkings,
      users: this.storage.auth?.users,
    })

    const runtime: SixbRuntimeContext = {
      ...hostContext,
      embeddingModels,
      rerankingModels,
      modelExecution,
      runtimeAuthorization: capturedScope.authorization,
      objectReader,
      ...(authorization.type === "principal" ? { authorization: authorization.context } : {}),
    }
    registerOntologyMutationRuntime(
      runtime,
      createOntologyMutationRuntime({
        materializer: this.materializer.withScope(capturedScope),
        notifyCommittedFacts: () => {
          this.committedFacts.notify()
          // Pending indexing waits for the instance's maintenance pass to dispatch it.
          if (enqueues) this.vectorIndexing?.notify()
        },
        // A projection this process applies is visible to its next read.
        onProjectionApplied: () => this.appliedMarkings.invalidate(),
      })
    )
    return createBoundSixb<InferSandboxParams<TParams>>(
      runtime,
      this.sixbDependencies(),
      capturedScope.execution
    )
  }

  /**
   * A script runs in a process of its own, beside the project's running instance, and everything
   * this process runs from now on, such as an action the script applies, is the script's doing.
   *
   * With a process-scoped broker, the instance holds the subscribers: ontology changes stay in the
   * outbox for it to publish, and appending any other event is refused rather than delivered to
   * nobody. With process-scoped queues, nothing here would ever claim a job, so enqueueing is
   * refused.
   */
  private enterScriptProcess(): void {
    if (this.scriptProcess) return
    const publishes = this.broker.scope !== "process"
    const enqueues = this.queues.scope !== "process"
    if (!publishes) this.committedFacts.relinquish()
    this.scriptProcess = {
      enqueues,
      context: {
        ...this.hostContext,
        ...(publishes
          ? {}
          : { events: refuseScriptEvents(this.eventService, this.projectId, this.errorReporter) }),
        ...(enqueues ? {} : { queues: refuseScriptEnqueues(this.queues) }),
      },
    }
  }

  get id(): string {
    return this.projectId
  }

  /** All webhook endpoints registered through connector adapters. */
  listWebhooks(): readonly RegisteredWebhook[] {
    return this.webhookRegistry.list()
  }

  /** Lookup a registered connector webhook by connector id and webhook id. */
  getWebhookById(connectorId: string, webhookId: string): RegisteredWebhook | null {
    return this.webhookRegistry.getById(connectorId, webhookId)
  }

  /**
   * Run the project's upkeep on one loop: ontology maintenance, cron schedules, lake retention, the
   * auth strategy's directory check, and `passes`. The orchestrator is what hosts it.
   *
   * A branch runs no cron schedule and no directory check: nothing on it starts on its own clock
   * or suspends people. `sixb schedules run <id>` runs one now. Its lake's retention runs, on the
   * branch's own versions and files: it never deletes production's.
   */
  startMaintenance(passes: readonly MaintenancePass[]): OntologyMaintenanceHandle {
    if (this.branch) announceBranchMaintenance(this.branch, this.definitions)

    const loop = new MaintenanceLoop({
      passes: [
        ontologyPass(this.ontologyMaintenance),
        ...(this.branch ? [] : [this.cron]),
        ...this.lakeRetentionPasses(),
        ...this.directoryPasses(),
        ...passes,
      ],
      heartbeat: storageHeartbeat(this.projectId, "orchestrator", this.storage),
      onError: this.onMaintenanceFailure,
    })
    loop.start()

    return { stop: () => loop.stop() }
  }

  private directoryPasses(): readonly MaintenancePass[] {
    const intervalMs = this.auth.directoryIntervalMs
    if (intervalMs === undefined || this.branch) return []

    return [
      directoryPass({ intervalMs, checkDirectory: (signal) => this.auth.checkDirectory(signal) }),
    ]
  }

  private lakeRetentionPasses(): readonly MaintenancePass[] {
    const retention = getLakeRetentionRuntime(this)
    if (!retention.automatic) return []

    return [
      lakeRetentionPass({
        projectId: this.projectId,
        cleanupEveryMs: retention.settings.cleanupEveryMs,
        queue: this.queues.lake,
        status: () => retention.status(),
      }),
    ]
  }

  /**
   * Start ontology maintenance alone, for an embedded runtime with no orchestrator. `createSixbServer`
   * calls it unless told not to.
   */
  startOntologyMaintenance(): Promise<OntologyMaintenanceHandle> {
    return this.ontologyMaintenance.start()
  }

  getOntologyOperationalStatus(): Promise<OntologyOperationalStatus> {
    return this.ontologyMaintenance.getOperationalStatus()
  }

  /** Start the schema check behind `checkReadiness()`, so the first probe need not wait for it. */
  prepareReadiness(): void {
    this.storageReadiness.startSchemaValidation()
  }

  async checkReadiness(): Promise<SixbReadiness> {
    return this.storageReadiness.check()
  }

  /** Flush and close the configured process logger provider. */
  async closeLogger(): Promise<void> {
    await this.logging.close()
  }

  /** Disconnect every lazily created connector client, production's included on a branch. */
  async closeConnectors(): Promise<void> {
    await this.connectorService.close()

    const production = this.productionConnectors
    this.productionConnectors = undefined
    await production?.close()
  }

  /**
   * On a branch, close production's storage, which createSixb() opened the branch from. Last of
   * all: closing it closes every storage it opened, the branch's own among them.
   */
  async closeProductionStorage(): Promise<void> {
    await productionStorageOf(this)?.close?.()
  }

  /**
   * On a branch handed production's storage, production's connectors: the ones a writeback its
   * request runs for real (`simulate: false`) calls through. They change no connection, and
   * announce nothing. The branch's own connector code refreshes an expired token, under
   * production's lease; a refresh it cannot complete fails the branch's run alone (`borrowed`).
   */
  private reachProductionConnectors(): ConnectorService | undefined {
    if (!this.branch) return undefined
    const storage = productionStorageOf(this)
    if (!storage) return undefined

    this.productionConnectors ??= new ConnectorService(this.projectId, this.connectorDefinitions, {
      storage,
      credentialProtector: this.credentialProtector,
      branch: null,
      borrowed: true,
    })
    return this.productionConnectors
  }

  /** Close blob-provider resources owned by this host. */
  async closeBlobs(): Promise<void> {
    await this.blobStorage.close?.()
  }

  /** Close the runtime broker provider if it owns external resources. */
  async closeBroker(): Promise<void> {
    await this.committedFacts.stop()
    await this.vectorIndexing?.stop()
    await this.ontologyMaintenance.stop()
    await this.broker.close?.()
  }

  private sixbDependencies(): SixbDependencies {
    return {
      definitions: this.definitions,
      sandbox: this.sandboxDefinition && {
        definition: this.sandboxDefinition,
        supportsPersistence: typeof this.sandboxes?.resume === "function",
      },
      rendersInSandboxes: this.sandboxes !== undefined,
      logging: this.logging,
      activity: this.activity,
      connectorService: this.connectorService,
      productionConnectorService: () => this.reachProductionConnectors(),
      members: this.auth,
      ...(this.connectorService.connectionProcess === undefined
        ? {}
        : { connectorConnections: this.connectorService.connectionProcess }),
      blobStorage: this.blobStorage,
      apiPublicOrigin: () => getApiPublicOrigin(this),
      source: this.source,
      branchesUnavailable: () => branchesUnavailable(this),
      branchSandboxUnavailable: () => branchSandboxUnavailable(this),
      signsInThroughProduction: this.auth.getStrategy()?.id === BRANCH_HANDOVER_STRATEGY_ID,
      lakeStorage: this.lakeStorage,
      datasetVersionMarkings: this.datasetVersionMarkings,
      datasetIngest: this.datasetIngest,
    }
  }
}

/**
 * Ontology-agnostic host view for infrastructure that only composes providers and execution
 * boundaries. Authoring code should retain {@link SixbHost}'s inferred ontology parameter; CLI,
 * server, and worker infrastructure deliberately do not depend on it.
 */
export type SixbHostView = Omit<SixbHost, "withScope"> & {
  withScope(scope: ExecutionScope): object
}

/**
 * A branch starts no cron schedule on its own clock. Say so once, with how to run one, rather than
 * leave a schedule that never fires to be found by surprise. One that starts a sync is left out:
 * syncs do not run on a branch, so running it now is refused.
 */
function announceBranchMaintenance(branch: SixbBranch, definitions: SixbDefinitions): void {
  const runnable = definitions.schedules
    .list()
    .filter((schedule) => schedule.trigger.type === "cron")
    .filter((schedule) => !runsStartedBy(definitions, schedule.id).some(isSyncRun))
  if (runnable.length === 0) return

  console.info(
    `[Sixb] Branch "${branch.name}": cron schedules do not run on their own clock on a branch ` +
      `(${runnable.map((schedule) => `'${schedule.id}'`).join(", ")}). Run one now with ` +
      "`sixb schedules run <id> --api-url <this branch's API>`; event schedules run as in production."
  )
}

function resolveProjectLocale(locale: unknown): string {
  if (locale === undefined) return DEFAULT_PROJECT_LOCALE
  const canonical = canonicalLocale(locale)
  if (canonical === undefined) {
    throw new RuntimeError(
      `[Sixb] 'locale' must be a BCP 47 language tag such as "fr-FR"; received ${JSON.stringify(locale)}.`
    )
  }
  return canonical
}

function resolveProjectTimeZone(timeZone: unknown): string {
  if (timeZone === undefined) return DEFAULT_PROJECT_TIME_ZONE
  const canonical = canonicalTimeZone(timeZone)
  if (canonical === undefined) {
    throw new RuntimeError(
      `[Sixb] 'timeZone' must be an IANA time zone such as "Europe/Paris"; received ${JSON.stringify(timeZone)}.`
    )
  }
  return canonical
}

function validateAuthStrategySecurityReferences(
  strategy: ReturnType<AuthRuntime["getStrategy"]>,
  security: SecurityDefinitionCatalog
): void {
  if (!isMagicLinkAuthStrategy(strategy) && !isOidcAuthStrategy(strategy)) {
    return
  }

  for (const groupId of strategy.bootstrapGroupIds ?? []) {
    if (!security.getGroupById(groupId)) {
      throw new AuthRuntimeError(
        "invalid_auth_config",
        `[Sixb] Auth bootstrapGroups references unknown group '${groupId}'. Add it to 'security/groups/' or pass it to createSixb({ groups }).`
      )
    }
  }
}

function assertWebhookRunStorage(
  connectors: readonly ConnectorDefinition[],
  storage: Storage
): void {
  if (storage.webhookRuns !== undefined) {
    return
  }

  for (const connector of connectors) {
    const webhooks = connector.adapter.webhooks
    if (Array.isArray(webhooks) && webhooks.length > 0) {
      throw new WebhookValidationError(
        "[Sixb] Webhooks require storage.webhookRuns to be configured."
      )
    }
  }
}

/** Reject a factory an agent cannot run in: a run checks what `resolve` returns. */
function assertSandboxCredentials<TParams extends ParamsConfig>(
  sandboxes: SandboxFactory<TParams> | undefined
): void {
  if (!sandboxes) return

  const issue = sandboxCredentialIssue({
    supportsRequestCredentials: sandboxes.supportsRequestCredentials,
    auth: sandboxes.configuration?.auth,
    source: sandboxes.configuration?.source,
  })
  if (issue) throw new SandboxError(`[Sixb] ${issue}`)
}

const QUEUE_LANES = [
  "vectorIndexing",
  "turnIndexing",
  "lake",
  "syncRuns",
  "pipelines",
  "projections",
  "workflows",
  "agents",
] as const satisfies readonly Exclude<keyof Queues, "scope" | "health" | "close">[]

/** The event log with appends refused, for a script whose broker nobody else here listens to. */
function refuseScriptEvents(
  events: DomainEventService,
  projectId: string,
  errorReporter: ErrorReporter
): DomainEventService {
  const refusal = () =>
    new Error(
      "[Sixb] A script cannot append events on this project's broker: it only works inside one " +
        "process. Append them from the app or the API, or configure a shared broker."
    )
  return delegate(events, (property) => {
    if (property === "append") {
      return async (): Promise<never> => {
        throw refusal()
      }
    }
    if (property === "emit") {
      // `emit` never rejects: the work behind it already succeeded, so the loss is reported.
      return async (input: EventsAppendInput): Promise<void> => {
        reportEventDeliveryFailure(errorReporter, refusal(), {
          projectId,
          eventTypes: input.events.map((event) => event.type),
        })
      }
    }
    return undefined
  })
}

/** The project's queues with every `enqueue` refused, for a script that cannot reach their workers. */
function refuseScriptEnqueues(queues: Queues): Queues {
  const refused = async (): Promise<never> => {
    throw new Error(
      "[Sixb] A script cannot start work on this project's queues: they only work inside one " +
        "process. Start it from the app or the API, or configure shared queues."
    )
  }
  const lanes = new Map<PropertyKey, unknown>(
    QUEUE_LANES.map((lane) => [
      lane,
      delegate(queues[lane], (property) => (property === "enqueue" ? refused : undefined)),
    ])
  )
  return delegate(queues, (property) => lanes.get(property))
}

/** `target`, with the members `override` returns replaced and every other method bound to it. */
function delegate<T extends object>(target: T, override: (property: PropertyKey) => unknown): T {
  return new Proxy(target, {
    get(object, property) {
      const replaced = override(property)
      if (replaced !== undefined) return replaced
      const value: unknown = Reflect.get(object, property, object)
      return typeof value === "function" ? value.bind(object) : value
    },
  })
}

/** Production's `cookieDomain`, which a branch preview domain must stay out of. */
function authCookieDomain(config: SixbAuthConfig | undefined): string | undefined {
  return config && "strategy" in config ? config.cookies?.cookieDomain : undefined
}
