import { randomUUID } from "node:crypto"
import { isSixbError } from "../../errors/internal"
import type {
  AuthUserStore,
  ConnectorConnectionRecord,
  ConnectorConnectionStorage,
  PutConnectorConnectionResult,
  Storage,
} from "../../storage"
import {
  type ConnectorCredentialProtector,
  createEphemeralConnectorCredentialProtector,
} from "../credentials"
import {
  createConnectorCodedError,
  isConnectorStorageError,
  providerBoundaryError,
  providerFailureCode,
  storageBoundaryError,
} from "../errors"
import type {
  ConnectorClient,
  ConnectorConnectionSelector,
  ConnectorDefinition,
  ConnectorTokenSource,
  OAuthConnectorAdapter,
} from "../types"
import {
  connectorConnectionOwners,
  isOAuthConnectorDefinition,
  sameConnectorConnectionOwner,
} from "../types"
import {
  assertConnectorConnectionCommandAccess,
  assertConnectorConnectionSelectorAccess,
  canSeeConnectorConnection,
} from "./access"
import {
  assertConnectorAuthorizationActor,
  DefaultConnectorAuthorizationLifecycle,
} from "./authorizations"
import {
  type ConnectorConnectionCommandActor,
  requireConnectorConnectionCommandActor,
} from "./command-context"
import type {
  AddConnectorConnectionInput,
  CompleteConnectorAuthorizationInput,
  CompleteConnectorAuthorizationResult,
  CompleteConnectorConnectionRunInput,
  CompleteConnectorConnectionRunResult,
  ConnectorConnectionCallbackProcess,
  ConnectorConnectionCommandContext,
  ConnectorConnectionProcess,
  ConnectorConnectionRunView,
  ConnectorConnectionView,
  RevokeConnectorAuthorizationResult,
  SelectConnectorAccountInput,
  SelectConnectorConnectionRunAccountInput,
  StartConnectorAuthorizationInput,
  StartConnectorAuthorizationResult,
  StartConnectorConnectionRunInput,
  StartConnectorConnectionRunResult,
} from "./contracts"
import { connectorAuthorizationStatusError } from "./credential-mutations"
import {
  connectedEvents,
  connectorConnectionWrites,
  disconnectedEvents,
  type WriteConnectorConnections,
} from "./events"
import { runBoundedConnectorProviderOperation } from "./provider-operation"
import { ConnectorAuthorizationRequestHandler } from "./request"
import { ConnectorConnectionRunService } from "./runs"
import { withConnectorStorageBoundary } from "./storage-boundary"
import { nonblank, positiveDuration } from "./validation"
import { assertConnectorConnectionSelector, connectorConnectionView } from "./views"

const DEFAULT_ATTEMPT_TTL_MS = 10 * 60_000
const DEFAULT_SELECTION_TTL_MS = 15 * 60_000
const DEFAULT_CREDENTIAL_MUTATION_LEASE_MS = 30_000
const DEFAULT_PROVIDER_OPERATION_TIMEOUT_MS = 2 * 60_000
const DEFAULT_REFRESH_SKEW_MS = 60_000

export interface ConnectorConnectionServiceOptions {
  readonly storage?: Storage
  readonly credentialProtector?: ConnectorCredentialProtector
  readonly authorizationAttemptTtlMs?: number
  /** @deprecated Selection no longer expires; retained for legacy storage metadata only. */
  readonly accountSelectionTtlMs?: number
  readonly credentialMutationLeaseMs?: number
  readonly providerOperationTimeoutMs?: number
  readonly connectionRunProcessingTtlMs?: number
  readonly refreshSkewMs?: number
  readonly now?: () => Date
}

