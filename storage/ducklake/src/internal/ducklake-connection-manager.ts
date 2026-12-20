import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions } from "../types"
import {
  isCatalogBeingCreated,
  isCatalogConnectionLost,
  isServerCatalog,
  localCatalogCoordinationKey,
} from "./catalog-key"
import type { DuckDbReader } from "./duckdb-reader"
import {
  createDuckDbRuntime,
  type DuckDbExclusiveRuntime,
  type DuckDbQueryRuntime,
  type DuckDbRuntime,
  type DuckDbSession,
  installDuckLakeExtensions,
  setupDuckLake,
} from "./duckdb-runtime"
import { DuckLakeReadGate } from "./ducklake-read-gate"
import { resolveMaxConcurrentOperations } from "./lake-limits"
import {
  buildAttachStatements,
  buildDetachStatements,
  duckLakeAlias,
  quoteIdentifier,
  withoutCatalogSecrets,
} from "./sql"

export interface DuckLakeAttachedRuntimeLease {
  readonly runtime: DuckDbRuntime
  release(): Promise<void>
}

/**
 * How much the copies of the catalog DuckLake keeps may grow before the catalog detaches (see
 * `freeOutgrownCatalogCache`). A copy of 155 tables and 2,500 columns takes 1.7 MB, so the
 * default holds about 40 of them, and freeing them costs one detach, then one attach and one read
 * of the catalog for the next operation.
 */
const DEFAULT_MAX_CATALOG_CACHE_BYTES = 64 * 1024 * 1024

/** The waits before each rerun of `rerunWhenConnectionLost`: about 3.5 seconds in all. */
const CATALOG_RERUN_DELAYS_MS = [0, 100, 250, 500, 1_000, 1_500]

/**
 * Owns DuckDB/DuckLake runtime lifecycle for DuckLakeStorage.
 *
 * A storage instance owns one DuckDB runtime and at most one DuckLake
 * attachment. The runtime starts unattached so construction and non-lake setup
 * do not immediately open DuckLake metadata connections; reads and commits
 * attach lazily through `attachedRuntime()`.
 *
 * The attachment belongs to the whole DuckDB instance, so every connection sees it attached or
 * not. Each lake operation holds a lease on it (see `acquireAttachedRuntime`): on a PostgreSQL
 * catalog, leases are shared and their operations run at once, each on its own connection; what
 * attaches or detaches takes it alone.
 */
export class DuckLakeConnectionManager {
  private runtimePromise: Promise<DuckDbRuntime> | undefined
  private installExtensionsPromise: Promise<void> | undefined
  private attachPromise: Promise<void> | undefined
  private refreshPromise: Promise<void> | undefined
  // DETACH/ATTACH must never run under an operation: it would see the DuckLake alias disappear
  // between its queries, or a transaction lose its catalog.
  private readonly attachment = new AttachmentLock()
  /**
   * A PostgreSQL catalog's leases share the attachment. A local catalog's are all exclusive: it
   * detaches after each commit to see other processes' (and after every operation for a DuckDB
   * file, which one process at a time may open), and its commits take a lock of their own. So are
   * a Quack catalog's, on its one connection (see the constructor).
   */
  private readonly sharesAttachment: boolean
  /** Operations the runtime runs at once. */
  readonly maxConcurrentOperations: number
  private observedLocalCatalogGeneration: number
  private attached = false
  private closed = false
  private closePromise: Promise<void> | undefined
  private pinnedReaders = 0
  private refreshRequested = false
  /** A Quack catalog's server lost this runtime's connections; the next lease attaches again. */
  private reattachRequested = false
  /** DuckDB's object cache as this attachment was made: nothing attaching anew would free. */
  private catalogCacheFloor = 0
  /**
   * DuckDB's object cache at the end of the first lease that read the catalog on this attachment:
   * the copy in use, and whatever else DuckDB keeps there. Unset until then.
   */
  private catalogCacheBaseline: number | undefined
  private catalogCacheWarned = false
  private readonly shutdown = new AbortController()
  private readonly reads = new DuckLakeReadGate()
  private readonly maxStreamingReads: number
  private readonly maxCatalogCacheBytes: number | false

