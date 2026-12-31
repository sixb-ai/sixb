import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  type DuckDBAppender as NodeDuckDBAppender,
  type DuckDBConnection,
  DuckDBInstance,
  type DuckDBValue,
} from "@duckdb/node-api"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckDbRuntimeOptions, DuckLakeStorageOptions } from "../types"
import { prefetchDuckDbExtensions } from "./duckdb-extensions"
import { type DuckDbRows, NodeDuckDbRows } from "./duckdb-rows"
import { sixbDuckDbValueConverter } from "./duckdb-value-converter"
import { defaultDuckDbLimits } from "./lake-limits"
import { runSessionStatements, runSetupSql, type SessionStatement } from "./setup-sql"
import {
  buildAttachStatements,
  buildCreateSecretSql,
  buildQuackSetupSql,
  buildSetPostgresPoolSql,
  quoteIdentifier,
  quoteSqlString,
  requiredExtensions,
} from "./sql"

/**
 * Narrow adapter around `@duckdb/node-api`.
 *
 * Keeping the public provider behind this interface confines the driver types to
 * this module instead of leaking them into `DuckLakeStorage`. Each operation runs on a
 * connection of its own to the one DuckDB instance; a bounded number run at once.
 */
export interface DuckDbQueryRuntime {
  run(sql: string, values?: readonly DuckDBValue[]): Promise<void>
  runStatements(statements: readonly string[]): Promise<void>
  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]>
  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T>
}

export interface DuckDbRuntime extends DuckDbQueryRuntime {
  /**
   * Runs the project's setup SQL, which every connection then sees the same (see `runSetupSql`).
   * Before any session or connection is opened.
   */
  setup(statements: readonly string[]): Promise<void>
  /** Runs a query to its end, and leaves its rows in DuckDB until they are read. */
  queryRows(sql: string): Promise<DuckDbRows>
  /**
   * Run several statements on one connection, which nothing else uses meanwhile: a transaction,
   * or a temp table read back. Other operations run beside it on other connections. With a
   * session, on the session's connection, after the calls made on it before.
   */
  withExclusive<T>(
    useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>,
    session?: DuckDbSession
  ): Promise<T>
  /**
   * A connection the caller keeps across operations, for temp tables that outlive one of them,
   * such as a staged write. Each call on it waits for its turn as any operation does, and runs
   * through `withExclusive`.
   */
  openSession(): Promise<DuckDbSession>
  /**
   * Run on a connection of its own, outside the operations that take turns: the runtime's other
   * work goes on beside it. For long work of several statements, such as copying a branch's
   * catalog. Closing the runtime waits for it.
   */
  withConnection<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T>
  /**
   * Drop DuckDB's cache of remote files and return the memory DuckDB freed to the system. The
   * runtime does this on its own once it has been idle for `releaseMemoryAfterIdleMs`.
   */
  releaseMemory(): Promise<void>
  /**
   * The bytes DuckDB counts for its object cache, at their estimated size: where DuckLake keeps
   * its copies of the catalog. It reads DuckDB only, never the catalog.
   */
  objectCacheBytes(): Promise<number>
  close(): Promise<void>
}

/**
 * One connection, which the caller has to itself for the time it is given: no nested exclusive
 * block, no close. Settings it changes with `SET SESSION` stay on it.
 */
export interface DuckDbExclusiveRuntime extends DuckDbQueryRuntime {
  /**
   * Close the connection once the caller gives it back, rather than hand it out again: for
   * session state that could not be restored, such as a setting whose `RESET` failed.
   */
  discard(): void
  /** The same connection, on which `signal` ends the statement that runs, and any after it. */
  interruptedBy(signal: AbortSignal): DuckDbQueryRuntime
}

/** A connection kept across operations (see `DuckDbRuntime.openSession`). */
export interface DuckDbSession extends DuckDbQueryRuntime {
  /** Waits for the calls already made, then closes the connection and its temp tables. */
  close(): Promise<void>
}

export interface DuckDbAppender {
  appendNull(): void
  appendBoolean(value: boolean): void
  appendVarchar(value: string): void
  appendBigInt(value: bigint): void
  appendDouble(value: number): void
  appendStruct(value: Readonly<Record<string, DuckDBValue>>): void
  endRow(): void
}

interface SetupDuckLakeOptions {
  readonly installExtensions?: boolean
  readonly attach?: boolean
}

