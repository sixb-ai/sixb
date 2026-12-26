import type { LakeStorage, SixbBranch, SixbDefinitions, SixbFailure, Storage } from "@sixb/core"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import type { LoggingService } from "@sixb/core/internal/logging"
import {
  bindDurablePrimitiveExecution,
  type PrimitiveExecutionHost,
} from "@sixb/core/internal/primitive-execution"
import { resolveSyncConnectorSources } from "@sixb/core/internal/syncs"
import { type HeldRun, RunClaimWorker } from "@sixb/core/internal/workers"
import type { SyncRunFailureCode, SyncRunRecord, SyncRunStorage } from "@sixb/core/storage"
import { runSyncJob } from "./run-sync-job"
import type { SyncWorkerContext } from "./types"

export interface SyncWorkerHost extends PrimitiveExecutionHost {
  readonly branch: SixbBranch | null
  readonly logging?: LoggingService
  readonly lakeStorage: LakeStorage
  readonly storage: Storage
  readonly definitions: Pick<SixbDefinitions, "syncs" | "datasets">
}

export interface SyncWorkerOptions {
  /** Sync runs this worker executes at once. Defaults to 1. */
  readonly concurrency?: number
}

export class SyncWorker extends RunClaimWorker<SyncRunRecord> {
  private readonly host: SyncWorkerHost

  constructor(host: SyncWorkerHost, options: SyncWorkerOptions = {}) {
    if (host.definitions.syncs.list().length === 0) {
      throw new Error("[SixbSyncWorker] No sync definitions are registered.")
    }

    super({
      projectId: host.id,
      kind: "sync",
      wakeups: host.storage.wakeups,
      runs: requireSyncRuns(host),
      executions: host.storage.executions,
      concurrency: options.concurrency,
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
      correlationId: durableExecution.correlationId,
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

/** A person's own connection needs reconnecting: theirs to fix, so not the project's error. */
function isPersonalReconnect(failure: SixbFailure<SyncRunFailureCode>): boolean {
  const details = failure.details
  return (
    failure.code === "connector.authorization_required" &&
    isRecord(details) &&
    details.ownerType === "user"
  )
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
    branch: host.branch,
    storage: host.storage,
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