  constructor(private readonly options: DuckLakeStorageOptions) {
    this.observedLocalCatalogGeneration = currentLocalCatalogGeneration(options)
    this.maxStreamingReads = options.maxStreamingReads ?? 4
    if (!Number.isSafeInteger(this.maxStreamingReads) || this.maxStreamingReads < 1) {
      throw new LakeStorageError("[SixbDuckLake] maxStreamingReads must be a positive integer.")
    }
    const idleMs = options.duckdb?.releaseMemoryAfterIdleMs
    if (idleMs !== undefined && idleMs !== false && !(Number.isFinite(idleMs) && idleMs >= 0)) {
      throw new LakeStorageError(
        "[SixbDuckLake] duckdb.releaseMemoryAfterIdleMs must be a non-negative number or false."
      )
    }

    const cacheBytes = options.duckdb?.maxCatalogCacheBytes
    if (
      cacheBytes !== undefined &&
      cacheBytes !== false &&
      !(Number.isFinite(cacheBytes) && cacheBytes >= 0)
    ) {
      throw new LakeStorageError(
        "[SixbDuckLake] duckdb.maxCatalogCacheBytes must be a non-negative number or false."
      )
    }
    this.maxCatalogCacheBytes = cacheBytes ?? DEFAULT_MAX_CATALOG_CACHE_BYTES
    this.sharesAttachment = options.catalog.type === "postgres"
    // The runtime's own limit, not only the leases': what runs without a lease takes its turn too.
    this.maxConcurrentOperations = resolveMaxConcurrentOperations(options)
  }

  async acquireRead(signal?: AbortSignal): Promise<{
    readonly signal: AbortSignal
    readonly release: () => void
  }> {
    this.assertOpen()
    const combined = this.untilShutdown(signal)
    return { signal: combined, release: await this.reads.acquire(combined) }
  }

  private async nativeReaderLimit(runtime: DuckDbRuntime): Promise<number> {
    // A Quack server answers each query on its own; nothing to pool.
    if (this.options.catalog.type === "duckdb" || this.options.catalog.type === "quack") {
      return this.maxStreamingReads
    }
    // SQLite metadata transactions keep a read lock for the native stream's lifetime.
    // Unknown/custom catalogs use bounded queries too, without assuming their locking behavior.
    if (this.options.catalog.type !== "postgres") return 0
    const [setting] = await runtime.query(
      "SELECT current_setting('pg_pool_max_connections') AS value"
    )
    const budget = Number(setting?.value)
    // Reserve metadata/write headroom, including transient leases from bounded scans. A
    // four-connection pool must stay paged: one paused native cursor can still starve an append.
    // The extension can exceed its cache limit; this is not a server-wide connection guarantee.
    return Number.isFinite(budget) ? Math.min(this.maxStreamingReads, Math.max(0, budget - 4)) : 0
  }

  /** Caller holds an attachment lease until this query has started. */
  async openReader(
    runtime: DuckDbRuntime,
    sql: string,
    signal: AbortSignal,
    releaseRead: () => void
  ): Promise<DuckDbReader | null> {
    const limit = await this.nativeReaderLimit(runtime)
    signal.throwIfAborted()
    if (this.pinnedReaders >= limit) return null
    this.pinnedReaders++
    let starting = true
    let released = false
    const onClose = async () => {
      if (released) return
      released = true
      this.pinnedReaders--
      if (signal.aborted || this.closed) releaseRead()
      // On startup failure the caller still holds its lease and will detach on release.
      if (starting || this.closed) return
      await this.settleAfterPinnedRead()
    }
    try {
      return await runtime.openReader(sql, { signal, onClose })
    } catch (error) {
      if (isCatalogConnectionLost(error)) this.reattachRequested = true
      await onClose()
      throw error
    } finally {
      starting = false
    }
  }