/**
 * The DuckLake extension build this provider is tested against, as `duckdb_extensions()` reports
 * it. DuckDB's extension repository serves one build per DuckDB version and may replace it, so a
 * new host may load another one. Upgrade it together with `@duckdb/node-api`.
 */
const DUCKLAKE_EXTENSION_VERSION = "08089b16dc"

/** Builds this process has warned about. */
const warnedDuckLakeBuilds = new Set<string>()

/**
 * Settings the provider changes from DuckDB's defaults; `duckdb.config` overrides each.
 *
 * With `allocator_background_threads`, DuckDB's worker threads flush the allocator
 * (`malloc_trim` with glibc) when they run out of work. Without it, what a burst of queries freed
 * stayed in malloc's arenas: a process idled near 1 GB after a burst that settles near 0.3 GB
 * with it, within seconds, no slower and with the file cache intact.
 *
 * DuckDB also flushes when it frees more than `allocator_bulk_deallocation_flush_threshold` in
 * one piece. At DuckDB's 512 MB that rarely happens, so the next query grew on top of what the
 * last one freed; at 32 MB a burst of queries peaked lower, no slower. The flush is throttled to
 * once per 100 ms per process.
 */
const DUCKDB_CONFIG_DEFAULTS: Readonly<Record<string, string>> = {
  allocator_background_threads: "true",
  allocator_bulk_deallocation_flush_threshold: "32MB",
}

/**
 * The first read after a release fetches from object storage again, several times slower than a
 * cached one. A minute keeps a person's session and back-to-back pipeline steps on the cache, and
 * still returns it long before a worker's next scheduled run.
 */
const DEFAULT_RELEASE_MEMORY_AFTER_IDLE_MS = 60_000

const INTERRUPT_EVERY_MS = 1_000

interface ScheduleOptions {
  /** Slots the operation holds: all of them keeps every other operation out. */
  readonly weight?: number
  /** Settles before the operation waits for its slots: an earlier call on the same session. */
  readonly after?: Promise<unknown>
  /** `false` keeps a release from scheduling the next one. */
  readonly releaseWhenIdle?: boolean
}

class NodeDuckDbRuntime implements DuckDbRuntime {
  private closing = false
  private closed = false
  private readonly slots: OperationSlots
  // Connections of finished operations, handed to the next ones.
  private readonly idle: DuckDBConnection[] = []
  // What the setup SQL set for its connection, run on each connection that opens.
  private sessionStatements: readonly SessionStatement[] = []
  private readonly sessions = new Set<NodeDuckDbSession>()
  private readonly connections = new Set<Promise<unknown>>()
  // Operations accepted and not yet settled: close() waits for them.
  private readonly operations = new Set<Promise<void>>()
  private closePromise: Promise<void> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  // The limit releaseMemory() re-applies, and what DuckDB reported once it was applied. DuckDB
  // reports the limit rounded to a tenth of a unit, so re-applying what it reports would lower it
  // step by step. A report that differs from the last one is a limit set since, and replaces it.
  private memoryLimit: string | undefined
  private reportedMemoryLimit: string | undefined

  constructor(
    private readonly instance: DuckDBInstance,
    maxOperations: number,
    private readonly releaseMemoryAfterIdleMs: number | false,
    private readonly temporaryDirectory?: string
  ) {
    this.slots = new OperationSlots(maxOperations)
  }

  async setup(statements: readonly string[]): Promise<void> {
    if (statements.length === 0) {
      return
    }

    await this.schedule(
      async () => {
        this.sessionStatements = await runSetupSql(this.instance, statements)

        // Opened before the setup: the next operations open theirs with it.
        for (const connection of this.idle.splice(0)) connection.closeSync()
      },
      { weight: this.slots.size }
    )
  }

