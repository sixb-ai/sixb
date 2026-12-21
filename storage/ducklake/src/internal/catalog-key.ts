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
 * A Quack catalog that another process has not finished creating. DuckLake creates a catalog with
 * one script: its tables, its first snapshot, then the row of its `main` schema. Statements of a
 * Quack catalog's script commit one by one, so a storage attaching meanwhile collides with them
 * ("Failed to initialize DuckLake: Catalog write-write conflict on create"), or finds the catalog
 * half built.
 */
export class CatalogBeingCreated extends Error {
  override readonly name = "CatalogBeingCreated"

  constructor() {
    super("[SixbDuckLake] Another process is still creating the Quack catalog.")
  }
}

/**
 * What attaching to a catalog that another process is creating fails with. The same messages say
 * something else of a catalog that was whole, so the caller asks only until it saw it whole.
 */
const CATALOG_CREATION_RACE = [
  /Failed to initialize DuckLake/,
  /No snapshot found in DuckLake/,
  /Schema with name main does not exist/,
  /Table with name "?ducklake_\w+"? does not exist/,
]

export function isCatalogCreationRace(error: unknown): boolean {
  if (error instanceof CatalogBeingCreated) {
    return true
  }
  if (!(error instanceof Error)) {
    return false
  }

  const { message } = error
  return CATALOG_CREATION_RACE.some((race) => race.test(message))
}