  /**
   * Runs `run` on a connection of its own, which holds the attachment and a read, as an open
   * reader does, but not the attachment lock: the lake's other work goes on beside it, and file
   * deletion waits for it. For long catalog work of several statements, such as copying a branch.
   */
  async withDedicatedConnection<T>(
    run: (runtime: DuckDbExclusiveRuntime) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const read = await this.acquireRead(signal)
    let runtime: DuckDbRuntime
    try {
      const lease = await this.acquireAttachedRuntime()
      runtime = lease.runtime
      this.pinnedReaders++
      await lease.release()
    } catch (error) {
      read.release()
      throw error
    }

    try {
      return await runtime.withConnection(run)
    } finally {
      this.pinnedReaders--
      read.release()
      if (!this.closed) {
        await this.settleAfterPinnedRead()
      }
    }
  }

  /**
   * What a reader or a dedicated connection held back while it read the catalog: a reset, and
   * freeing the catalog copies, which detach. A shared attachment is taken alone only for them.
   */
  private async settleAfterPinnedRead(): Promise<void> {
    if (this.sharesAttachment && !this.refreshRequested) {
      await this.freeOutgrownCatalogCacheShared()
      return
    }

    await this.withAttachmentLock(async () => {
      if (this.pinnedReaders === 0 && this.refreshRequested) await this.resetRuntimeUnlocked()
      await this.detachCatalogAfterLease()
    })
  }

  /** Throws `DuckLakeReadsBusy` when reads stay open past the gate's wait. */
  async withMaintenanceRuntime<T>(
    signal: AbortSignal | undefined,
    run: (runtime: DuckDbExclusiveRuntime) => Promise<T>
  ): Promise<T> {
    return this.reads.withMaintenance(this.untilShutdown(signal), () =>
      this.withAttachedConnection(run, { exclusive: true })
    )
  }

  private untilShutdown(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal
  }

  assertOpen(): void {
    if (this.closed) {
      throw new LakeStorageError("[SixbDuckLake] DuckLakeStorage is closed.")
    }
  }

  async runtime(): Promise<DuckDbRuntime> {
    this.assertOpen()

    if (this.runtimePromise === undefined) {
      const runtimePromise = this.createRuntime().catch((error) => {
        if (this.runtimePromise === runtimePromise) {
          this.runtimePromise = undefined
        }
        throw error
      })
      this.runtimePromise = runtimePromise
    }

    return this.runtimePromise
  }

  async attachedRuntime(): Promise<DuckDbRuntime> {
    const runtime = await this.runtime()
    await this.ensureAttached(runtime)
    return runtime
  }

  async withAttachedRuntime<T>(run: (runtime: DuckDbRuntime) => Promise<T>): Promise<T> {
    return this.rerunWhenConnectionLost(async () => {
      const lease = await this.acquireAttachedRuntime()
      try {
        return await run(lease.runtime)
      } finally {
        await lease.release()
      }
    })
  }

  /**
   * A lease on the attached catalog, until `release()`. Shared leases run together; an exclusive
   * one runs alone, after those before it, for what changes the attachment or the whole catalog.
   * Only a PostgreSQL catalog's leases share it (see `sharesAttachment`). The lease ends before a
   * streaming read yields rows: an open reader only keeps the attachment.
   */
  async acquireAttachedRuntime(
    options: { readonly exclusive?: boolean } = {}
  ): Promise<DuckLakeAttachedRuntimeLease> {
    this.assertOpen()
    const exclusive = options.exclusive === true || !this.sharesAttachment

    // A shared lease cannot attach again under the others: that takes the attachment alone.
    if (!exclusive && this.reattachRequested) {
      await this.withAttachmentLock(() => this.reattachIfRequestedUnlocked())
    }

    const releaseLock = await this.attachment.acquire(exclusive)
    let released = false
    const release = async () => {
      if (released) {
        return
      }

      released = true
      if (!exclusive) {
        releaseLock()
        await this.freeOutgrownCatalogCacheShared()
        return
      }

      try {
        await this.detachCatalogAfterLease()
      } finally {
        releaseLock()
      }
    }

    try {
      if (exclusive) {
        await this.reattachIfRequestedUnlocked()
        await this.refreshForExternalChangesUnlocked()
      }
      const runtime = await this.attachedRuntime()
      return { runtime, release }
    } catch (error) {
      await release()
      throw error
    }
  }