  queryRows(sql: string): Promise<DuckDbRows> {
    return this.schedule(() => this.onPooledConnection((runtime) => runtime.queryRows(sql)))
  }

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    return this.schedule(() => this.onPooledConnection((runtime) => runtime.run(sql, values)))
  }

  runStatements(statements: readonly string[]): Promise<void> {
    return this.schedule(() =>
      this.onPooledConnection((runtime) => runtime.runStatements(statements))
    )
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    return this.schedule(() => this.onPooledConnection((runtime) => runtime.query(sql, values)))
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    return this.schedule(() =>
      this.onPooledConnection((runtime) => runtime.withAppender(tableName, useAppender))
    )
  }

  withExclusive<T>(
    useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>,
    session?: DuckDbSession
  ): Promise<T> {
    if (session === undefined) {
      return this.schedule(() => this.onPooledConnection(useRuntime))
    }

    if (!(session instanceof NodeDuckDbSession) || !this.sessions.has(session)) {
      return Promise.reject(
        new LakeStorageError("[SixbDuckLake] The DuckDB session is closed, or not this runtime's.")
      )
    }

    // A discarded session connection is closed with the session, which ends soon after.
    return session.enqueue((connection, after) =>
      this.schedule(() => useRuntime(new NodeDuckDbExclusiveRuntime(connection)), { after })
    )
  }

  async openSession(): Promise<DuckDbSession> {
    this.assertAcceptingOperations()
    const connection = await this.connect()
    if (this.closing) {
      connection.closeSync()
      this.assertAcceptingOperations()
    }

    const session = new NodeDuckDbSession(this, connection, () => this.sessions.delete(session))
    this.sessions.add(session)
    return session
  }

  async withConnection<T>(useRuntime: (runtime: DuckDbExclusiveRuntime) => Promise<T>): Promise<T> {
    this.assertAcceptingOperations()
    const used = (async () => {
      const connection = await this.connect()
      try {
        return await useRuntime(new NodeDuckDbExclusiveRuntime(connection))
      } finally {
        connection.closeSync()
      }
    })()

    this.connections.add(used)
    try {
      return await used
    } finally {
      this.connections.delete(used)
      this.scheduleIdleRelease()
    }
  }

  /**
   * DuckDB keeps remote Parquet it read in memory for later queries, up to `memory_limit`, and
   * glibc keeps what DuckDB frees in its arenas. Neither shrinks without memory pressure inside
   * this process, which several processes on one host never put on each other.
   *
   * Turning the external file cache off drops what it holds; it is turned back on for the next
   * burst of work. Setting `memory_limit` makes DuckDB flush its allocator (`malloc_trim(0)`).
   * Both are settings of the whole instance: no other operation runs meanwhile.
   */
  async releaseMemory(): Promise<void> {
    await this.schedule(
      () =>
        this.onPooledConnection(async (runtime) => {
          const [settings] = await runtime.query(
            "SELECT current_setting('enable_external_file_cache') AS cache, current_setting('memory_limit') AS memory_limit"
          )
          if (settings?.cache === true) {
            try {
              await runtime.run("SET GLOBAL enable_external_file_cache = false")
            } finally {
              // A cache left off would read as the project's own setting on every later release.
              await runtime.run("SET GLOBAL enable_external_file_cache = true")
            }
          }

          const reported = String(settings?.memory_limit)
          if (reported !== this.reportedMemoryLimit) this.memoryLimit = reported
          await runtime.run(
            `SET GLOBAL memory_limit = ${quoteSqlString(this.memoryLimit ?? reported)}`
          )

          const [current] = await runtime.query(
            "SELECT current_setting('memory_limit') AS memory_limit"
          )
          this.reportedMemoryLimit = String(current?.memory_limit)
        }),
      { weight: this.slots.size, releaseWhenIdle: false }
    )
  }

  async objectCacheBytes(): Promise<number> {
    // Not through query(): this bookkeeping is no lake read.
    const [row] = await this.schedule(() =>
      this.onPooledConnection((runtime) =>
        runtime.query(
          "SELECT coalesce(sum(memory_usage_bytes), 0)::BIGINT AS bytes FROM duckdb_memory() WHERE tag = 'OBJECT_CACHE'"
        )
      )
    )

    return Number(row?.bytes ?? 0)
  }

  close(): Promise<void> {
    this.closePromise ??= this.finish()
    return this.closePromise
  }

  private async finish(): Promise<void> {
    this.closing = true
    this.cancelIdleRelease()
    // resetRuntime()/close() can run while an API read is still using this
    // runtime. Wait for accepted work before closing the native connections.
    await Promise.allSettled([...this.operations])
    await Promise.allSettled([...this.connections])
    this.closed = true
    for (const session of this.sessions) session.closeConnection()
    for (const connection of this.idle.splice(0)) connection.closeSync()
    this.instance.closeSync()
    if (this.temporaryDirectory) await rm(this.temporaryDirectory, { recursive: true, force: true })
  }

  private async connect(): Promise<DuckDBConnection> {
    const connection = await this.instance.connect()

    try {
      await runSessionStatements(connection, this.sessionStatements)
      return connection
    } catch (error) {
      connection.closeSync()
      throw error
    }
  }

  /** Runs on an idle connection of the pool, or a new one, and gives it back. */
  private async onPooledConnection<T>(
    useRuntime: (runtime: NodeDuckDbExclusiveRuntime) => Promise<T>
  ): Promise<T> {
    const connection = this.idle.pop() ?? (await this.connect())
    const runtime = new NodeDuckDbExclusiveRuntime(connection)
    try {
      return await useRuntime(runtime)
    } finally {
      if (runtime.discarded) {
        connection.closeSync()
      } else {
        this.idle.push(connection)
      }
    }
  }

  /**
   * Accepts an operation, then runs it once it has its slots: at most `maxOperations`
   * operations run at once, and they start in the order they were accepted.
   */
  private schedule<T>(operation: () => Promise<T>, options: ScheduleOptions = {}): Promise<T> {
    if (this.closing || this.closed) {
      return Promise.reject(new LakeStorageError("[SixbDuckLake] DuckDB runtime is closed."))
    }
    this.cancelIdleRelease()

    const result = (async () => {
      await options.after?.catch(() => {})
      const release = await this.slots.acquire(options.weight ?? 1)
      try {
        this.assertNotClosed()
        return await operation()
      } finally {
        release()
      }
    })()

    // Keep failures observable to the caller only: one rejected query must not reach close().
    const settled = result.then(
      () => {},
      () => {}
    )
    this.operations.add(settled)
    void settled.then(() => {
      this.operations.delete(settled)
      if (options.releaseWhenIdle ?? true) this.scheduleIdleRelease()
    })
    return result
  }

  private scheduleIdleRelease(): void {
    const delay = this.releaseMemoryAfterIdleMs
    if (delay === false || this.closing || this.operations.size > 0 || this.connections.size > 0) {
      return
    }
    // New work and close() cancel the timer, so it fires only on an idle, open runtime.
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.releaseMemory().catch((error: unknown) => {
        if (this.closing) return
        const reason = error instanceof Error ? error.message : String(error)
        console.warn(`[SixbDuckLake] Could not release idle DuckDB memory: ${reason}`)
      })
    }, delay)
    // An idle timer must never keep the process alive.
    this.idleTimer.unref?.()
  }

  private cancelIdleRelease(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private assertAcceptingOperations(): void {
    if (this.closing || this.closed) {
      throw new LakeStorageError("[SixbDuckLake] DuckDB runtime is closed.")
    }
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new LakeStorageError("[SixbDuckLake] DuckDB runtime is closed.")
    }
  }
}

