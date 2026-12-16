import { createHash } from "node:crypto"
import { vectorSearchCandidateLimit } from "@sixb/core/internal/query"
import type { ObjectQueryPreparationPlan } from "@sixb/core/storage"
import type { ReservedSQL, SQLClient } from "../pg-client"
import { isConnectionLost } from "../storage-errors"
import { identifier, literal } from "./sql-text"

/** The most dimensions pgvector's HNSW index takes for `halfvec`. */
export const MAX_INDEXED_VECTOR_DIMENSIONS = 4000

/**
 * The first pgvector whose index scans keep reading until `k` rows pass a search's filters
 * (`hnsw.iterative_scan`). Before it, the setting does not exist and setting it fails.
 */
export const MIN_INDEXED_PGVECTOR = "0.8.0"

/** One profile's vectors under one configuration, as the index search names them. */
export interface PgVectorIndexKey {
  readonly projectId: string
  readonly profile: string
  readonly configuration: string
}

interface VectorIndex extends PgVectorIndexKey {
  readonly name: string
  readonly dimensions: number
}

/** What an index comment records, so a later preparation finds the indexes it no longer needs. */
interface VectorIndexComment {
  readonly kind: "vector"
  readonly projectId: string
}

export function pgVectorIndexName(key: PgVectorIndexKey): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([key.projectId, key.profile, key.configuration]))
    .digest("hex")
  return `sixb_vector_${digest.slice(0, 32)}`
}

/**
 * The rows one profile's index holds. A search repeats it with the same literals, which is how
 * PostgreSQL knows the partial index covers the search, on every run of a prepared statement.
 */
export function pgVectorIndexPredicate(key: PgVectorIndexKey, table?: string): string {
  const column = (name: string) => (table ? `${table}.${name}` : name)
  return [
    `${column("project_id")} = ${literal(key.projectId)}`,
    `${column("profile")} = ${literal(key.profile)}`,
    `${column("configuration")} = ${literal(key.configuration)}`,
  ].join(" AND ")
}

/** The indexed expression: half precision halves the index and reaches 4,000 dimensions. */
export function pgVectorIndexExpression(dimensions: number, table?: string): string {
  return `(${table ? `${table}.` : ""}embedding::public.halfvec(${dimensions}))`
}

/** Whether a search can read this profile's index: built, and not left invalid by a failed build. */
export async function hasPgVectorIndex(sql: SQLClient, key: PgVectorIndexKey): Promise<boolean> {
  const [row] = await sql<{ valid: boolean }[]>`
    SELECT i.indisvalid AS valid FROM pg_index i
    WHERE i.indexrelid = to_regclass(${pgVectorIndexName(key)})`
  return row?.valid === true
}

/**
 * Index each vector profile, so a search over more vectors than an exact search scores reads the
 * nearest ones instead of comparing every one.
 *
 * One HNSW index per project, profile and configuration, partial on those, over the stored
 * `REAL[]` column cast to `halfvec`. Built concurrently; a profile whose model changes gets a new
 * index and the old one is dropped. Needs pgvector 0.8.0: without it, past 4,000 dimensions, or
 * when its build fails, the profile is reported and searches it exactly up to the limit. Runs
 * under the preparation lock, on the connection that holds it.
 */
export async function preparePgVectorIndexes(
  connection: ReservedSQL,
  schema: string,
  plan: ObjectQueryPreparationPlan
): Promise<{ readonly names: readonly string[]; readonly warnings: readonly string[] }> {
  const wanted = vectorIndexes(plan)
  const warnings: string[] = []
  const indexable = wanted.filter((index) => {
    if (index.dimensions <= MAX_INDEXED_VECTOR_DIMENSIONS) return true
    warnings.push(
      `Vector profile '${index.profile}' has ${index.dimensions} dimensions, more than the ${MAX_INDEXED_VECTOR_DIMENSIONS} an index takes: a search of it scores at most ${vectorSearchCandidateLimit(index.dimensions)} vectors.`
    )
    return false
  })

  if (indexable.length > 0) {
    // Without a pgvector that can search them no vector index was built, so none is dropped.
    const version = await pgVectorVersion(connection)
    if (!version) {
      return {
        names: [],
        warnings: [
          ...warnings,
          "Vector search needs pgvector (CREATE EXTENSION vector WITH SCHEMA public); prepare again after installing it to index the vector profiles.",
        ],
      }
    }
    if (!searchesPgVectorIndexes(version)) {
      return {
        names: [],
        warnings: [
          ...warnings,
          `Vector profiles are indexed from pgvector ${MIN_INDEXED_PGVECTOR}, and ${version} is installed: searches score at most 10,000 vectors until it is updated (ALTER EXTENSION vector UPDATE) and prepared again.`,
        ],
      }
    }
  }

  // A build takes about a minute per 100,000 vectors at 1,536 dimensions, well past a statement
  // timeout set for queries. The timeout would cancel it at the same point on every preparation.
  await connection.unsafe("SET statement_timeout = 0")
  const names: string[] = []
  try {
    for (const index of indexable) {
      const failure = await buildVectorIndex(connection, schema, index)
      if (failure) warnings.push(failure)
      else names.push(index.name)
    }

    await dropUnusedVectorIndexes(connection, schema, plan.projectId, indexable)
  } finally {
    await connection.unsafe("RESET statement_timeout")
  }

  return { names, warnings }
}

/**
 * Build one profile's index, or say why it could not be built. An index only speeds searches up,
 * so a failed build is a warning, not a failed preparation: the next one sees it missing and
 * builds it again.
 */