  /**
   * Runs `run` attached, on one connection it has to itself: the session's when given, where its
   * staged rows are. `exclusive` keeps this provider's other lake operations out meanwhile.
   */
  async withAttachedConnection<T>(
    run: (runtime: DuckDbExclusiveRuntime) => Promise<T>,
    options: { readonly exclusive?: boolean; readonly session?: DuckDbSession } = {}
  ): Promise<T> {
    return this.rerunWhenConnectionLost(async () => {
      const lease = await this.acquireAttachedRuntime(options)
      try {
        return await lease.runtime.withExclusive(run, options.session)
      } finally {
        await lease.release()
      }
    })
  }

  private async reattachIfRequestedUnlocked(): Promise<void> {
    if (this.reattachRequested) {
      this.reattachRequested = false
      await this.resetRuntimeUnlocked()
    }
  }

  /**
   * Runs `work` again, attached anew, when a Quack catalog's server lost its connection (after a
   * restart, or when another process upgraded the catalog meanwhile), or while another process is
   * still creating the catalog. The server ran none of the statement that failed, and every unit of
   * work here reads, or writes in one transaction that rolled back, so a rerun stores nothing
   * twice. Staged rows outlive the reattach.
   *
   * A lost connection needs one rerun. Creating a catalog is many statements, and the processes
   * that found it empty at once keep tripping over each other's until one finishes, so each rerun
   * waits longer than the last (`CATALOG_RERUN_DELAYS_MS`) before the error is left to the caller.
   */
  private async rerunWhenConnectionLost<T>(work: () => Promise<T>): Promise<T> {
    for (let rerun = 0; ; rerun++) {
      try {
        return await work()
      } catch (error) {
        const delayMs = CATALOG_RERUN_DELAYS_MS[rerun]
        const quackCatalogUnsettled =
          this.options.catalog.type === "quack" && isCatalogBeingCreated(error)
        if (delayMs === undefined || !(isCatalogConnectionLost(error) || quackCatalogUnsettled)) {
          throw error
        }

        this.reattachRequested = true
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
    }
  }

  /**
   * A session to stage a write's rows on: DuckDB temp tables belong to their connection, and the
   * commit runs on the same one.
   */
  async stagingSession(): Promise<DuckDbSession> {
    const runtime = await this.runtime()

    if (!isServerCatalog(this.options.catalog)) {
      // Local catalogs can keep stale attached metadata when another provider
      // commits while this write session is open. Stage rows unattached so the
      // later exclusive commit attaches fresh without losing temp tables.
      await this.detachRuntime()
    }

    return runtime.openSession()
  }

  /**
   * Create the one runtime owned by this manager. Setup loads extensions,
   * secrets, setup SQL, and pre-attach Postgres pool settings, but deliberately
   * leaves DuckLake unattached until `attachedRuntime()` is needed.
   */
  async createRuntime(): Promise<DuckDbRuntime> {
    this.assertOpen()

    const runtime = await createDuckDbRuntime(this.options.duckdb, this.maxConcurrentOperations)
    try {
      await this.ensureExtensionsInstalled(runtime)
      await setupDuckLake(runtime, this.options, {
        attach: false,
        installExtensions: false,
      })
      // Projection checkpoints use physical offsets. Reapply this after caller setup SQL so it
      // cannot weaken immutable snapshot ordering, including after runtime recreation.
      await runtime.run("SET preserve_insertion_order = true")
      return runtime
    } catch (error) {
      await this.closeRuntime(runtime, { detach: false })
      throw error
    }
  }

  async resetRuntime(): Promise<void> {
    await this.withAttachmentLock(() => this.resetRuntimeUnlocked())
  }

  private async resetRuntimeUnlocked(): Promise<void> {
    if (this.pinnedReaders > 0) {
      this.refreshRequested = true
      return
    }
    this.refreshRequested = false
    const runtimePromise = this.runtimePromise
    if (runtimePromise === undefined) {
      return
    }

    if (this.attachPromise !== undefined) {
      await this.attachPromise
    }

    if (!this.attached) {
      return
    }

    // An attach that fails keeps the runtime when it can (see `keepRuntimeAfterFailedAttach`):
    // the runtime stays this manager's, unattached, and this reset still fails.
    let failedButKept: { readonly error: unknown } | undefined
    let refreshedPromise: Promise<DuckDbRuntime>
    refreshedPromise = runtimePromise
      .then(async (runtime) => {
        try {
          await this.refreshAttachedRuntime(runtime)
          this.attached = true
          return runtime
        } catch (error) {
          this.attached = false
          if (!(await this.keepRuntimeAfterFailedAttach(runtime))) {
            throw error
          }
          failedButKept = { error }
          return runtime
        }
      })
      .catch((error) => {
        if (this.runtimePromise === refreshedPromise) {
          this.runtimePromise = undefined
        }
        throw error
      })

    this.attached = false
    this.runtimePromise = refreshedPromise
    await refreshedPromise
    if (failedButKept !== undefined) {
      throw failedButKept.error
    }
  }

  async refreshForExternalChanges(): Promise<void> {
    if (isServerCatalog(this.options.catalog)) {
      return
    }

    if (!this.needsLocalCatalogRefresh()) {
      return
    }

    if (this.refreshPromise === undefined) {
      let refreshPromise: Promise<void>
      refreshPromise = this.withAttachmentLock(() =>
        this.refreshForExternalChangesUnlocked()
      ).finally(() => {
        if (this.refreshPromise === refreshPromise) {
          this.refreshPromise = undefined
        }
      })
      this.refreshPromise = refreshPromise
    }

    await this.refreshPromise
  }

  markLocalCatalogChanged(): void {
    if (isServerCatalog(this.options.catalog)) {
      return
    }

    this.observedLocalCatalogGeneration = incrementLocalCatalogGeneration(this.options)
  }

  async detachLocalCatalogAfterCommit(runtime: DuckDbQueryRuntime): Promise<void> {
    if (isServerCatalog(this.options.catalog)) {
      return
    }

    try {
      if (this.pinnedReaders === 0) {
        await runtime.run(`DETACH ${quoteIdentifier(duckLakeAlias(this.options))}`)
        this.attached = false
      }
    } catch {
      // The commit already succeeded. Keep the original write result and let a
      // later refresh/close retry detaching this local catalog if needed.
    } finally {
      this.markLocalCatalogChanged()
    }
  }

  private async refreshForExternalChangesUnlocked(): Promise<void> {
    const generation = currentLocalCatalogGeneration(this.options)
    if (this.observedLocalCatalogGeneration === generation) {
      return
    }

    await this.resetRuntimeUnlocked()

    this.observedLocalCatalogGeneration = generation
  }

  private needsLocalCatalogRefresh(): boolean {
    return this.observedLocalCatalogGeneration !== currentLocalCatalogGeneration(this.options)
  }

  close(): Promise<void> {
    this.closePromise ??= this.finishClose()
    return this.closePromise
  }

  private async finishClose(): Promise<void> {
    this.closed = true
    this.shutdown.abort(new LakeStorageError("[SixbDuckLake] DuckLakeStorage is closed."))

    const runtimePromise = this.runtimePromise
    this.runtimePromise = undefined
    await this.closeRuntimePromise(runtimePromise, {
      // For Postgres catalogs, the DuckDB Postgres extension owns the attached
      // pool. Explicit DETACH can briefly create or retain another backend;
      // closing the DuckDB runtime is the tighter shutdown path. It closes a
      // Quack catalog's connections too.
      detach: this.attached && !isServerCatalog(this.options.catalog),
    })
    this.attached = false
  }

  private async ensureAttached(runtime: DuckDbRuntime): Promise<void> {
    this.assertOpen()

    if (this.attached) {
      return
    }

    if (this.attachPromise === undefined) {
      const runtimePromise = this.runtimePromise
      let attachPromise: Promise<void>
      attachPromise = this.attachRuntime(runtime)
        .then(() => {
          this.attached = true
        })
        .catch(async (error) => {
          if (
            !(await this.keepRuntimeAfterFailedAttach(runtime)) &&
            this.runtimePromise === runtimePromise
          ) {
            this.runtimePromise = undefined
          }
          throw error
        })
        .finally(() => {
          if (this.attachPromise === attachPromise) {
            this.attachPromise = undefined
          }
        })
      this.attachPromise = attachPromise
    }

    await this.attachPromise
  }

  /**
   * Keeps a runtime whose catalog could not attach, and with it the rows open writes staged on it
   * (DuckDB temp tables): it detaches whatever the attachment left behind, and the next lease
   * attaches again. A catalog server that is briefly unreachable then fails only the operations
   * that needed it. A runtime that cannot even detach is closed, and the next lease starts anew;
   * this returns false for it, and the caller forgets it.
   */
  private async keepRuntimeAfterFailedAttach(runtime: DuckDbRuntime): Promise<boolean> {
    try {
      await runtime.runStatements(buildDetachStatements(this.options, { ifAttached: true }))
      return true
    } catch {
      // The attach's own error is the one to report.
      await this.closeRuntime(runtime, { detach: false }).catch(() => {})
      return false
    }
  }

  private async ensureExtensionsInstalled(runtime: DuckDbRuntime): Promise<void> {
    if (this.installExtensionsPromise === undefined) {
      const installExtensionsPromise = installDuckLakeExtensions(runtime, this.options).catch(
        (error) => {
          if (this.installExtensionsPromise === installExtensionsPromise) {
            this.installExtensionsPromise = undefined
          }
          throw error
        }
      )
      this.installExtensionsPromise = installExtensionsPromise
    }

    await this.installExtensionsPromise
  }

  private async attachRuntime(runtime: DuckDbRuntime): Promise<void> {
    await runtime.runStatements(buildAttachStatements(this.options))
    await this.measureCatalogCacheFloor(runtime)
  }

  private async refreshAttachedRuntime(runtime: DuckDbRuntime): Promise<void> {
    await runtime.runStatements([
      ...buildDetachStatements(this.options),
      ...buildAttachStatements(this.options),
    ])
    await this.measureCatalogCacheFloor(runtime)
  }

  /** Starts measuring the copies a new attachment caches (see `freeOutgrownCatalogCache`). */
  private async measureCatalogCacheFloor(runtime: DuckDbRuntime): Promise<void> {
    this.catalogCacheBaseline = undefined
    this.catalogCacheFloor = 0

    if (this.budgetsCatalogCache()) {
      // The catalog is attached whatever this reads. Unreadable, the cache is reported when the
      // next lease ends.
      this.catalogCacheFloor = await runtime.objectCacheBytes().catch(() => 0)
    }
  }

  /** A DuckDB-file catalog detaches after every lease, which frees what it cached. */
  private budgetsCatalogCache(): boolean {
    return this.maxCatalogCacheBytes !== false && this.options.catalog.type !== "duckdb"
  }

  private async detachRuntime(): Promise<void> {
    await this.withAttachmentLock(() => this.detachRuntimeUnlocked())
  }

  private async detachCatalogAfterLease(): Promise<void> {
    if (!this.attached || this.pinnedReaders > 0) {
      return
    }

    if (this.options.catalog.type !== "duckdb") {
      await this.freeOutgrownCatalogCacheUnlocked()
      return
    }

    try {
      await this.detachRuntimeUnlocked()
    } catch {
      // DuckDB-backed DuckLake catalogs are single-client local catalogs. If
      // cleanup cannot detach, discard this runtime so the next operation
      // starts from an unattached connection instead of keeping stale metadata.
      await this.discardRuntimeUnlocked()
    }
  }

  /**
   * Detaches the catalog once the copies of it DuckLake cached outgrew
   * `duckdb.maxCatalogCacheBytes`, which frees them; the next lease attaches it again. Staged rows
   * and open change reads are DuckDB temp tables, and outlive it.
   *
   * DuckLake keeps a copy of the whole catalog, every table and column, for each schema version
   * an attachment reads, until it detaches. Any process creating or altering a table makes one,
   * as does a version that claims its table (see the write coordinator), and a read of an older
   * version loads the one it was written under. A catalog that stays attached, as one on a server
   * does for the life of the process, would otherwise keep them all: DuckDB evicts them only once
   * its buffer pool is full, so they grow up to `memory_limit`, taking that memory from queries.
   *
   * Growth is measured from the first lease that read the catalog on this attachment. The copy in
   * use then never counts, even when a lease that loads none, such as a read of the catalog's own
   * tables, comes first: a catalog whose one copy is larger than the budget detaches once per
   * schema version, not after every lease.
   *
   * Only detaching happens here, at the end of a lease whose work is done, and it does not need the
   * catalog's server. Attaching again is left to the next lease, which needs the catalog anyway: a
   * catalog that is unreachable then fails that lease as it would have, and the runtime, with the
   * rows open writes staged on it, stays (see `keepRuntimeAfterFailedAttach`). An open reader
   * still needs the catalog, so the copies stay until none is left.
   *
   * The caller holds the attachment alone.
   */
  private async freeOutgrownCatalogCacheUnlocked(): Promise<void> {
    try {
      if (await this.catalogCacheOutgrown()) {
        await this.detachRuntimeUnlocked()
      }
    } catch (error) {
      // The lease's work is done: never fail it for this. The next lease tries again.
      this.warnCatalogCacheOnce(error)
    }
  }

  /** After a shared lease: measured beside the others, and detached alone only once outgrown. */
  private async freeOutgrownCatalogCacheShared(): Promise<void> {
    let outgrown: boolean
    try {
      outgrown = await this.catalogCacheOutgrown()
    } catch (error) {
      this.warnCatalogCacheOnce(error)
      return
    }

    if (outgrown) {
      await this.withAttachmentLock(() => this.freeOutgrownCatalogCacheUnlocked())
    }
  }

  private async catalogCacheOutgrown(): Promise<boolean> {
    const budget = this.maxCatalogCacheBytes
    if (budget === false || this.closed || !this.attached || this.pinnedReaders > 0) {
      return false
    }

    const runtime = await this.runtime()
    const cached = await runtime.objectCacheBytes()

    if (this.catalogCacheBaseline === undefined) {
      if (cached > this.catalogCacheFloor) {
        this.catalogCacheBaseline = cached
      }
      return false
    }

    return cached - this.catalogCacheBaseline > budget
  }

  private warnCatalogCacheOnce(error: unknown): void {
    if (this.closed || this.catalogCacheWarned) {
      return
    }

    this.catalogCacheWarned = true
    const reason = withoutCatalogSecrets(
      error instanceof Error ? error.message : String(error),
      this.options.catalog
    )
    console.warn(
      `[SixbDuckLake] Could not free the catalog copies DuckLake cached (${reason}). The next operation tries again.`
    )
  }

  // Close and forget the current runtime so the next `runtime()` builds a fresh
  // connection with default session state. Unlike `resetRuntimeUnlocked()`,
  // which DETACH/ATTACHes the same connection, this drops the connection
  // entirely -- the only way to clear a leaked session pragma.
  private async discardRuntimeUnlocked(): Promise<void> {
    const runtimePromise = this.runtimePromise
    this.runtimePromise = undefined
    this.attached = false
    await this.closeRuntimePromise(runtimePromise, { detach: false }).catch(() => {})
  }

  private async detachRuntimeUnlocked(): Promise<void> {
    if (this.pinnedReaders > 0) return
    if (this.attachPromise !== undefined) {
      await this.attachPromise
    }

    if (!this.attached) {
      return
    }

    const runtime = await this.runtime()
    await runtime.runStatements(buildDetachStatements(this.options))
    this.attached = false
  }

  /** Runs `run` holding the attachment alone. */
  private async withAttachmentLock<T>(run: () => Promise<T>): Promise<T> {
    const releaseLock = await this.attachment.acquire(true)
    try {
      return await run()
    } finally {
      releaseLock()
    }
  }

  private async closeRuntimePromise(
    runtimePromise: Promise<DuckDbRuntime> | undefined,
    options: { readonly detach: boolean }
  ): Promise<void> {
    if (runtimePromise === undefined) {
      return
    }

    let runtime: DuckDbRuntime
    try {
      runtime = await runtimePromise
    } catch {
      // createRuntime/attachRuntime already close partially-initialized
      // runtimes before rejecting. Swallowing here keeps close/reset
      // idempotent while preserving the original operation error.
      return
    }

    await this.closeRuntime(runtime, options)
  }

  private async closeRuntime(
    runtime: DuckDbRuntime,
    options: { readonly detach: boolean }
  ): Promise<void> {
    try {
      await runtime.stopReaders()
      if (options.detach) {
        try {
          await runtime.run(`DETACH ${quoteIdentifier(duckLakeAlias(this.options))}`)
        } catch {
          // Detaching a partially initialized or failed catalog can fail; still close the engine.
        }
      }
    } finally {
      await runtime.close()
    }
  }
}

/**
 * Leases on the attachment: shared ones run together, an exclusive one alone, in the order they
 * asked. An exclusive lease that waits holds back the shared ones that ask after it.
 */
class AttachmentLock {
  private shared = 0
  private exclusive = false
  private readonly waiting: { readonly exclusive: boolean; readonly grant: () => void }[] = []