/** Process-owned composition of connector connection lookup and OAuth lifecycle state. */
export class ConnectorConnectionService implements ConnectorConnectionProcess {
  private readonly definitionsById: ReadonlyMap<string, ConnectorDefinition>
  private abortController = new AbortController()
  private readonly connectionStorage: ConnectorConnectionStorage
  private readonly users?: AuthUserStore
  private readonly providerOperationTimeoutMs: number
  private readonly authorizations: DefaultConnectorAuthorizationLifecycle
  private readonly requests: ConnectorAuthorizationRequestHandler
  private readonly runs: ConnectorConnectionRunService
  private readonly write: WriteConnectorConnections
  readonly callbackProcess: ConnectorConnectionCallbackProcess

  constructor(
    private readonly projectId: string,
    definitions: readonly ConnectorDefinition[],
    options: ConnectorConnectionServiceOptions = {}
  ) {
    this.definitionsById = new Map(definitions.map((definition) => [definition.id, definition]))
    const storage = requireConnectionStorage(options.storage)
    this.connectionStorage = storage.connectorConnections
    this.users = storage.root.auth?.users
    const credentialProtector = credentialProtectorFor(storage.connectorConnections, options)
    const resolveDefinition = (connectorId: string) => this.requireOAuthDefinition(connectorId)
    const hostSignal = () => this.abortController.signal
    const now = options.now ?? (() => new Date())
    const accountSelectionTtlMs = options.accountSelectionTtlMs ?? DEFAULT_SELECTION_TTL_MS
    const providerOperationTimeoutMs = positiveDuration(
      options.providerOperationTimeoutMs ?? DEFAULT_PROVIDER_OPERATION_TIMEOUT_MS,
      "provider operation timeout"
    )
    this.providerOperationTimeoutMs = providerOperationTimeoutMs
    this.write = connectorConnectionWrites(projectId, storage.root)

    this.authorizations = new DefaultConnectorAuthorizationLifecycle({
      projectId,
      storage: storage.connectorConnections,
      credentialProtector,
      resolveDefinition,
      hostSignal,
      accountSelectionTtlMs,
      credentialMutationLeaseMs:
        options.credentialMutationLeaseMs ?? DEFAULT_CREDENTIAL_MUTATION_LEASE_MS,
      providerOperationTimeoutMs,
      refreshSkewMs: options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS,
      now,
      write: this.write,
    })
    this.requests = new ConnectorAuthorizationRequestHandler({
      projectId,
      storage: storage.root,
      credentialProtector,
      authorizationAttemptTtlMs: options.authorizationAttemptTtlMs ?? DEFAULT_ATTEMPT_TTL_MS,
      providerOperationTimeoutMs,
      resolveDefinition,
      lifecycle: this.authorizations,
      hostSignal,
    })
    this.runs = new ConnectorConnectionRunService({
      projectId,
      storage: storage.root,
      requestHandler: this.requests,
      authorizations: this.authorizations,
      resolveDefinition,
      processingTtlMs:
        options.connectionRunProcessingTtlMs ?? providerOperationTimeoutMs * 2 + 30_000,
      selectionTtlMs: accountSelectionTtlMs,
      now,
      write: this.write,
    })
    this.callbackProcess = Object.freeze({
      completeConnectionRun: (input: CompleteConnectorConnectionRunInput) =>
        this.completeConnectionRun(input),
    })
  }

