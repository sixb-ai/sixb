import type {
  BlobStorage,
  LakeStorage,
  SixbBranch,
  SixbDefinitions,
  SixbFailure,
  Storage,
  SyncMode,
} from "@sixb/core"
import type { LoggingService } from "@sixb/core/internal/logging"
import type { SyncConnectorSourceResolver } from "@sixb/core/internal/syncs"
import type { HeldRun } from "@sixb/core/internal/workers"
import type { DatasetVersion } from "@sixb/core/lake-storage"
import type { SyncRunFailureCode, SyncRunRecord, SyncRunStorage } from "@sixb/core/storage"

export interface SyncWorkerContext {
  readonly id: string
  /** The branch the worker runs on, on a copy of production's data. */
  readonly branch: SixbBranch | null
  readonly storage: Pick<Storage, "transaction" | "events">
  readonly syncRunsStorage: SyncRunStorage
  readonly lakeStorage: LakeStorage
  readonly blobs: BlobStorage
  readonly logging?: LoggingService

  readonly datasets: Pick<SixbDefinitions["datasets"], "getById">
  readonly syncs: Pick<SixbDefinitions["syncs"], "getById">
  readonly connectorSources: SyncConnectorSourceResolver
}

export interface RunSyncJobInput {
  readonly runtime: SyncWorkerContext
  /** The run this worker holds, and whether an earlier execution already worked on it. */
  readonly claim: HeldRun<SyncRunRecord>
  /** Ties the run's events together: its execution's. */
  readonly correlationId: string
  readonly signal?: AbortSignal
  readonly onRunFailed?: SyncRunFailedHandler
}

export type SyncRunFailedHandler = (
  error: unknown,
  run: SyncRunRecord,
  failure: SixbFailure<SyncRunFailureCode>
) => void

interface SyncRunResultBase {
  readonly id: string
  readonly syncId: string
  readonly datasetId: string
  readonly mode: SyncMode
  readonly startedAt: Date
  readonly finishedAt: Date
  /** Source items successfully consumed. Merge runs count both upserts and deletes. */
  readonly rowsRead: number
}

export type SyncRunResult = SyncRunResultBase &
  (
    | {
        readonly version: DatasetVersion
        /** True only when this run created the returned dataset version. */
        readonly versionCreated: boolean
      }
    | {
        /** A successful initial no-op has no dataset version yet. */
        readonly version?: undefined
        readonly versionCreated: false
      }
  )