  acquire(exclusive: boolean): Promise<() => void> {
    return new Promise((resolve) => {
      this.waiting.push({ exclusive, grant: () => resolve(this.releaser(exclusive)) })
      this.grantWaiting()
    })
  }

  private releaser(exclusive: boolean): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      if (exclusive) this.exclusive = false
      else this.shared--
      this.grantWaiting()
    }
  }

  private grantWaiting(): void {
    for (let next = this.waiting[0]; next !== undefined; next = this.waiting[0]) {
      if (this.exclusive || (next.exclusive && this.shared > 0)) return

      this.waiting.shift()
      if (next.exclusive) this.exclusive = true
      else this.shared++
      next.grant()
    }
  }
}

// Local catalog tests commonly create multiple DuckLakeStorage instances in one
// process. DuckLake/Postgres handles cross-connection visibility itself; local
// file catalogs need this in-process signal so peers refresh after Sixb writes.
const localCatalogGenerations = new Map<string, number>()

function currentLocalCatalogGeneration(options: DuckLakeStorageOptions): number {
  const key = localCatalogCoordinationKey(options)
  return key === undefined ? 0 : (localCatalogGenerations.get(key) ?? 0)
}

function incrementLocalCatalogGeneration(options: DuckLakeStorageOptions): number {
  const key = localCatalogCoordinationKey(options)
  if (key === undefined) {
    return 0
  }

  const nextGeneration = (localCatalogGenerations.get(key) ?? 0) + 1
  localCatalogGenerations.set(key, nextGeneration)
  return nextGeneration
}
