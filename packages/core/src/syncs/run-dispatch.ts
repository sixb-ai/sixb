import type { SixbBranch } from "../branch-mode"
import { branchRefusals } from "../branch-mode/refusals"
import { isOAuthConnectorDefinition } from "../connectors"
import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { SixbDefinitions } from "../runtime/definitions"
import type { CreateExecutionInput, RunJoinRecord, Storage, SyncRunRecord } from "../storage"
import { SyncRunError } from "../storage"
import {
  type AdmissionRunStore,
  admitRun,
  hasAutomaticRunProvenance,
  type RunAdmissionPrimitive,
  type RunStores,
} from "../workers/run-admission"
import { findSyncConnections } from "./connections"
import { SyncValidationError } from "./errors"
import type { SyncRunRequestOptions, SyncRunRequestResult } from "./request"
import type { SyncDefinition } from "./types"

export type AutomaticSyncExecutionSource =
  | { readonly type: "schedule"; readonly eventId: string }
  | { readonly type: "event"; readonly eventId: string }

export interface AutomaticSyncRunDispatchInput extends SyncRunRequestOptions {
  readonly syncId: string
  readonly runId: string
  readonly source: AutomaticSyncExecutionSource
  readonly correlationId: string
  /**
   * The connection the triggering event is about. A sync of that connection's connector runs for
   * it alone; any other sync runs for every connection as usual.
   */
  readonly connection?: { readonly id: string; readonly connectorId: string }
}

/**
 * A sync of a static connector queues one run; a sync of an OAuth connector one per connection, or
 * one that reads nothing when no account is connected.
 */
export type SyncRunDispatchPort = RunDispatcher<
  AutomaticSyncRunDispatchInput,
  readonly SyncRunRequestResult[]
>

export interface SyncRunDispatcherDependencies {
  readonly id: string
  /** On a branch, no sync runs: a trigger's dispatch is refused, and the orchestrator reports it. */
  readonly branch: SixbBranch | null
  readonly definitions: Pick<SixbDefinitions, "syncs">
  readonly storage: Storage
}

interface DispatchSyncRunInput extends SyncRunRequestOptions {
  readonly projectId: string
  readonly sync: SyncDefinition
  /** The connection this run reads, on a sync of an OAuth connector. */
  readonly connectionId?: string
  readonly storage: Storage
  readonly createExecution: (executionId: string, runId: string) => Promise<CreateExecutionInput>
  readonly validateExistingRun?: (run: SyncRunRecord, storage: RunStores) => Promise<void>
  readonly validateExistingJoin?: (join: RunJoinRecord) => void
  /** A trigger, not a caller (see `AdmitRunInput`). */
  readonly automatic?: boolean
  /** Return a matching run of this Sync that has not started yet instead of queueing another one. */
  readonly joinQueuedRun?: boolean
}

/** Core-owned durable dispatch boundary used by automatic Sync triggers. */
export class SyncRunDispatcher implements SyncRunDispatchPort {
  constructor(private readonly dependencies: SyncRunDispatcherDependencies) {}

  async dispatch(input: AutomaticSyncRunDispatchInput): Promise<readonly SyncRunRequestResult[]> {
    assertAutomaticDispatchInput(input)
    const sync = this.dependencies.definitions.syncs.getById(input.syncId)
    if (!sync) throw new SyncValidationError(`[Sixb] Unknown sync '${input.syncId}'`)
    if (this.dependencies.branch) throw branchRefusals.sync(this.dependencies.branch, sync.id)

    if (!isOAuthConnectorDefinition(sync.connector)) {
      return [await this.dispatchRun(sync, input, input.runId)]
    }

    const connectionIds =
      input.connection?.connectorId === sync.connector.id
        ? [input.connection.id]
        : await listSyncConnectionIds(this.dependencies, sync)

    // With no account connected yet, the sync still runs once. It reads nothing, and its dataset
    // exists, empty, for whatever reads it.
    if (connectionIds.length === 0) return [await this.dispatchRun(sync, input, input.runId)]

    // Each run id comes from the trigger's and the connection's, so a redelivered trigger, or one
    // retried after some of its runs were queued, queues nothing twice.
    const results: SyncRunRequestResult[] = []
    for (const connectionId of connectionIds) {
      results.push(
        await this.dispatchRun(sync, input, `${input.runId}:${connectionId}`, connectionId)
      )
    }
    return results
  }

  private dispatchRun(
    sync: SyncDefinition,
    input: AutomaticSyncRunDispatchInput,
    runId: string,
    connectionId?: string
  ): Promise<SyncRunRequestResult> {
    return dispatchSyncRun({
      projectId: this.dependencies.id,
      sync,
      ...(connectionId === undefined ? {} : { connectionId }),
      storage: this.dependencies.storage,
      runId,
      expectedLatestVersionId: input.expectedLatestVersionId,
      commitMessage: input.commitMessage,
      automatic: true,
      validateExistingRun: (run, storage) =>
        assertAutomaticExecutionIdentity(storage, this.dependencies.id, input, run),
      validateExistingJoin: (join) => assertAutomaticJoinIdentity(input, join),
      joinQueuedRun: true,
      createExecution: async (executionId, queuedRunId) =>
        createPrimitiveExecutionRecord({
          id: executionId,
          primitive: { kind: "sync", id: sync.id, runId: queuedRunId },
          origin: {
            type: "automatic",
            projectId: this.dependencies.id,
            source: input.source,
            correlationId: input.correlationId,
          },
        }),
    })
  }
}