  async connectConnection<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>,
    selector: ConnectorConnectionSelector
  ): Promise<ConnectorClient<TAdapter>> {
    const readable = await this.requireReadableConnection(definition, selector)
    return this.connectExecutionConnection(definition, readable)
  }

  /**
   * Live token source for one connected account, re-checking connection status and member
   * suspension on each read while keeping revision invalidation across calls.
   */
  createConnectionTokenSource<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>,
    selector: ConnectorConnectionSelector
  ): ConnectorTokenSource {
    this.assertOAuthRegistered(definition)
    assertConnectorConnectionSelector(selector)
    let current:
      | {
          readonly authorizationId: string
          readonly accountId: string
          readonly source: ConnectorTokenSource
        }
      | undefined

    return Object.freeze({
      get: async () => {
        const readable = await this.requireReadableConnection(definition, selector)
        if (
          readable.projectId !== this.projectId ||
          readable.connectorId !== definition.id ||
          readable.status !== "connected"
        ) {
          throw createConnectorCodedError(
            "connector.not_found",
            `Connector '${definition.id}' connection '${readable.id}' is not active in this project.`
          )
        }
        const authorization = await this.authorizations.requireStableActiveAuthorization(
          definition,
          readable.authorizationId
        )
        if (
          current?.authorizationId !== authorization.id ||
          current.accountId !== readable.account.id
        ) {
          current = {
            authorizationId: authorization.id,
            accountId: readable.account.id,
            source: this.authorizations.createTokenSource(
              definition,
              authorization.id,
              readable.account
            ),
          }
        }
        return current.source.get()
      },
    })
  }

  private async requireReadableConnection<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>,
    selector: ConnectorConnectionSelector
  ): Promise<ConnectorConnectionRecord> {
    this.assertOAuthRegistered(definition)
    assertConnectorConnectionSelector(selector)
    const connection = await withConnectorStorageBoundary(
      "Connector connection could not be read.",
      () =>
        this.connectionStorage.getConnection({
          projectId: this.projectId,
          connectorId: definition.id,
          ...selector,
        })
    )
    // Like syncs, never open a suspended person's connection, even while its revocation is unfinished.
    // Said before a missing one, and not as `connector.not_found`: code that then works as someone
    // else must not for a person who lost their access.
    await this.assertActiveOwner(definition, selector.owner)
    if (!connection) {
      throw createConnectorCodedError(
        "connector.not_found",
        selector.owner.type === "user"
          ? `Connector '${definition.id}' has no connection for user '${selector.owner.id}' in slot '${selector.slot}'.`
          : `Connector '${definition.id}' has no connection for project slot '${selector.slot}'.`
      )
    }
    return connection
  }

  /** Snapshot the connected records that one trusted primitive execution may consume. */
  async listExecutionConnections<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>
  ): Promise<readonly ConnectorConnectionRecord[]> {
    const connections = await this.listAllConnections(definition)
    const connected = connections.filter((connection) => connection.status === "connected")
    return this.withoutSuspendedOwners(connected)
  }

  /** Every connection of the connector, whatever its status: none is ever deleted. */
  async listAllConnections<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>
  ): Promise<readonly ConnectorConnectionRecord[]> {
    this.assertOAuthRegistered(definition)
    const connections = await withConnectorStorageBoundary(
      "Connector connections could not be listed.",
      () =>
        this.connectionStorage.listConnections({
          projectId: this.projectId,
          connectorId: definition.id,
        })
    )
    return [...connections].sort((left, right) => left.id.localeCompare(right.id))
  }

  /**
   * Revokes the grant behind every connection one person owns, as their suspension does. The
   * connections stay, revoked, so their syncs keep what they already read. Throws once every
   * grant was tried when any could not be revoked.
   */
  async revokeUserConnections(userId: string): Promise<void> {
    const principal = { type: "user", id: nonblank(userId, "user id") } as const
    const failures: unknown[] = []
    for (const definition of this.definitionsById.values()) {
      if (!isOAuthConnectorDefinition(definition)) continue
      if (!connectorConnectionOwners(definition).includes("user")) continue

      const connections = await withConnectorStorageBoundary(
        "Connector connections could not be listed.",
        () =>
          this.connectionStorage.listConnections({
            projectId: this.projectId,
            connectorId: definition.id,
          })
      )
      const authorizationIds = new Set(
        connections
          .filter(({ owner }) => owner.type === "user" && owner.id === principal.id)
          .map((connection) => connection.authorizationId)
      )
      for (const authorizationId of authorizationIds) {
        try {
          await this.authorizations.revokeAuthorization({
            definition,
            authorizationId,
            principal,
            reason: "suspended",
          })
        } catch (error) {
          failures.push(error)
        }
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `[Sixb] ${failures.length} connector grants of user '${principal.id}' could not be revoked.`
      )
    }
  }

  /**
   * Fails with `connector.authorization_required` when a connection's grant can no longer give a
   * token, refreshing it if due. Syncs call it before reading, so a dead grant is skipped before
   * any of its rows are read.
   */
  async assertExecutionConnectionUsable<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>,
    connection: ConnectorConnectionRecord
  ): Promise<void> {
    this.assertOAuthRegistered(definition)
    const authorization = await this.authorizations.requireStableActiveAuthorization(
      definition,
      connection.authorizationId
    )
    await this.authorizations
      .createTokenSource(definition, authorization.id, connection.account)
      .get()
  }

  /** Resolve a client from an immutable connection snapshot captured for one execution. */
  async connectExecutionConnection<TAdapter extends OAuthConnectorAdapter>(
    definition: ConnectorDefinition<string, TAdapter>,
    connection: ConnectorConnectionRecord,
    signal: AbortSignal = this.abortController.signal
  ): Promise<ConnectorClient<TAdapter>> {
    this.assertOAuthRegistered(definition)
    if (
      connection.projectId !== this.projectId ||
      connection.connectorId !== definition.id ||
      connection.status !== "connected"
    ) {
      throw createConnectorCodedError(
        "connector.not_found",
        `Connector '${definition.id}' connection '${connection.id}' is not active in this project.`
      )
    }

    const authorization = await this.authorizations.requireStableActiveAuthorization(
      definition,
      connection.authorizationId
    )
    const hostSignal = this.abortController.signal
    const operationSignal =
      signal === hostSignal ? hostSignal : AbortSignal.any([hostSignal, signal])
    try {
      return (await runBoundedConnectorProviderOperation(
        {
          hostSignal: operationSignal,
          timeoutMs: this.providerOperationTimeoutMs,
        },
        (providerSignal) => {
          const clientSignal = AbortSignal.any([operationSignal, providerSignal])
          return definition.adapter.connect({
            projectId: this.projectId,
            connectorId: definition.id,
            connectionId: connection.id,
            account: connection.account,
            tokenSource: this.authorizations.createTokenSource(
              definition,
              authorization.id,
              connection.account
            ),
            signal: clientSignal,
          })
        },
        () => connectorClientInterruptionError(operationSignal)
      )) as ConnectorClient<TAdapter>
    } catch (error) {
      if (operationSignal.aborted) throw error
      throw providerBoundaryError(
        error,
        providerFailureCode(error),
        "Connector connection client creation failed."
      )
    }
  }

  async listConnections(
    command: ConnectorConnectionCommandContext,
    connectorId: string
  ): Promise<readonly ConnectorConnectionView[]> {
    const { definition, actor } = this.commandAccess(command, connectorId)
    let connections: readonly ConnectorConnectionRecord[]
    try {
      connections = (
        await this.connectionStorage.listConnections({
          projectId: this.projectId,
          connectorId: definition.id,
        })
      ).filter((connection) => canSeeConnectorConnection(command, actor, connection))
    } catch (error) {
      throw storageBoundaryError(error, "Connector connections could not be listed.")
    }
    return withConnectorStorageBoundary("Connector authorizations could not be read.", () =>
      Promise.all(
        connections.map(async (connection) => {
          const authorization = await this.connectionStorage.getAuthorization({
            projectId: this.projectId,
            connectorId: definition.id,
            authorizationId: connection.authorizationId,
          })
          if (!authorization) {
            throw createConnectorCodedError(
              "internal.unexpected",
              "Connector connection references an unavailable authorization."
            )
          }
          return connectorConnectionView(connection, authorization.status)
        })
      )
    )
  }

  startConnectionRun(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: StartConnectorConnectionRunInput
  ): Promise<StartConnectorConnectionRunResult> {
    this.selectorAccess(command, connectorId, input)
    return this.runs.start(command, connectorId, input)
  }

  async addConnection(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: AddConnectorConnectionInput
  ): Promise<ConnectorConnectionRunView> {
    const { definition, actor } = this.selectorAccess(command, connectorId, input)
    const source = await withConnectorStorageBoundary(
      "Source connector connection could not be read.",
      () =>
        this.connectionStorage.getConnectionById({
          projectId: this.projectId,
          connectorId: definition.id,
          connectionId: nonblank(input.fromConnectionId, "source connection id"),
        })
    )
    if (!source) {
      throw createConnectorCodedError("connector.not_found", "Source connection was not found.")
    }
    if (source.status !== "connected") {
      throw createConnectorCodedError(
        "connector.authorization_required",
        "Source connection is disconnected."
      )
    }
    const authorization = await this.authorizations.requireStableActiveAuthorization(
      definition,
      source.authorizationId
    )
    assertConnectorAuthorizationActor(authorization, actor.principal)
    await this.assertAuthorizationOwner(definition, authorization.id, input.owner)
    return this.runs.startSelection(command, definition.id, {
      owner: input.owner,
      slot: input.slot,
      authorizationId: authorization.id,
    })
  }

  listPendingConnectionRuns(command: ConnectorConnectionCommandContext, connectorId: string) {
    this.commandAccess(command, connectorId)
    return this.runs.listPending(command, connectorId)
  }

  getConnectionRun(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    runId: string
  ): Promise<ConnectorConnectionRunView | null> {
    this.commandAccess(command, connectorId)
    return this.runs.get(command, connectorId, runId)
  }

  selectConnectionRunAccount(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: SelectConnectorConnectionRunAccountInput
  ): Promise<ConnectorConnectionRunView> {
    this.commandAccess(command, connectorId)
    return this.runs.selectAccount(command, connectorId, input)
  }

  async startReauthorization(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    connectionId: string,
    input: Pick<StartConnectorConnectionRunInput, "redirectUri" | "returnTo">
  ): Promise<StartConnectorConnectionRunResult> {
    const { definition, actor } = this.commandAccess(command, connectorId)
    const connection = await this.requireVisibleConnection(command, actor, definition, connectionId)
    assertConnectorConnectionSelectorAccess(definition, command, actor, connection)
    if (connection.status !== "connected") {
      throw createConnectorCodedError(
        "connector.authorization_required",
        "Disconnected connector connections cannot be reauthorized; start a new connection."
      )
    }
    return this.runs.start(command, definition.id, {
      owner: connection.owner,
      slot: connection.slot,
      redirectUri: input.redirectUri,
      returnTo: input.returnTo,
      reauthorizationId: connection.authorizationId,
    })
  }

  async revokeConnection(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    connectionId: string
  ): Promise<RevokeConnectorAuthorizationResult> {
    const { definition, actor } = this.commandAccess(command, connectorId)
    await this.requireVisibleConnection(command, actor, definition, connectionId)
    const authorization = await withConnectorStorageBoundary(
      "Connector authorization could not be resolved from its connection.",
      () =>
        this.connectionStorage.getAuthorizationByConnectionId({
          projectId: this.projectId,
          connectorId: definition.id,
          connectionId: nonblank(connectionId, "connection id"),
        })
    )
    if (!authorization) {
      throw createConnectorCodedError("connector.not_found", "Connector connection was not found.")
    }
    return this.revokeAuthorization(command, definition.id, authorization.id)
  }

  completeConnectionRun(
    input: CompleteConnectorConnectionRunInput
  ): Promise<CompleteConnectorConnectionRunResult> {
    return this.runs.complete(input)
  }

  startAuthorization(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: StartConnectorAuthorizationInput
  ): Promise<StartConnectorAuthorizationResult> {
    this.selectorAccess(command, connectorId, input)
    return this.requests.startAuthorization(command, connectorId, input)
  }

  completeAuthorization(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: CompleteConnectorAuthorizationInput
  ): Promise<CompleteConnectorAuthorizationResult> {
    this.commandAccess(command, connectorId)
    return this.requests.completeAuthorization(command, connectorId, input)
  }

  async selectAccount(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    input: SelectConnectorAccountInput
  ): Promise<ConnectorConnectionView> {
    const { definition, actor } = this.selectorAccess(command, connectorId, input)
    const authorization = await this.authorizations.requireAuthorization(
      definition.id,
      input.authorizationId
    )
    if (authorization.status !== "pending_selection" && authorization.status !== "active") {
      throw connectorAuthorizationStatusError(authorization.status)
    }
    assertConnectorAuthorizationActor(authorization, actor.principal)
    await this.assertAuthorizationOwner(definition, authorization.id, input.owner)
    const account = authorization.accounts.find((candidate) => candidate.id === input.accountId)
    if (!account) {
      throw createConnectorCodedError(
        "connector.not_found",
        `Account '${input.accountId}' is not exposed by this connector authorization.`
      )
    }

    let result: PutConnectorConnectionResult
    try {
      result = await this.write(
        (connections) =>
          connections.putConnection({
            id: `ccn_${randomUUID()}`,
            projectId: this.projectId,
            connectorId: definition.id,
            owner: input.owner,
            slot: input.slot,
            authorizationId: authorization.id,
            account,
            replace: input.replace === true,
          }),
        (put) => connectedEvents([put.connection], put.replaced ? "replaced" : "connected")
      )
    } catch (error) {
      if (isConnectorStorageError(error, "authorization_conflict")) {
        await this.continueRevocationIfPending(definition, authorization.id)
        throw createConnectorCodedError(
          "connector.operation_conflict",
          "Connector authorization cannot be selected in its current state.",
          { cause: error }
        )
      }
      if (isConnectorStorageError(error, "connection_conflict")) {
        throw createConnectorCodedError(
          "connector.operation_conflict",
          "Connector slot is already occupied; explicit replacement is required.",
          { cause: error }
        )
      }
      throw storageBoundaryError(error, "Connector account selection could not be persisted.")
    }
    if (result.revocationPendingAuthorizationId) {
      await this.continuePendingRevocation(definition, result.revocationPendingAuthorizationId)
    }
    return connectorConnectionView(result.connection, result.authorization.status)
  }

  /**
   * A grant serves one owner, so revoking a person's grant never disconnects the project's slots,
   * and a project grant never reads as anyone's own.
   */
  private async assertAuthorizationOwner(
    definition: ConnectorDefinition,
    authorizationId: string,
    owner: ConnectorConnectionSelector["owner"]
  ): Promise<void> {
    const connections = await withConnectorStorageBoundary(
      "Connector connections could not be read from their authorization.",
      () =>
        this.connectionStorage.listConnectionsByAuthorization({
          projectId: this.projectId,
          connectorId: definition.id,
          authorizationId,
        })
    )
    if (connections.some((connection) => !sameConnectorConnectionOwner(connection.owner, owner))) {
      throw createConnectorCodedError(
        "connector.operation_conflict",
        "This account is connected for another owner; connect it again for this one."
      )
    }
  }

  async disconnect(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    connectionId: string
  ): Promise<ConnectorConnectionView | null> {
    const { definition, actor } = this.commandAccess(command, connectorId)
    const normalizedConnectionId = nonblank(connectionId, "connection id")
    const connection = await withConnectorStorageBoundary(
      "Connector connection could not be read.",
      () =>
        this.connectionStorage.getConnectionById({
          projectId: this.projectId,
          connectorId: definition.id,
          connectionId: normalizedConnectionId,
        })
    )
    if (!connection || !canSeeConnectorConnection(command, actor, connection)) return null
    try {
      const disconnected = await this.write(
        (connections) =>
          connections.disconnectConnection({
            projectId: this.projectId,
            connectorId: definition.id,
            connectionId: normalizedConnectionId,
          }),
        (result) => (result ? disconnectedEvents([result.connection], "disconnected") : [])
      )
      if (!disconnected) return null
      if (disconnected.revocationPendingAuthorizationId) {
        await this.continuePendingRevocation(
          definition,
          disconnected.revocationPendingAuthorizationId
        )
      }
      return connectorConnectionView(disconnected.connection, disconnected.authorization.status)
    } catch (error) {
      if (isConnectorStorageError(error, "authorization_conflict")) {
        throw createConnectorCodedError(
          "connector.operation_conflict",
          "Connector connection cannot be disconnected while its authorization is changing.",
          { cause: error }
        )
      }
      throw storageBoundaryError(error, "Connector disconnection could not be persisted.")
    }
  }

  async revokeAuthorization(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    authorizationId: string
  ): Promise<RevokeConnectorAuthorizationResult> {
    const { definition, actor } = this.commandAccess(command, connectorId)
    const revoked = await this.authorizations.revokeAuthorization({
      definition,
      authorizationId: nonblank(
        authorizationId,
        "authorization id",
        "connector.authorization_invalid"
      ),
      principal: actor.principal,
      reason: "revoked",
    })
    return {
      affectedConnections: revoked.disconnected.map((connection) =>
        connectorConnectionView(connection, "revoked")
      ),
    }
  }

  async close(): Promise<void> {
    this.runs.close()
    this.abortController.abort()
    this.abortController = new AbortController()
  }

  private assertOAuthRegistered(
    definition: ConnectorDefinition
  ): asserts definition is ConnectorDefinition<string, OAuthConnectorAdapter> {
    // Not `connector.not_found`, which says that a person has no connection.
    if (!this.definitionsById.has(definition.id)) {
      throw createConnectorCodedError(
        "connector.configuration_invalid",
        `Connector '${definition.id}' is not registered in this project; export it from a file in \`connectors/\`.`
      )
    }
    if (this.requireOAuthDefinition(definition.id) !== definition) {
      throw createConnectorCodedError(
        "connector.configuration_invalid",
        `Connector '${definition.id}' is not the registered definition instance.`
      )
    }
  }

  /** Resolves one management command's definition and caller once the caller may use it. */
  private commandAccess(command: ConnectorConnectionCommandContext, connectorId: string) {
    const definition = this.requireOAuthDefinition(connectorId)
    const actor = requireConnectorConnectionCommandActor(command.execution, this.projectId)
    assertConnectorConnectionCommandAccess(definition, command)
    return { definition, actor }
  }

  /** Like `commandAccess`, for a command that fills `selector`. */
  private selectorAccess(
    command: ConnectorConnectionCommandContext,
    connectorId: string,
    selector: ConnectorConnectionSelector
  ) {
    const access = this.commandAccess(command, connectorId)
    assertConnectorConnectionSelector(selector)
    assertConnectorConnectionSelectorAccess(access.definition, command, access.actor, selector)
    return access
  }

  // A suspended person's connections are never read, even while their revocation is unfinished.
  private async assertActiveOwner(
    definition: ConnectorDefinition,
    owner: ConnectorConnectionSelector["owner"]
  ): Promise<void> {
    if (owner.type === "project" || !this.users) return

    const [user] = await this.users.getByIds({ projectId: this.projectId, ids: [owner.id] })
    if (user?.status === "active") return

    throw createConnectorCodedError(
      "connector.authorization_invalid",
      user
        ? `Connector '${definition.id}' does not open the connections of a ${user.status} member.`
        : `Connector '${definition.id}' opens no connection for user '${owner.id}': the project has no such member.`
    )
  }

  private async withoutSuspendedOwners(
    connections: readonly ConnectorConnectionRecord[]
  ): Promise<readonly ConnectorConnectionRecord[]> {
    const ownerIds = [
      ...new Set(connections.flatMap(({ owner }) => (owner.type === "user" ? [owner.id] : []))),
    ]
    if (ownerIds.length === 0 || !this.users) return connections

    const users = await this.users.getByIds({ projectId: this.projectId, ids: ownerIds })
    const active = new Set(users.filter((user) => user.status === "active").map((user) => user.id))
    return connections.filter(({ owner }) => owner.type === "project" || active.has(owner.id))
  }

  /** A connection the caller may see. One they may not see reads as missing. */
  private async requireVisibleConnection(
    command: ConnectorConnectionCommandContext,
    actor: ConnectorConnectionCommandActor,
    definition: ConnectorDefinition,
    connectionId: string
  ): Promise<ConnectorConnectionRecord> {
    const connection = await withConnectorStorageBoundary(
      "Connector connection could not be read.",
      () =>
        this.connectionStorage.getConnectionById({
          projectId: this.projectId,
          connectorId: definition.id,
          connectionId: nonblank(connectionId, "connection id"),
        })
    )
    if (!connection || !canSeeConnectorConnection(command, actor, connection)) {
      throw createConnectorCodedError("connector.not_found", "Connector connection was not found.")
    }
    return connection
  }

  private requireOAuthDefinition(
    connectorId: string
  ): ConnectorDefinition<string, OAuthConnectorAdapter> {
    const definition = this.definitionsById.get(nonblank(connectorId, "connector id"))
    if (!definition) {
      throw createConnectorCodedError("connector.not_found", `Unknown connector '${connectorId}'.`)
    }
    if (!isOAuthConnectorDefinition(definition)) {
      throw createConnectorCodedError(
        "connector.configuration_invalid",
        `Connector '${connectorId}' does not use OAuth authentication.`
      )
    }
    return definition
  }

  private async continueRevocationIfPending(
    definition: ConnectorDefinition<string, OAuthConnectorAdapter>,
    authorizationId: string
  ): Promise<void> {
    const authorization = await this.authorizations.requireAuthorization(
      definition.id,
      authorizationId
    )
    if (authorization.status !== "revocation_pending") return
    await this.continuePendingRevocation(definition, authorization.id)
  }

  private async continuePendingRevocation(
    definition: ConnectorDefinition<string, OAuthConnectorAdapter>,
    authorizationId: string
  ): Promise<void> {
    try {
      await this.authorizations.continuePendingRevocation(definition, authorizationId)
    } catch (error) {
      if (isSixbError(error) && error.code === "connector.revocation_pending") return
      throw error
    }
  }
}

