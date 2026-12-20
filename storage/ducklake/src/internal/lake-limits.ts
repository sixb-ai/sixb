import { readMachine } from "@sixb/core/internal/machine"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions } from "../types"

/**
 * DuckDB's part of the memory this process may use (see `readMachine`). DuckDB's own default is
 * 80%, but its limit leaves out some of what it allocates, and the process holds a few hundred MiB
 * of its own beside it: in a small container, both together would pass the container's limit.
 */
const MEMORY_SHARE = 0.6

/**
 * Memory DuckDB's limit must hold for each operation running at once, and for each thread. With
 * less, operations that succeed one at a time fail side by side with "Out of Memory Error", which
 * spilling to disk does not prevent.
 */
const MEMORY_PER_OPERATION_MB = 256
const MEMORY_PER_THREAD_MB = 256

/**
 * More operations at once stop paying past a few: the catalog answers them one round trip at a
 * time, and they share DuckDB's threads.
 */
const MAX_DEFAULT_OPERATIONS = 4

/**
 * What an operation holds on a PostgreSQL catalog: its transaction's connection, and one for a read
 * beside it. DuckDB opens them past the pool's limit rather than wait.
 */
const CATALOG_CONNECTIONS_PER_OPERATION = 2

type DuckDbConfig = Readonly<Record<string, string>>

/**
 * DuckDB's `memory_limit` and `threads` where `config` sets none. DuckDB's own defaults count on
 * having the host to itself, and on one thread per core whatever the memory.
 */
export function defaultDuckDbLimits(config: DuckDbConfig = {}): {
  readonly memory_limit: string
  readonly threads: string
} {
  const byMemory = Math.floor(memoryLimitMb(config) / MEMORY_PER_THREAD_MB)

  return {
    memory_limit: `${defaultMemoryLimitMb()}MiB`,
    threads: String(Math.max(1, Math.min(readMachine().cpus, byMemory))),
  }
}

/**
 * How many operations the provider runs at once.
 *
 * Only a PostgreSQL catalog runs several. Two connections that read and write a SQLite file wait
 * for each other's locks until one fails ("database is locked"), a DuckDB file detaches after each
 * operation, and a Quack server interrupts the query it runs when another connection sends the
 * next.
 */
export function resolveMaxConcurrentOperations(
  options: Pick<
    DuckLakeStorageOptions,
    "catalog" | "duckdb" | "maxConcurrentOperations" | "postgresPool"
  >
): number {
  const configured = options.maxConcurrentOperations
  if (configured !== undefined && !(Number.isSafeInteger(configured) && configured >= 1)) {
    throw new LakeStorageError("[SixbDuckLake] maxConcurrentOperations must be a positive integer.")
  }

  if (options.catalog.type !== "postgres") {
    return 1
  }

  return configured ?? defaultOperations(options)
}

function defaultOperations(
  options: Pick<DuckLakeStorageOptions, "duckdb" | "postgresPool">
): number {
  const byMemory = Math.floor(memoryLimitMb(options.duckdb?.config) / MEMORY_PER_OPERATION_MB)

  const catalogConnections = options.postgresPool?.maxConnections ?? Number.POSITIVE_INFINITY
  const byCatalog = Math.floor(catalogConnections / CATALOG_CONNECTIONS_PER_OPERATION)

  return Math.max(1, Math.min(readMachine().cpus, MAX_DEFAULT_OPERATIONS, byMemory, byCatalog))
}

/** The limit DuckDB runs with: the project's, else the default. */
function memoryLimitMb(config: DuckDbConfig = {}): number {
  return parseMemoryLimitMb(config.memory_limit) ?? defaultMemoryLimitMb()
}

function defaultMemoryLimitMb(): number {
  return Math.max(1, Math.floor(readMachine().memoryMb * MEMORY_SHARE))
}

const BYTES_PER_UNIT: Readonly<Record<string, number>> = {
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  tb: 1000 ** 4,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
}

/** A `memory_limit` as DuckDB takes it, such as `"2GB"`, or `undefined` for another form. */
function parseMemoryLimitMb(limit: string | undefined): number | undefined {
  const [, amount, unit] = /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(limit ?? "") ?? []
  const bytes = BYTES_PER_UNIT[unit?.toLowerCase() ?? ""]

  return bytes === undefined ? undefined : (Number(amount) * bytes) / BYTES_PER_UNIT.mib!
}
