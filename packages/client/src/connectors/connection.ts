import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { isSixbApiError } from "../api"
import { useSixbProviderClient } from "../client-provider"
import {
  listConnectorConnectionSyncRunsOptions,
  listPendingConnectorConnectionRunsOptions,
  listPendingConnectorConnectionRunsQueryKey,
} from "../generated/@tanstack/react-query.gen"
import type { ListConnectorConnectionSyncRunsResponse } from "../generated/types.gen"
import {
  useConnectConnector,
  useDisconnectConnector,
  useReauthorizeConnector,
  useRevokeConnector,
  useSelectConnectorAccount,
} from "./mutations"
import {
  type ConnectorAccount,
  type ConnectorConnection,
  type ConnectorConnectionRun,
  useConnectorConnectionRun,
  useConnectorConnections,
} from "./queries"

const CONNECTOR_CALLBACK_CONNECTOR_PARAM = "connectionConnectorId"
const CONNECTOR_CALLBACK_RUN_PARAM = "connectionRunId"
const RUN_POLL_INTERVAL_MS = 1_000
const SYNC_POLL_INTERVAL_MS = 5_000

interface ConnectorConnectionCallback {
  readonly connectorId: string
  readonly runId: string
}

export interface UseConnectorConnectionOptions {
  readonly connectorId: string
  /**
   * `"project"` (the default) for an account the project shares, `"me"` for the signed-in user's
   * own account on a connector whose owners include `"user"`.
   */
  readonly owner?: "project" | "me"
  /** Stable application-defined role filled by this connection. Defaults to `"default"`. */
  readonly slot?: string
  /** Defaults to the current page while preserving unrelated query parameters and the hash. */
  readonly returnTo?: string
}

export type ConnectorConnectionStatus =
  | "loading"
  | "disconnected"
  | "authorizing"
  | "selecting_account"
  | "connected"
  | "needs_reauthorization"
  | "error"

export type ConnectorConnectionOperation =
  "load" | "resume" | "connect" | "select_account" | "disconnect" | "revoke"

export interface ConnectorConnectionFailure {
  readonly operation: ConnectorConnectionOperation
  readonly cause: unknown
}

/** How a connection's syncs last went, across every sync of its connector. */
export interface ConnectorConnectionSync {
  /**
   * `"syncing"` while a sync of the connection is queued or running, `"failed"` when a sync's latest
   * run failed, and `"synced"` otherwise.
   */
  readonly status: "syncing" | "synced" | "failed"
  /** When that run started, for `"syncing"`, or finished. ISO 8601. */
  readonly at: string
}

export interface ConnectorAccountSelectionOptions {
  readonly replace?: boolean
}

export interface UseConnectorConnectionResult {
  readonly status: ConnectorConnectionStatus
  readonly connection: ConnectorConnection | undefined
  readonly accounts: readonly ConnectorAccount[]
  readonly error: ConnectorConnectionFailure | null
  /** Whether a new authorization or reauthorization can start from the current state. */
  readonly canConnect: boolean
  readonly isPending: boolean
  readonly selectedAccountId: string | undefined
  /** How the connection's syncs last went. Undefined before its first sync. */
  readonly sync: ConnectorConnectionSync | undefined
  connect(): Promise<void>
  selectAccount(accountId: string, options?: ConnectorAccountSelectionOptions): Promise<void>
  disconnect(): Promise<void>
  revoke(): Promise<void>
  refresh(): Promise<void>
  dismiss(): void
  resetError(): void
}

/**
 * Headless OAuth connection flow for one application-defined connector slot.
 *
 * The hook owns browser redirection, durable run resumption and cache convergence. The application
 * owns presentation, including account selection and replacement confirmation.
 */
