import { type BlobStorage, supportsDirectUpload } from "../blob-storage"
import { moveOutboxToEventLog } from "../events/outbox-upgrade"
import { ORCHESTRATOR_READER } from "../events/reader"
import type { RuleProperties } from "../events/rule-properties"
import {
  DEFAULT_EVENTS_MAX_BYTES,
  DEFAULT_EVENTS_MAX_UNREAD_BYTES,
  DEFAULT_EVENTS_RETENTION_MS,
} from "../events/service"
import type { LoggingService } from "../logging/service"
import type { VectorIndexingDispatcher } from "../objects/vectors/indexing-dispatch"
import {
  type FileUploadSession,
  FileUploadSessionError,
  type FileUploadSessionStore,
  type Storage,
} from "../storage"
import { storageHeartbeat } from "./heartbeat"
import { type MaintenanceFailure, MaintenanceLoop } from "./loop"
import { ontologyPass } from "./passes/ontology-pass"
import { operationalStatus } from "./status"
import type {
  OntologyMaintenanceHandle,
  OntologyMaintenanceOptions,
  OntologyOperationalStatus,
} from "./types"

const DEFAULT_INTERVAL_MS = 60_000
const DEFAULT_CLEANUP_LIMIT = 1_000
// A trim reads the size of every batch the log holds: about a second for 120,000 of them on a
// database of one core. Meanwhile, a log may pass its limit by what a few minutes write.
const TRIM_INTERVAL_MS = 10 * 60_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000
// A request that passed the expiry gate may still be finishing blob I/O, and the API clock may
// run ahead of the database's; the sweep leaves sessions alone until this long past expiry.
const ABANDONED_UPLOAD_SWEEP_DELAY_MS = 5 * 60_000
const ABANDONED_UPLOAD_ABORT_GRACE_MS = 15 * 60_000
// An earlier release kept the source rows its re-reads replaced: hundreds of thousands for a large
// projection. Batches this size keep each delete short while clearing them within a few passes.
const SOURCE_PURGE_BATCH = 50_000
// An expired download URL serves nothing, but its grant records which execution exposed which
// file. It stays this long for that audit trail.
const EXPIRED_FILE_DOWNLOAD_RETENTION_MS = 7 * 24 * 60 * 60_000

interface OntologyMaintenanceDependencies {
  readonly projectId: string
  readonly storage: Storage
  /** What the events an earlier version left in its outbox keep when they move to the log. */
  readonly ruleProperties?: RuleProperties
  /** Forgets what runs logged, past the project's retention. */
  readonly logs?: Pick<LoggingService, "trim">
  readonly vectorIndexing?: VectorIndexingDispatcher
  /** Aborts the provider side of abandoned staged uploads. */
  readonly blobStorage?: BlobStorage
  readonly options?: OntologyMaintenanceOptions
  readonly now?: () => Date
  readonly onError?: (error: unknown, failure: MaintenanceFailure) => void
}

/**
 * Catch-up and retention. The process that commits dispatches its own vector indexing right away; a
 * pass dispatches what it left behind. The orchestrator runs `ontologyPass` on its loop; `start()` runs it
 * on a loop of its own, for an embedded host with no orchestrator.
 */
export class OntologyMaintenance {
  private readonly projectId: string
  private readonly storage: Storage
  private readonly ruleProperties: RuleProperties | undefined
  private readonly logs: Pick<LoggingService, "trim"> | undefined
  private readonly vectorIndexing: VectorIndexingDispatcher | undefined
  private readonly blobStorage: BlobStorage | undefined
  readonly intervalMs: number
  private readonly cleanupLimit: number
  private readonly now: () => Date
  private readonly owners = new Set<symbol>()
  private readonly loop: MaintenanceLoop
  private stopping: Promise<void> | null = null
  /** When the logs are next trimmed: by the first pass, then every `TRIM_INTERVAL_MS`. */
  private trimsAt = 0

