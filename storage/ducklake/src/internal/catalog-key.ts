import { resolve } from "node:path"
import type { DuckLakeCatalogOptions, DuckLakeStorageOptions } from "../types"

/**
 * Stable key for coordinating local catalog users inside this process.
 *
 * PostgreSQL and Quack catalogs coordinate through their server. In-memory local catalogs have no
 * shared file identity. File-backed local catalogs need equivalent path
 * spellings, such as `lake.ducklake` and `dir/../lake.ducklake`, to map to the
 * same coordination key.
 */
export function localCatalogCoordinationKey(
  options: Pick<DuckLakeStorageOptions, "catalog">
): string | undefined {
  switch (options.catalog.type) {
    case "duckdb":
    case "sqlite":
      if (options.catalog.path === ":memory:") {
        return undefined
      }

      return `${options.catalog.type}:${resolve(options.catalog.path)}`
    case "custom":
      return `custom:${options.catalog.uri}`
    case "postgres":
    case "quack":
      return undefined
  }
}

/**
 * A catalog that a server holds and many processes share, as PostgreSQL or Quack: every
 * connection sees each commit, so nothing needs to detach and attach again to see another's.
 */
export function isServerCatalog(catalog: DuckLakeCatalogOptions): boolean {
  return catalog.type === "postgres" || catalog.type === "quack"
}

/**
 * A Quack catalog's server no longer knows the connection: it restarted, or another process
 * created or upgraded a new catalog under this attachment. The statement did not run, and
 * attaching again recovers.
 */
export function isCatalogConnectionLost(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("Invalid connection id") ||
      error.message.includes("reattach to pick up the new version"))
  )
}

/**
 * Another process is creating a new Quack catalog at the same moment: both found it empty and this
 * one lost creating its tables, or this one found it half made. The statement did not run, and
 * attaching again once the other process is done recovers.
 */
export function isCatalogBeingCreated(error: unknown): boolean {
  return (
    error instanceof Error &&
    ((error.message.includes("Failed to initialize DuckLake") &&
      error.message.includes("already exists")) ||
      /Table with name "?ducklake_\w+"? does not exist/.test(error.message) ||
      error.message.includes("Schema with name main does not exist"))
  )
}