export function useConnectorConnection({
  connectorId,
  owner = "project",
  slot = "default",
  returnTo,
}: UseConnectorConnectionOptions): UseConnectorConnectionResult {
  const [callback, setCallback] = useState(readConnectorConnectionCallback)
  const providerClient = useSixbProviderClient()
  const queryClient = useQueryClient()
  const [dismissedRunIds, setDismissedRunIds] = useState<readonly string[]>([])
  const connectInFlightRef = useRef<Promise<void> | null>(null)
  const callbackRunId = callback?.connectorId === connectorId ? callback.runId : null
  const pendingRunsQuery = useQuery({
    ...listPendingConnectorConnectionRunsOptions({ client: providerClient, path: { connectorId } }),
    enabled: callbackRunId === null,
    staleTime: 0,
  })
  const recoveryPending = callbackRunId === null && pendingRunsQuery.isPending
  const recoveryError = callbackRunId === null ? pendingRunsQuery.error : null
  const ownerType = owner === "me" ? "user" : "project"
  const fillsSlot = useCallback(
    (candidate: { readonly owner: { readonly type: string }; readonly slot: string }) =>
      candidate.owner.type === ownerType && candidate.slot === slot,
    [ownerType, slot]
  )
  // A manager also sees other people's connections, so "me" asks the server for the caller's own.
  const connectionsQuery = useConnectorConnections({
    connectorId,
    ...(owner === "me" ? { owner } : {}),
  })
  const connection = useMemo(
    () => connectionsQuery.data?.find(fillsSlot),
    [connectionsQuery.data, fillsSlot]
  )
  const pendingRun = pendingRunsQuery.data?.find(
    (run) => fillsSlot(run) && !dismissedRunIds.includes(run.id)
  )
  useEffect(() => {
    if (
      callbackRunId === null &&
      !connectionsQuery.isPending &&
      !connectionsQuery.error &&
      pendingRun
    )
      setCallback({ connectorId, runId: pendingRun.id })
  }, [callbackRunId, connectorId, pendingRun, connectionsQuery.isPending, connectionsQuery.error])
  const runQuery = useConnectorConnectionRun({
    connectorId,
    runId: callbackRunId,
    refetchInterval: (query) => (isRunInProgress(query.state.data) ? RUN_POLL_INTERVAL_MS : false),
  })
  const resumedRun = runQuery.data && fillsSlot(runQuery.data) ? runQuery.data : undefined
  const syncRunsQuery = useQuery({
    ...listConnectorConnectionSyncRunsOptions({
      client: providerClient,
      path: { connectorId, connectionId: connection?.id ?? "" },
    }),
    enabled: connection !== undefined,
    // Polling only while a sync runs: its end is what the person is waiting to see.
    refetchInterval: (query) =>
      summarizeSync(query.state.data?.runs)?.status === "syncing" ? SYNC_POLL_INTERVAL_MS : false,
  })
  const resolvedReturnTo = returnTo ?? connectorConnectionReturnTo()

  const connectMutation = useConnectConnector({
    connectorId,
    ...(owner === "me" ? { owner } : {}),
    slot,
    returnTo: resolvedReturnTo,
  })
  const reauthorizeMutation = useReauthorizeConnector({
    connectorId,
    connectionId: connection?.id ?? "",
    returnTo: resolvedReturnTo,
  })
  const selectMutation = useSelectConnectorAccount({
    connectorId,
    runId: resumedRun?.id ?? "",
  })
  const disconnectMutation = useDisconnectConnector({
    connectorId,
    connectionId: connection?.id ?? "",
  })
  const revokeMutation = useRevokeConnector({
    connectorId,
    connectionId: connection?.id ?? "",
  })

  const { refetch: refetchConnections } = connectionsQuery
  const refreshConnectionsAndConsumeCallback = useCallback(
    async (
      expectedCallback?: ConnectorConnectionCallback,
      canConsume: () => boolean = () => true
    ): Promise<void> => {
      const result = await refetchConnections()
      if (result.error || !expectedCallback || !canConsume()) return
      if (!result.data?.some(fillsSlot)) return

      await queryClient.invalidateQueries({
        queryKey: listPendingConnectorConnectionRunsQueryKey({
          client: providerClient,
          path: { connectorId },
        }),
      })
      if (!canConsume()) return
      setDismissedRunIds((current) => [...current, expectedCallback.runId])
      clearConnectorConnectionCallback(expectedCallback)
      setCallback((current) =>
        sameConnectorConnectionCallback(current, expectedCallback) ? null : current
      )
    },
    [refetchConnections, fillsSlot, queryClient, connectorId, providerClient]
  )

  const completedRunId = resumedRun?.status === "succeeded" ? resumedRun.id : null
  useEffect(() => {
    if (!completedRunId || !callback) return
    let active = true

    void refreshConnectionsAndConsumeCallback(callback, () => active)

    return () => {
      active = false
    }
  }, [callback, completedRunId, refreshConnectionsAndConsumeCallback])

  function connect(): Promise<void> {
    if (connectInFlightRef.current) return connectInFlightRef.current
    if (!canConnect) return Promise.resolve()

    resetError()
    const operation = (async () => {
      const started =
        resumedRun?.kind === "reauthorize" || connection?.status === "needs_reauthorization"
          ? await reauthorizeMutation.mutateAsync()
          : await connectMutation.mutateAsync()
      redirectToAuthorization(started.authorizationUrl)
    })()
    connectInFlightRef.current = operation
    operation.then(clearConnectInFlight, clearConnectInFlight)
    return operation

    function clearConnectInFlight(): void {
      if (connectInFlightRef.current === operation) connectInFlightRef.current = null
    }
  }

  async function selectAccount(
    accountId: string,
    options: ConnectorAccountSelectionOptions = {}
  ): Promise<void> {
    if (resumedRun?.status !== "waiting" || resumedRun.waitingFor !== "account_selection") {
      throw new Error("[SixbClient] No connector account selection is currently pending.")
    }
    await selectMutation.mutateAsync({ accountId, replace: options.replace })
  }

  async function disconnect(): Promise<void> {
    if (!connection) {
      throw new Error("[SixbClient] Connector connection is unavailable.")
    }
    await disconnectMutation.mutateAsync()
  }

  async function revoke(): Promise<void> {
    if (!connection) {
      throw new Error("[SixbClient] Connector connection is unavailable.")
    }
    await revokeMutation.mutateAsync()
  }

  async function refresh(): Promise<void> {
    if (callbackRunId === null) await pendingRunsQuery.refetch()
    let completedCallback: ConnectorConnectionCallback | undefined
    if (callbackRunId !== null) {
      const runResult = await runQuery.refetch()
      if (
        !runResult.error &&
        runResult.data !== undefined &&
        fillsSlot(runResult.data) &&
        runResult.data.status === "succeeded" &&
        sameConnectorConnectionCallback(callback, {
          connectorId,
          runId: runResult.data.id,
        })
      ) {
        completedCallback = callback ?? undefined
      }
    }
    await refreshConnectionsAndConsumeCallback(completedCallback)
    if (connection) await syncRunsQuery.refetch()
  }

  function dismiss(): void {
    if (!callback) return
    setDismissedRunIds((current) => [...current, callback.runId])
    clearConnectorConnectionCallback(callback)
    setCallback(null)
    resetError()
  }

  function resetError(): void {
    connectMutation.reset()
    reauthorizeMutation.reset()
    selectMutation.reset()
    disconnectMutation.reset()
    revokeMutation.reset()
  }

  const status = connectionStatus({
    callbackRunId,
    connectionsPending: connectionsQuery.isPending || recoveryPending,
    connectionsError: connectionsQuery.error ?? recoveryError,
    runPending: runQuery.isPending,
    runError: runQuery.error,
    run: resumedRun,
    connection,
  })
  const mutationPending =
    connectMutation.isPending ||
    reauthorizeMutation.isPending ||
    selectMutation.isPending ||
    disconnectMutation.isPending ||
    revokeMutation.isPending
  const canConnect = connectorCanConnect({
    status,
    connectionsError: connectionsQuery.error ?? recoveryError,
    runError: runQuery.error,
    run: resumedRun,
    connection,
    mutationPending,
  })

  return {
    status,
    connection,
    accounts: accountSelection(resumedRun),
    error:
      mutationFailure("connect", connectMutation.error) ??
      mutationFailure("connect", reauthorizeMutation.error) ??
      mutationFailure("select_account", selectMutation.error) ??
      mutationFailure("disconnect", disconnectMutation.error) ??
      mutationFailure("revoke", revokeMutation.error) ??
      runFailure(callbackRunId, resumedRun, runQuery.error) ??
      mutationFailure("load", connectionsQuery.error ?? recoveryError),
    canConnect,
    isPending: status === "loading" || status === "authorizing" || mutationPending,
    selectedAccountId: selectMutation.variables?.accountId,
    sync: connection ? summarizeSync(syncRunsQuery.data?.runs) : undefined,
    connect,
    selectAccount,
    disconnect,
    revoke,
    refresh,
    dismiss,
    resetError,
  }
}