  constructor(dependencies: OntologyMaintenanceDependencies) {
    assertNonblank(dependencies.projectId, "projectId")
    const options = dependencies.options ?? {}
    this.projectId = dependencies.projectId
    this.storage = dependencies.storage
    this.ruleProperties = dependencies.ruleProperties
    this.logs = dependencies.logs
    this.vectorIndexing = dependencies.vectorIndexing
    this.blobStorage = dependencies.blobStorage
    this.intervalMs = positiveInteger(options.intervalMs ?? DEFAULT_INTERVAL_MS, "intervalMs")
    this.cleanupLimit = positiveInteger(
      options.cleanupLimit ?? DEFAULT_CLEANUP_LIMIT,
      "cleanupLimit"
    )
    this.now = dependencies.now ?? (() => new Date())

    this.loop = new MaintenanceLoop({
      passes: [ontologyPass(this)],
      heartbeat: storageHeartbeat(this.projectId, "embedded", this.storage),
      onError:
        dependencies.onError ??
        ((error) => console.error("[Sixb] Ontology maintenance error:", error)),
      now: this.now,
      shutdownTimeoutMs: nonnegativeInteger(
        options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
        "shutdownTimeoutMs"
      ),
    })
  }

  /** Acquires maintenance ownership and starts catch-up without blocking the host from listening. */
  async start(): Promise<OntologyMaintenanceHandle> {
    if (this.stopping) await this.stopping
    const owner = Symbol("ontology-maintenance-owner")
    const startsHosting = this.owners.size === 0
    this.owners.add(owner)
    if (startsHosting) this.loop.start()

    let released = false
    return {
      stop: async () => {
        if (released) return
        released = true
        this.owners.delete(owner)
        if (this.owners.size === 0) await this.stopLoop()
      },
    }
  }

  /** Runs one coalesced pass. Exposed for deterministic hosting and tests. */
  runNow(): Promise<void> {
    return this.loop.runNow()
  }

  /** Force-stops every owner; used during provider shutdown. */
  async stop(): Promise<void> {
    this.owners.clear()
    await this.stopLoop()
  }

  /**
   * Reads what storage holds, not what this process saw: the API answers this and runs no pass, so
   * the heartbeat is what tells it whether anything does.
   */
  async getOperationalStatus(): Promise<OntologyOperationalStatus> {
    const { projectId, storage } = this
    const [heartbeats, lag] = await Promise.all([
      storage.maintenanceHeartbeats?.list({ projectId }) ?? [],
      storage.events.readers.lag({ projectId, reader: ORCHESTRATOR_READER }),
    ])

    return operationalStatus({ heartbeats, lag, now: this.now() })
  }

  /**
   * Moves what an earlier version left in its outbox into the event log. The event log runs it
   * before anything takes a place in it, and every pass runs it again: see `outbox-upgrade.ts`.
   */
  moveOutboxToEventLog(signal?: AbortSignal): Promise<void> {
    return moveOutboxToEventLog({
      projectId: this.projectId,
      storage: this.storage,
      ruleProperties: this.ruleProperties,
      signal,
    })
  }

  async runPass(signal: AbortSignal): Promise<void> {
    const failures: unknown[] = []

    await captureFailure(() => this.moveOutboxToEventLog(signal), failures)
    const vectorIndexing = this.vectorIndexing
    if (vectorIndexing) await captureFailure(() => vectorIndexing.drain(), failures)
    await this.cleanupExpiredRows(this.now(), failures, signal)

    if (failures.length > 0) throw new AggregateError(failures, "Maintenance pass failed.")
  }

  /** Forgets the events and what runs logged, past their retention. */
  private async trimLogs(failures: unknown[]): Promise<void> {
    await captureFailure(
      () =>
        this.storage.events.trim({
          projectId: this.projectId,
          maxAgeMs: DEFAULT_EVENTS_RETENTION_MS,
          maxBytes: DEFAULT_EVENTS_MAX_BYTES,
          maxUnreadBytes: DEFAULT_EVENTS_MAX_UNREAD_BYTES,
        }),
      failures
    )
    await captureFailure(async () => this.logs?.trim(), failures)
  }