/**
 * The runtime's turns: a FIFO counting semaphore. An operation that needs every slot waits for
 * the ones running, and holds back the ones after it.
 */
class OperationSlots {
  private used = 0
  private readonly waiting: { readonly weight: number; readonly grant: () => void }[] = []

  constructor(readonly size: number) {}

  acquire(weight: number): Promise<() => void> {
    return new Promise((resolve) => {
      this.waiting.push({ weight, grant: () => resolve(this.releaser(weight)) })
      this.grantWaiting()
    })
  }

  private releaser(weight: number): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.used -= weight
      this.grantWaiting()
    }
  }

  private grantWaiting(): void {
    for (
      let next = this.waiting[0];
      next !== undefined && this.used + next.weight <= this.size;
      next = this.waiting[0]
    ) {
      this.waiting.shift()
      this.used += next.weight
      next.grant()
    }
  }
}

/** Its calls run one after the other, in order, each in a turn of the runtime. */
class NodeDuckDbSession implements DuckDbSession {
  private calls: Promise<unknown> = Promise.resolve()
  private closePromise: Promise<void> | undefined
  private connectionClosed = false

  constructor(
    private readonly runtime: DuckDbRuntime,
    private readonly connection: DuckDBConnection,
    private readonly onClose: () => void
  ) {}