async function buildVectorIndex(
  connection: ReservedSQL,
  schema: string,
  index: VectorIndex
): Promise<string | undefined> {
  try {
    await createVectorIndex(connection, schema, index)
    return undefined
  } catch (error) {
    if (isConnectionLost(error)) throw error

    // A failed concurrent build leaves an invalid index behind, which writes would keep updating.
    await connection.unsafe(
      `DROP INDEX CONCURRENTLY IF EXISTS ${identifier(schema)}.${identifier(index.name)}`
    )
    return `Vector profile '${index.profile}' could not be indexed (${String(error)}): a search of it scores at most ${vectorSearchCandidateLimit(index.dimensions)} vectors until preparation builds its index.`
  }
}

/**
 * Whether a preparation would build a vector index that is not there. The plan's fingerprint
 * cannot tell: pgvector may have been installed or updated since, a build may have failed, or an
 * index may have been dropped. A recorded preparation runs again when one is missing.
 */
export async function lacksPgVectorIndexes(
  sql: SQLClient,
  schema: string,
  plan: ObjectQueryPreparationPlan
): Promise<boolean> {
  const names = vectorIndexes(plan)
    .filter((index) => index.dimensions <= MAX_INDEXED_VECTOR_DIMENSIONS)
    .map((index) => index.name)
  if (names.length === 0) return false

  const version = await pgVectorVersion(sql)
  if (!version || !searchesPgVectorIndexes(version)) return false

  const [row] = await sql<{ valid: number }[]>`
    SELECT count(*)::int AS valid FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ANY(${names}::text[]) AND i.indisvalid`
  return (row?.valid ?? 0) < names.length
}

function vectorIndexes(plan: ObjectQueryPreparationPlan): VectorIndex[] {
  // Types that share a profile name, sources and model store their vectors under one
  // configuration: one index serves them all, and a search narrows it to its own type.
  const indexes = new Map<string, VectorIndex>()
  for (const type of plan.objectTypes) {
    for (const vector of type.vectors) {
      const key = { projectId: plan.projectId, ...vector }
      const name = pgVectorIndexName(key)
      indexes.set(name, { ...key, name })
    }
  }
  return [...indexes.values()]
}

/** pgvector, in the schema every vector statement names it by. */
export async function hasPgVector(sql: SQLClient): Promise<boolean> {
  return (await pgVectorVersion(sql)) !== undefined
}

async function pgVectorVersion(sql: SQLClient): Promise<string | undefined> {
  const [row] = await sql<{ version: string }[]>`
    SELECT e.extversion AS version FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'vector' AND n.nspname = 'public'`
  return row?.version
}

/** Whether this pgvector version can search a profile's index with filters. */
export function searchesPgVectorIndexes(version: string): boolean {
  const parts = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0)
  const installed = parts(version)
  const minimum = parts(MIN_INDEXED_PGVECTOR)
  for (let i = 0; i < minimum.length; i++) {
    const difference = (installed[i] ?? 0) - minimum[i]!
    if (difference !== 0) return difference > 0
  }
  return true
}

async function createVectorIndex(
  connection: ReservedSQL,
  schema: string,
  index: VectorIndex
): Promise<void> {
  const name = `${identifier(schema)}.${identifier(index.name)}`

  // A build the server ended (a crash, a restart, a terminated backend) leaves an invalid index
  // that IF NOT EXISTS would keep. Under the preparation lock it is never one still being built:
  // a build whose client went away runs to the end and holds the lock until it does.
  const [existing] = await connection<{ valid: boolean }[]>`
    SELECT i.indisvalid AS valid FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${index.name}`
  if (existing?.valid === false) {
    console.warn(`[SixbPg] Rebuilding vector index ${name}, left invalid by an interrupted build.`)
    await connection.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`)
  }

  await connection.unsafe(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${identifier(index.name)}
      ON ${identifier(schema)}.object_vectors
      USING hnsw (${pgVectorIndexExpression(index.dimensions)} public.halfvec_cosine_ops)
      WHERE ${pgVectorIndexPredicate(index)}`
  )

  const comment: VectorIndexComment = { kind: "vector", projectId: index.projectId }
  await connection.unsafe(`COMMENT ON INDEX ${name} IS ${literal(JSON.stringify(comment))}`)
}

/** Drop this project's vector indexes no profile reads any more: writes would keep maintaining them. */
async function dropUnusedVectorIndexes(
  connection: ReservedSQL,
  schema: string,
  projectId: string,
  current: readonly VectorIndex[]
): Promise<void> {
  const currentNames = new Set(current.map((index) => index.name))
  const rows = await connection<{ name: string; definition: string }[]>`
    SELECT c.relname AS name, d.description AS definition
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_description d
      ON d.objoid = c.oid AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0
    WHERE n.nspname = ${schema} AND c.relname LIKE 'sixb_vector_%'`

  for (const row of rows) {
    if (currentNames.has(row.name) || parseComment(row.definition)?.projectId !== projectId) {
      continue
    }
    await connection.unsafe(
      `DROP INDEX CONCURRENTLY IF EXISTS ${identifier(schema)}.${identifier(row.name)}`
    )
  }
}

function parseComment(definition: string): VectorIndexComment | undefined {
  try {
    const comment = JSON.parse(definition) as Partial<VectorIndexComment> | null
    return comment?.kind === "vector" && typeof comment.projectId === "string"
      ? (comment as VectorIndexComment)
      : undefined
  } catch {
    return undefined
  }
}