type ConnectionSyncRun = ListConnectorConnectionSyncRunsResponse["runs"][number]

/** One status for every sync of a connection: running first, then any failure, then the last success. */
function summarizeSync(
  runs: readonly ConnectionSyncRun[] | undefined
): ConnectorConnectionSync | undefined {
  const latest = (status: "syncing" | "synced" | "failed", matching: ConnectionSyncRun[]) => {
    const at = matching
      .map((run) => (status === "syncing" ? (run.startedAt ?? run.queuedAt) : run.finishedAt))
      .filter((value): value is string => value !== undefined)
      .sort()
      .at(-1)
    return at === undefined ? undefined : { status, at }
  }
  const all = runs ?? []
  return (
    latest(
      "syncing",
      all.filter((run) => run.status === "queued" || run.status === "running")
    ) ??
    latest(
      "failed",
      all.filter((run) => run.status === "failed")
    ) ??
    latest(
      "synced",
      all.filter((run) => run.status === "succeeded")
    )
  )
}

export function isConnectorReplacementRequired(error: unknown): boolean {
  if (isSixbApiError(error)) return error.code === "connector.replacement_required"
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "connector.replacement_required"
  )
}

function connectorCanConnect(input: {
  readonly status: ConnectorConnectionStatus
  readonly connectionsError: unknown
  readonly runError: Error | null
  readonly run: ConnectorConnectionRun | undefined
  readonly connection: ConnectorConnection | undefined
  readonly mutationPending: boolean
}): boolean {
  if (input.mutationPending || input.connectionsError || input.runError) return false
  if (input.status === "disconnected" || input.status === "needs_reauthorization") return true
  const run = input.run
  if (input.status !== "error" || !run || !isRunTerminal(run)) return false
  if (run.kind === "reauthorize") return input.connection !== undefined
  return input.connection?.status !== "connected"
}

