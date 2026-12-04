import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions } from "../types"
import {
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
  installDuckLakeExtensions,
  setupDuckLake,
} from "./duckdb-runtime"
import { DuckLakeReadGate } from "./ducklake-read-gate"
import { buildAttachStatements, buildDetachStatements, duckLakeAlias, quoteIdentifier } from "./sql"

export interface DuckLakeAttachedRuntimeLease {
  readonly runtime: DuckDbRuntime
  release(): Promise<void>
}

/**
 * Owns DuckDB/DuckLake runtime lifecycle for DuckLakeStorage.
 *
 * A storage instance owns one DuckDB runtime and at most one DuckLake
 * attachment. The runtime starts unattached so construction and non-lake setup
 * do not immediately open DuckLake metadata connections; reads and commits
 * attach lazily through `attachedRuntime()`.
 */
export class DuckLakeConnectionManager {
  private runtimePromise: Promise<DuckDbRuntime> | undefined
  private installExtensionsPromise: Promise<void> | undefined
  private attachPromise: Promise<void> | undefined
  private refreshPromise: Promise<void> | undefined
  // Local catalogs need DETACH/ATTACH to refresh metadata visibility. Keep
  // those attachment changes outside whole read operations so a read cannot
  // observe the DuckLake alias disappearing between its metadata queries.
  private attachmentLock: Promise<void> = Promise.resolve()
  private observedLocalCatalogGeneration: number
  private attached = false
  private closed = false
  private closePromise: Promise<void> | undefined
  private runtimePoisoned = false
  private pinnedReaders = 0
  private refreshRequested = false
  /** A Quack catalog's server lost this runtime's connections; the next lease attaches again. */
  private reattachRequested = false
  private readonly shutdown = new AbortController()
  private readonly reads = new DuckLakeReadGate()
  private readonly maxStreamingReads: number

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
      if (signal.aborted || this.closed || this.runtimePoisoned) releaseRead()
      // On startup failure the caller still holds its lease and will detach on release.
      if (starting || this.closed || this.runtimePoisoned) return
      await this.withAttachmentLock(async () => {
        if (this.pinnedReaders === 0 && this.refreshRequested) await this.resetRuntimeUnlocked()
        await this.detachDuckDbCatalogAfterLease()
      })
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
        await this.withAttachmentLock(async () => {
          if (this.pinnedReaders === 0 && this.refreshRequested) await this.resetRuntimeUnlocked()
          await this.detachDuckDbCatalogAfterLease()
        })
      }
    }
  }

  /** Throws `DuckLakeReadsBusy` when reads stay open past the gate's wait. */
  async withMaintenanceRuntime<T>(
    signal: AbortSignal | undefined,
    run: (runtime: DuckDbExclusiveRuntime) => Promise<T>
  ): Promise<T> {
    return this.reads.withMaintenance(this.untilShutdown(signal), () =>
      this.withExclusiveAttached(run)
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

  async acquireAttachedRuntime(): Promise<DuckLakeAttachedRuntimeLease> {
    this.assertOpen()

    // Keep attachment changes and native-query preparation outside each other's critical section.
    // The lease ends before rows are yielded; an active reader only retains the attachment.
    const releaseLock = await this.acquireAttachmentLock()
    let released = false
    const release = async () => {
      if (released) {
        return
      }

      released = true
      try {
        if (this.runtimePoisoned) {
          await this.discardRuntimeUnlocked()
          this.runtimePoisoned = false
        } else {
          await this.detachDuckDbCatalogAfterLease()
        }
      } finally {
        releaseLock()
      }
    }

    try {
      if (this.reattachRequested) {
        this.reattachRequested = false
        await this.resetRuntimeUnlocked()
      }
      await this.refreshForExternalChangesUnlocked()
      const runtime = await this.attachedRuntime()
      return { runtime, release }
    } catch (error) {
      await release()
      throw error
    }
  }

  async withExclusiveAttached<T>(run: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    return this.rerunWhenConnectionLost(async () => {
      const lease = await this.acquireAttachedRuntime()
      try {
        return await lease.runtime.withExclusive(run)
      } finally {
        await lease.release()
      }
    })
  }

  /**
   * Runs `work` once more, attached again, when a Quack catalog's server lost its connection: after
   * a restart, or when another process created the catalog meanwhile. The server ran none of the
   * statement that failed, and every unit of work here reads, or writes in one transaction that
   * rolled back, so the rerun stores nothing twice. Staged rows outlive the reattach.
   */
  private async rerunWhenConnectionLost<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (!isCatalogConnectionLost(error)) {
        throw error
      }

      this.reattachRequested = true
      return work()
    }
  }

  async stagingRuntime(): Promise<DuckDbRuntime> {
    const runtime = await this.runtime()

    if (!isServerCatalog(this.options.catalog)) {
      // Local catalogs can keep stale attached metadata when another provider
      // commits while this write session is open. Stage rows unattached so the
      // later exclusive commit attaches fresh without losing temp tables.
      await this.detachRuntime()
    }

    return runtime
  }

  /**
   * Create the one runtime owned by this manager. Setup loads extensions,
   * secrets, setup SQL, and pre-attach Postgres pool settings, but deliberately
   * leaves DuckLake unattached until `attachedRuntime()` is needed.
   */
  async createRuntime(): Promise<DuckDbRuntime> {
    this.assertOpen()

    const runtime = await createDuckDbRuntime(this.options.duckdb)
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
    const releaseLock = await this.acquireAttachmentLock()
    try {
      await this.resetRuntimeUnlocked()
    } finally {
      releaseLock()
    }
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

    let refreshedPromise: Promise<DuckDbRuntime>
    refreshedPromise = runtimePromise
      .then(async (runtime) => {
        try {
          await this.refreshAttachedRuntime(runtime)
          this.attached = true
          return runtime
        } catch (error) {
          this.attached = false
          await this.closeRuntime(runtime, { detach: false })
          throw error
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
      let attachPromise: Promise<void>
      attachPromise = this.attachRuntime(runtime)
        .then(() => {
          this.attached = true
        })
        .catch(async (error) => {
          if (this.attachPromise === attachPromise) {
            this.runtimePromise = undefined
            this.attached = false
          }
          await this.closeRuntime(runtime, { detach: false })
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
  }

  private async refreshAttachedRuntime(runtime: DuckDbRuntime): Promise<void> {
    await runtime.runStatements([
      ...buildDetachStatements(this.options),
      ...buildAttachStatements(this.options),
    ])
  }

  private async detachRuntime(): Promise<void> {
    await this.withAttachmentLock(() => this.detachRuntimeUnlocked())
  }

  /**
   * Mark the active runtime as unusable for reuse. The next lease release
   * discards the connection so session state that could not be cleaned up
   * (such as a SET pragma whose RESET failed) cannot reach a later operation.
   */
  poisonRuntime(): void {
    this.runtimePoisoned = true
  }

  private async detachDuckDbCatalogAfterLease(): Promise<void> {
    if (this.options.catalog.type !== "duckdb" || !this.attached || this.pinnedReaders > 0) {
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

  private async withAttachmentLock<T>(run: () => Promise<T>): Promise<T> {
    const releaseLock = await this.acquireAttachmentLock()
    try {
      return await run()
    } finally {
      releaseLock()
    }
  }

  private async acquireAttachmentLock(): Promise<() => void> {
    const previous = this.attachmentLock.catch(() => {})
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.attachmentLock = previous.then(() => current)

    await previous

    let released = false
    return () => {
      if (released) {
        return
      }

      released = true
      release()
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