  private async cleanupExpiredRows(
    started: Date,
    failures: unknown[],
    signal: AbortSignal
  ): Promise<void> {
    if (started.getTime() >= this.trimsAt) {
      const failed = failures.length
      await this.trimLogs(failures)
      if (failures.length === failed) this.trimsAt = started.getTime() + TRIM_INTERVAL_MS
    }
    await captureFailure(() => this.purgeRetiredSources(started, signal), failures)
    const uploads = this.storage.fileUploadSessions
    if (uploads) {
      // Retire abandoned uploads first: the store never reaps one that is still pending.
      await captureFailure(() => this.retireAbandonedUploads(uploads, started, failures), failures)
      await captureFailure(() => uploads.cleanupExpired(started), failures)
    }
    const downloads = this.storage.fileDownloadGrants
    if (downloads) {
      await captureFailure(
        () =>
          downloads.deleteExpired({
            projectId: this.projectId,
            expiredBefore: new Date(started.getTime() - EXPIRED_FILE_DOWNLOAD_RETENTION_MS),
            limit: this.cleanupLimit,
          }),
        failures
      )
    }

    // A frame grant lasts an hour; nothing reads one after it expires.
    const artifacts = this.storage.artifacts
    if (artifacts) {
      await captureFailure(
        () =>
          artifacts.deleteExpiredFrameGrants({
            projectId: this.projectId,
            expiredBefore: started,
            limit: this.cleanupLimit,
          }),
        failures
      )
    }
  }

  /** Deletes what an earlier release left, batch after batch, until done or the pass runs long. */
  private async purgeRetiredSources(started: Date, signal: AbortSignal): Promise<void> {
    const { sources } = this.storage.ontology
    if (!sources.purgeRetired) return

    while (true) {
      const purged = await sources.purgeRetired({
        projectId: this.projectId,
        limit: SOURCE_PURGE_BATCH,
      })
      if (purged < SOURCE_PURGE_BATCH || this.passedInterval(started) || signal.aborted) return
    }
  }

  private passedInterval(started: Date): boolean {
    return this.now().getTime() - started.getTime() >= this.intervalMs
  }

  private async retireAbandonedUploads(
    uploads: FileUploadSessionStore,
    now: Date,
    failures: unknown[]
  ): Promise<void> {
    const abandoned = await uploads.listAbandoned({
      projectId: this.projectId,
      now: new Date(now.getTime() - ABANDONED_UPLOAD_SWEEP_DELAY_MS),
      limit: this.cleanupLimit,
    })
    for (const session of abandoned) {
      await captureFailure(() => this.retireAbandonedUpload(uploads, session, now), failures)
    }
  }

  /**
   * Releases one abandoned upload's provider-side parts, then makes its row terminal so
   * `cleanupExpired` can reap it. Throwing records a pass failure and moves on to the next.
   */
  private async retireAbandonedUpload(
    uploads: FileUploadSessionStore,
    session: FileUploadSession,
    now: Date
  ): Promise<void> {
    const blobStorage = this.blobStorage
    const providerUpload = session.providerUpload
    let abortFailure: unknown
    if (providerUpload && blobStorage && supportsDirectUpload(blobStorage)) {
      try {
        await blobStorage.abortUpload({
          uploadId: session.id,
          stagingKey: providerUpload.stagingKey,
          ...(providerUpload.providerUploadId === undefined
            ? {}
            : { providerUploadId: providerUpload.providerUploadId }),
        })
      } catch (error) {
        // Retry on later passes for a bounded time. After that the bucket lifecycle rule owns
        // the parts: a row that can never be aborted would hold a slot in every pass's limit.
        if (now.getTime() - session.expiresAt.getTime() < ABANDONED_UPLOAD_ABORT_GRACE_MS)
          throw error
        abortFailure = error
      }
    }

    try {
      await uploads.abort(session.id)
    } catch (error) {
      // Another pass, or the client, aborted it first.
      if (!(error instanceof FileUploadSessionError && error.reason === "already_aborted")) {
        throw error
      }
    }
    if (abortFailure !== undefined) throw abortFailure
  }

  private stopLoop(): Promise<void> {
    if (this.stopping) return this.stopping

    this.stopping = this.loop.stop().finally(() => {
      this.stopping = null
    })
    return this.stopping
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`[Sixb] Ontology maintenance ${name} must be a positive integer.`)
  }
  return value
}

function nonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`[Sixb] Ontology maintenance ${name} must be a nonnegative integer.`)
  }
  return value
}

function assertNonblank(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new Error(`[Sixb] Ontology maintenance ${name} must not be blank.`)
  }
}

async function captureFailure(run: () => Promise<unknown>, failures: unknown[]): Promise<void> {
  try {
    await run()
  } catch (error) {
    failures.push(error)
  }
}