  run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    return this.runtime.withExclusive((runtime) => runtime.run(sql, values), this)
  }

  runStatements(statements: readonly string[]): Promise<void> {
    return this.runtime.withExclusive((runtime) => runtime.runStatements(statements), this)
  }

  query(sql: string, values?: readonly DuckDBValue[]): Promise<readonly Record<string, unknown>[]> {
    return this.runtime.withExclusive((runtime) => runtime.query(sql, values), this)
  }

  withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    return this.runtime.withExclusive(
      (runtime) => runtime.withAppender(tableName, useAppender),
      this
    )
  }

  /** Runs `call` once the calls made before it settled. */
  enqueue<T>(
    call: (connection: DuckDBConnection, after: Promise<unknown>) => Promise<T>
  ): Promise<T> {
    if (this.closePromise !== undefined) {
      return Promise.reject(new LakeStorageError("[SixbDuckLake] DuckDB session is closed."))
    }

    const result = call(this.connection, this.calls)
    this.calls = result.catch(() => {})
    return result
  }

  close(): Promise<void> {
    this.closePromise ??= this.calls.then(() => this.closeConnection())
    return this.closePromise
  }

  /** The runtime closes what its sessions left open. */
  closeConnection(): void {
    if (this.connectionClosed) return
    this.connectionClosed = true
    this.connection.closeSync()
    this.onClose()
  }
}

class NodeDuckDbExclusiveRuntime implements DuckDbExclusiveRuntime {
  discarded = false

  constructor(
    private readonly connection: DuckDBConnection,
    private readonly signal?: AbortSignal
  ) {}

  discard(): void {
    this.discarded = true
  }

  interruptedBy(signal: AbortSignal): DuckDbQueryRuntime {
    return new NodeDuckDbExclusiveRuntime(this.connection, signal)
  }

  async run(sql: string, values?: readonly DuckDBValue[]): Promise<void> {
    await this.statement(() =>
      this.connection.run(sql, values === undefined ? undefined : [...values])
    )
  }

  async runStatements(statements: readonly string[]): Promise<void> {
    for (const sql of statements) {
      await this.run(sql)
    }
  }

  async query(
    sql: string,
    values?: readonly DuckDBValue[]
  ): Promise<readonly Record<string, unknown>[]> {
    const reader = await this.statement(() =>
      this.connection.runAndReadAll(sql, values === undefined ? undefined : [...values])
    )
    return reader.convertRowObjects(sixbDuckDbValueConverter)
  }

  async queryRows(sql: string): Promise<DuckDbRows> {
    return new NodeDuckDbRows(await this.statement(() => this.connection.run(sql)))
  }

  /** Runs one statement, until the signal interrupts it. */
  private async statement<T>(run: () => Promise<T>): Promise<T> {
    const signal = this.signal
    if (!signal) return run()

    signal.throwIfAborted()
    const interrupt = () => this.connection.interrupt()
    // DuckDB forgets an interrupt that comes before the statement starts, so it is repeated.
    let repeat: ReturnType<typeof setInterval> | undefined
    const onAbort = () => {
      interrupt()
      repeat = setInterval(interrupt, INTERRUPT_EVERY_MS)
    }
    signal.addEventListener("abort", onAbort, { once: true })

    try {
      return await run()
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener("abort", onAbort)
      clearInterval(repeat)
    }
  }

  async withAppender<T>(
    tableName: string,
    useAppender: (appender: DuckDbAppender) => T | Promise<T>
  ): Promise<T> {
    const appender = await this.connection.createAppender(tableName)
    try {
      return await useAppender(new NodeDuckDbAppenderAdapter(appender))
    } finally {
      appender.closeSync()
    }
  }
}

class NodeDuckDbAppenderAdapter implements DuckDbAppender {
  constructor(private readonly appender: NodeDuckDBAppender) {}

  appendNull(): void {
    this.appender.appendNull()
  }

  appendBoolean(value: boolean): void {
    this.appender.appendBoolean(value)
  }

  appendVarchar(value: string): void {
    this.appender.appendVarchar(value)
  }

  appendBigInt(value: bigint): void {
    this.appender.appendBigInt(value)
  }

  appendDouble(value: number): void {
    this.appender.appendDouble(value)
  }

  appendStruct(value: Readonly<Record<string, DuckDBValue>>): void {
    this.appender.appendStruct(value)
  }

  endRow(): void {
    this.appender.endRow()
  }
}

/**
 * Create the DuckDB runtime used by the provider. It runs up to `maxOperations` operations at once.
 */