/** Persist a Sync execution and queued run, which a sync worker claims. */
export async function dispatchSyncRun(input: DispatchSyncRunInput): Promise<SyncRunRequestResult> {
  const { run, created } = await admitRun({
    primitive: syncRunAdmission(input),
    projectId: input.projectId,
    storage: input.storage,
    runId: input.runId,
    createExecution: input.createExecution,
    validateExistingRun: input.validateExistingRun,
    validateExistingJoin: input.validateExistingJoin,
    automatic: input.automatic,
    joinQueuedRun: input.joinQueuedRun,
  })

  return {
    syncId: run.syncId,
    runId: run.id,
    ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
    queuedAt: run.queuedAt.toISOString(),
    created,
  }
}

function syncRunAdmission(input: DispatchSyncRunInput): RunAdmissionPrimitive<SyncRunRecord> {
  return {
    label: "Sync",
    store: (storage) => syncRunStore(input, requireSyncRunStorage(storage)),
    matches: (run) => runMatchesRequest(run, input),
    RunError: SyncRunError,
    RequestError: SyncValidationError,
  }
}

function syncRunStore(
  input: DispatchSyncRunInput,
  runs: NonNullable<Storage["syncRuns"]>
): AdmissionRunStore<SyncRunRecord> {
  const { projectId, sync } = input

  return {
    getById: (params) => runs.getById(params),
    getRequested: (params) => runs.getRequested(params),
    lockRunId: (params) => runs.lockRunId(params),
    joins: runs.joins,

    oldestQueued: ({ queuedAfter }) =>
      runs.oldestQueued({
        projectId,
        syncId: sync.id,
        queuedAfter,
        ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
      }),

    queue: (run) =>
      runs.queue({
        projectId,
        id: run.id,
        executionId: run.executionId,
        syncId: sync.id,
        ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        datasetId: sync.target.dataset.id,
        mode: sync.config.mode,
        queuedAt: run.queuedAt,
        expectedLatestVersionId: input.expectedLatestVersionId,
        commitMessage: input.commitMessage,
      }),
  }
}

/**
 * A run that has not started reads its source when it starts, so it already covers a trigger that
 * arrives now. One queued for another connection, or with another request payload, is not joined.
 */
function runMatchesRequest(
  existing: SyncRunRecord,
  input: Pick<
    DispatchSyncRunInput,
    "sync" | "connectionId" | "expectedLatestVersionId" | "commitMessage"
  >
): boolean {
  return (
    existing.syncId === input.sync.id &&
    existing.connectionId === input.connectionId &&
    existing.datasetId === input.sync.target.dataset.id &&
    existing.mode === input.sync.config.mode &&
    existing.expectedLatestVersionId === input.expectedLatestVersionId &&
    existing.commitMessage === input.commitMessage
  )
}

async function listSyncConnectionIds(
  host: object,
  sync: SyncDefinition
): Promise<readonly string[]> {
  if (!isOAuthConnectorDefinition(sync.connector)) return []
  const connections = findSyncConnections(host)
  if (!connections) {
    throw new SyncValidationError(
      `[Sixb] Sync '${sync.id}' reads OAuth connector '${sync.connector.id}', whose connections this host cannot list.`
    )
  }
  return (await connections.list(sync.connector)).map((connection) => connection.id)
}

function requireSyncRunStorage(
  storage: Pick<Storage, "syncRuns">
): NonNullable<Storage["syncRuns"]> {
  if (!storage.syncRuns) throw new SyncValidationError("[Sixb] Sync run storage is not configured.")
  return storage.syncRuns
}

function assertAutomaticDispatchInput(input: AutomaticSyncRunDispatchInput): void {
  assertNonBlank(input.syncId, "Sync id")
  assertNonBlank(input.runId, "Sync run id")
  assertNonBlank(input.source.eventId, "Sync source event id")
  assertNonBlank(input.correlationId, "Sync correlation id")
}

async function assertAutomaticExecutionIdentity(
  storage: Pick<Storage, "executions">,
  projectId: string,
  input: AutomaticSyncRunDispatchInput,
  run: SyncRunRecord
): Promise<void> {
  const execution = await storage.executions.getById({ projectId, id: run.executionId })
  if (!hasAutomaticRunProvenance(execution, input)) {
    throw new SyncValidationError(
      `[Sixb] Sync run '${run.id}' already exists with different automatic provenance.`
    )
  }
}

/** A join an earlier delivery of this trigger recorded carries the trigger's own provenance. */
function assertAutomaticJoinIdentity(
  input: AutomaticSyncRunDispatchInput,
  join: RunJoinRecord
): void {
  if (!hasAutomaticRunProvenance(join, input)) {
    throw new SyncValidationError(
      `[Sixb] Sync run '${join.runId}' already exists with different automatic provenance.`
    )
  }
}

function assertNonBlank(value: string, label: string): void {
  if (!value.trim()) throw new SyncValidationError(`[Sixb] ${label} must not be empty.`)
}
