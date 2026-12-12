import type { DomainEventLog, LakeStorage, SixbDefinitions, SixbFailure, Storage } from "@sixb/core"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import type { LoggingService } from "@sixb/core/internal/logging"
import {
  bindDurablePrimitiveExecution,
  type PrimitiveExecutionHost,
} from "@sixb/core/internal/primitive-execution"
import { resolveSyncConnectorSources } from "@sixb/core/internal/syncs"
import { type HeldRun, RunClaimWorker, type WorkerBudget } from "@sixb/core/internal/workers"
import type { DatasetVersion } from "@sixb/core/lake-storage"
import type {
  SyncRunFailureCode,
  SyncRunRecord,
  SyncRunStatus,
  SyncRunStorage,
} from "@sixb/core/storage"
import { runSyncJob } from "./run-sync-job"
import type { SyncWorkerContext } from "./types"

const SOURCE = "SixbSyncWorker"

export interface SyncWorkerHost extends PrimitiveExecutionHost {
  readonly events?: DomainEventLog
  readonly logging?: LoggingService
  readonly lakeStorage: LakeStorage
  readonly storage: Storage
  readonly definitions: Pick<SixbDefinitions, "syncs" | "datasets">
}

export interface SyncWorkerOptions {
  /** Sync runs this worker executes at once. Defaults to 1. */
  readonly concurrency?: number
  /** Holds the worker to its size and memory, as one started for a size is. */
  readonly budget?: WorkerBudget
}

export class SyncWorker extends RunClaimWorker<SyncRunRecord> {
  private readonly host: SyncWorkerHost

  constructor(host: SyncWorkerHost, options: SyncWorkerOptions = {}) {
    if (host.definitions.syncs.list().length === 0) {
      throw new Error("[SixbSyncWorker] No sync definitions are registered.")
    }

    super({
      projectId: host.id,
      runs: requireSyncRuns(host),
      executions: host.storage.executions,
      concurrency: options.concurrency,
      budget: options.budget,
    })

    this.host = host
  }

  protected async executeRun(claim: HeldRun<SyncRunRecord>, signal: AbortSignal): Promise<void> {
    const { run } = claim

    const durableExecution = await this.requireExecution(run)

    const execution = bindDurablePrimitiveExecution(this.host, {
      execution: durableExecution,
      primitive: { kind: "sync", id: run.syncId, runId: run.id },
    })

    await runSyncJob({
      runtime: buildSyncContext(this.host, execution.sixb),
      claim,
      signal,
      onRunStarted: (started) =>
        emitSyncRunStarted(this.host, started, durableExecution.correlationId),
      onRunFinished: (finished, createdVersion) =>
        emitSyncRunFinishedEvents(
          this.host,
          finished,
          durableExecution.correlationId,
          createdVersion
        ),
      onRunFailed: (error, run, failure) => {
        if (isPersonalReconnect(failure)) return
        reportRunFailure(this.host, error, {
          projectId: this.host.id,
          attempt: run.attempt,
          runKind: "sync",
          run: {
            runId: run.id,
            syncId: run.syncId,
          },
          failure,
        })
      },
    })
  }
}

async function emitSyncRunStarted(
  host: SyncWorkerHost,
  run: Pick<SyncRunRecord, "id" | "syncId" | "connectionId" | "startedAt">,
  correlationId: string
): Promise<void> {
  if (!run.startedAt) {
    throw new Error(`[SixbSyncWorker] Sync run '${run.id}' started without a timestamp.`)
  }
  await host.events?.emit(
    {
      events: [
        {
          type: "sync.run.started",
          payload: {
            syncId: run.syncId,
            runId: run.id,
            ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
            startedAt: run.startedAt.toISOString(),
          },
        },
      ],
      correlationId,
    },
    { source: SOURCE }
  )
}

async function emitSyncRunFinishedEvents(
  host: SyncWorkerHost,
  run: Pick<
    SyncRunRecord,
    "id" | "syncId" | "connectionId" | "datasetId" | "status" | "output" | "error"
  >,
  correlationId: string,
  createdVersion?: DatasetVersion
): Promise<void> {
  // Sync owns notification after its run is finalized; the shared dataset writer returns the
  // created version but does not publish events. If these are lost, the `projections` and
  // `triggers` passes find the version in the lake.
  await host.events?.emit(
    {
      events: [
        ...(createdVersion
          ? [
              {
                type: "dataset.version.committed" as const,
                payload: {
                  datasetId: createdVersion.datasetId,
                  versionId: createdVersion.versionId,
                  createdAt: createdVersion.createdAt.toISOString(),
                  producer: {
                    kind: "sync" as const,
                    id: run.syncId,
                    runId: run.id,
                  },
                  rowsChanged: createdVersion.rowsChanged,
                  lineageChanged: createdVersion.lineageChanged,
                },
              },
            ]
          : []),
        {
          type: "sync.run.finished",
          payload: {
            syncId: run.syncId,
            runId: run.id,
            ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
            status: requireTerminalStatus(run.status, `Sync run '${run.id}'`),
            datasetId: run.datasetId,
            ...(run.output ? { versionId: run.output.versionId } : {}),
            ...(run.error ? { error: run.error } : {}),
          },
        },
      ],
      correlationId,
    },
    { source: SOURCE }
  )
}

/** A person's own connection needs reconnecting: theirs to fix, so not the project's error. */
function isPersonalReconnect(failure: SixbFailure<SyncRunFailureCode>): boolean {
  const details = failure.details
  return (
    failure.code === "connector.authorization_required" &&
    isRecord(details) &&
    details.ownerType === "user"
  )
}

function requireTerminalStatus(
  status: SyncRunStatus,
  context: string
): Exclude<SyncRunStatus, "queued" | "running"> {
  if (status === "queued" || status === "running") {
    throw new Error(`[SixbSyncWorker] ${context} is not terminal.`)
  }

  return status
}

function requireSyncRuns(host: SyncWorkerHost): SyncRunStorage {
  if (!host.storage.syncRuns) {
    throw new Error("[SixbSyncWorker] Sync workers require storage.syncRuns support.")
  }
  return host.storage.syncRuns
}

function buildSyncContext(
  host: SyncWorkerHost,
  sixb: ReturnType<typeof bindDurablePrimitiveExecution>["sixb"]
): SyncWorkerContext {
  return {
    id: host.id,
    syncRunsStorage: requireSyncRuns(host),
    lakeStorage: host.lakeStorage,
    blobs: sixb.blobs,
    logging: host.logging,
    syncs: host.definitions.syncs,
    datasets: host.definitions.datasets,
    connectorSources: {
      list: (definition) => resolveSyncConnectorSources(sixb.connector, definition),
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