function connectionStatus(input: {
  readonly callbackRunId: string | null
  readonly connectionsPending: boolean
  readonly connectionsError: unknown
  readonly runPending: boolean
  readonly runError: Error | null
  readonly run: ConnectorConnectionRun | undefined
  readonly connection: ConnectorConnection | undefined
}): ConnectorConnectionStatus {
  const { run } = input
  if (run?.status === "waiting" && run.waitingFor === "account_selection") {
    return "selecting_account"
  }
  if (input.callbackRunId !== null) {
    if (
      input.runError ||
      run?.status === "failed" ||
      run?.status === "cancelled" ||
      run?.status === "expired"
    ) {
      return "error"
    }
    if (
      input.runPending ||
      run?.status === "waiting" ||
      run?.status === "running" ||
      run?.status === "succeeded"
    ) {
      return "authorizing"
    }
  }
  if (input.connectionsError) return "error"
  if (input.connectionsPending) return "loading"
  if (input.connection?.status === "connected") return "connected"
  if (input.connection?.status === "needs_reauthorization") return "needs_reauthorization"
  return "disconnected"
}

function accountSelection(run: ConnectorConnectionRun | undefined): readonly ConnectorAccount[] {
  if (run?.status !== "waiting" || run.waitingFor !== "account_selection") return []
  return run.accounts
}

function mutationFailure(
  operation: ConnectorConnectionOperation,
  cause: unknown
): ConnectorConnectionFailure | null {
  return cause ? { operation, cause } : null
}

function runFailure(
  callbackRunId: string | null,
  run: ConnectorConnectionRun | undefined,
  queryError: Error | null
): ConnectorConnectionFailure | null {
  if (callbackRunId === null) return null
  if (queryError) return { operation: "resume", cause: queryError }
  if (run?.status === "failed") return { operation: "resume", cause: run.error }
  if (run?.status === "cancelled") {
    return {
      operation: "resume",
      cause: new Error("[SixbClient] Connector authorization was cancelled."),
    }
  }
  if (run?.status === "expired") {
    return {
      operation: "resume",
      cause: new Error("[SixbClient] Connector authorization expired before completion."),
    }
  }
  return null
}

function isRunInProgress(run: ConnectorConnectionRun | undefined): boolean {
  return (
    run?.status === "running" ||
    (run?.status === "waiting" && run.waitingFor === "provider_authorization")
  )
}

function isRunTerminal(run: ConnectorConnectionRun | undefined): boolean {
  return run?.status === "failed" || run?.status === "cancelled" || run?.status === "expired"
}

function sameConnectorConnectionCallback(
  left: ConnectorConnectionCallback | null,
  right: ConnectorConnectionCallback
): boolean {
  return left?.connectorId === right.connectorId && left.runId === right.runId
}

export function readConnectorConnectionCallback(
  href: string | undefined = globalThis.location?.href
): ConnectorConnectionCallback | null {
  if (!href) return null
  const url = new URL(href)
  const connectorId = url.searchParams.get(CONNECTOR_CALLBACK_CONNECTOR_PARAM)?.trim()
  const runId = url.searchParams.get(CONNECTOR_CALLBACK_RUN_PARAM)?.trim()
  return connectorId && runId ? { connectorId, runId } : null
}

export function connectorConnectionReturnTo(
  href: string | undefined = globalThis.location?.href
): string {
  if (!href) return ""
  return withoutConnectorConnectionCallback(href).toString()
}

function clearConnectorConnectionCallback(expected: ConnectorConnectionCallback): void {
  const href = globalThis.location?.href
  if (!href || !globalThis.history) return
  const current = readConnectorConnectionCallback(href)
  if (current?.connectorId !== expected.connectorId || current.runId !== expected.runId) {
    return
  }
  const url = withoutConnectorConnectionCallback(href)
  globalThis.history.replaceState(
    globalThis.history.state,
    "",
    `${url.pathname}${url.search}${url.hash}`
  )
}

function withoutConnectorConnectionCallback(href: string): URL {
  const url = new URL(href)
  url.searchParams.delete(CONNECTOR_CALLBACK_CONNECTOR_PARAM)
  url.searchParams.delete(CONNECTOR_CALLBACK_RUN_PARAM)
  return url
}

function redirectToAuthorization(authorizationUrl: string): void {
  if (!globalThis.location) {
    throw new Error("[SixbClient] Connector authorization requires a browser.")
  }
  globalThis.location.assign(authorizationUrl)
}