function connectorClientInterruptionError(signal: AbortSignal): Error {
  if (signal.aborted) {
    if (signal.reason instanceof Error) return signal.reason
    const error = new Error("[Sixb] Connector client creation was cancelled.")
    error.name = "AbortError"
    return error
  }
  return createConnectorCodedError(
    "connector.provider_unavailable",
    "Connector client creation timed out."
  )
}

function requireConnectionStorage(storage: Storage | undefined): {
  readonly root: Storage
  readonly connectorConnections: ConnectorConnectionStorage
} {
  const connectorConnections = storage?.connectorConnections
  if (!storage || !connectorConnections) {
    throw createConnectorCodedError(
      "connector.configuration_invalid",
      "OAuth connectors require storage.connectorConnections to be configured."
    )
  }
  if (
    connectorConnections.durability !== "ephemeral" &&
    connectorConnections.durability !== "durable"
  ) {
    throw createConnectorCodedError(
      "connector.configuration_invalid",
      "Connector connection storage must declare 'ephemeral' or 'durable' durability."
    )
  }
  return { root: storage, connectorConnections }
}

function credentialProtectorFor(
  storage: ConnectorConnectionStorage,
  options: ConnectorConnectionServiceOptions
): ConnectorCredentialProtector {
  if (storage.durability === "durable" && !options.credentialProtector) {
    throw createConnectorCodedError(
      "connector.configuration_invalid",
      "Durable connector connection storage requires connectorConnections.encryptionKey to be configured."
    )
  }
  return options.credentialProtector ?? createEphemeralConnectorCredentialProtector()
}