export async function createDuckDbRuntime(
  options: DuckDbRuntimeOptions = {},
  maxOperations = 1
): Promise<DuckDbRuntime> {
  const path = options.path ?? ":memory:"
  const base = options.config?.temp_directory ?? (path === ":memory:" ? ".tmp" : `${path}.tmp`)
  // DuckDB's default .tmp filenames collide between independent instances/processes. Keep the
  // configured disk location, but give each runtime its own directory and cleanup ownership.
  let temporaryDirectory: string | undefined
  if (base !== "") {
    const directory = resolve(base)
    await mkdir(directory, { recursive: true })
    temporaryDirectory = await mkdtemp(join(directory, "sixb-"))
  }
  let instance: DuckDBInstance | undefined
  try {
    instance = await DuckDBInstance.create(path, {
      ...DUCKDB_CONFIG_DEFAULTS,
      ...defaultDuckDbLimits(options.config),
      ...options.config,
      ...(temporaryDirectory ? { temp_directory: temporaryDirectory } : {}),
    })
    return new NodeDuckDbRuntime(
      instance,
      maxOperations,
      options.releaseMemoryAfterIdleMs ?? DEFAULT_RELEASE_MEMORY_AFTER_IDLE_MS,
      temporaryDirectory
    )
  } catch (error) {
    instance?.closeSync()
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
    throw error
  }
}

/**
 * Install DuckLake and any catalog/data-path extensions into DuckDB's local
 * extension directory. Installation is idempotent and can be shared by many
 * short-lived runtimes created by one provider instance.
 */
export async function installDuckLakeExtensions(
  runtime: DuckDbRuntime,
  options: DuckLakeStorageOptions
): Promise<void> {
  const extensions = requiredExtensions(options)
  await prefetchDuckDbExtensions(runtime, ["ducklake", ...extensions])

  await runtime.run("INSTALL ducklake")

  for (const extension of extensions) {
    await runtime.run(`INSTALL ${quoteIdentifier(extension)}`)
  }
}

/**
 * Load DuckLake, load catalog extensions, run caller setup SQL, and optionally
 * attach the configured DuckLake catalog.
 */
export async function setupDuckLake(
  runtime: DuckDbRuntime,
  options: DuckLakeStorageOptions,
  setupOptions: SetupDuckLakeOptions = {}
): Promise<void> {
  if (setupOptions.installExtensions ?? true) {
    await installDuckLakeExtensions(runtime, options)
  }

  await runtime.run("LOAD ducklake")
  await warnOnUntestedDuckLakeBuild(runtime)

  for (const extension of requiredExtensions(options)) {
    await runtime.run(`LOAD ${quoteIdentifier(extension)}`)
  }

  await runtime.setup(options.setupSql ?? [])

  if (options.catalog.type === "postgres") {
    await runtime.runStatements(buildSetPostgresPoolSql(options))
  }

  await runtime.runStatements(buildQuackSetupSql(options))

  for (const secret of options.secrets ?? []) {
    await runtime.run(buildCreateSecretSql(secret))
  }

  if (setupOptions.attach ?? true) {
    for (const sql of buildAttachStatements(options)) {
      await runtime.run(sql)
    }
  }
}

/**
 * Warns once per process when the loaded DuckLake build is not the tested one, and carries on. A
 * chosen build cannot be installed from the repository, which serves only its current one, so
 * refusing another would stop every new host from opening the lake the day DuckDB replaced it.
 */
async function warnOnUntestedDuckLakeBuild(runtime: DuckDbQueryRuntime): Promise<void> {
  const [row] = await runtime.query(`
    SELECT extension_version
    FROM duckdb_extensions()
    WHERE extension_name = 'ducklake' AND loaded
  `)
  const loaded = String(row?.extension_version)

  if (loaded === DUCKLAKE_EXTENSION_VERSION || warnedDuckLakeBuilds.has(loaded)) {
    return
  }

  warnedDuckLakeBuilds.add(loaded)
  console.warn(
    `[SixbDuckLake] DuckLake extension build '${loaded}' is loaded, but this provider is tested against build '${DUCKLAKE_EXTENSION_VERSION}'. The lake opens anyway. To run the tested build, keep its file in the DuckDB extension directory (duckdb.config.extension_directory), or upgrade @sixb/ducklake.`
  )
}
