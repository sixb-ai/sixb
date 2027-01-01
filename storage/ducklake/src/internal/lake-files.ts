import { randomBytes } from "node:crypto"
import { rm } from "node:fs/promises"
import { LakeStorageError } from "@sixb/core/lake-storage"
import { S3Client, type S3Options } from "bun"
import type { DuckDbSecretOptions, DuckLakeStorageOptions } from "../types"
import { getOptionalString } from "./duckdb-row"
import type { DuckDbQueryRuntime, DuckDbRuntime } from "./duckdb-runtime"
import { duckLakeMetadataTableName, quoteSqlString } from "./sql"

/** Objects deleted at once when a branch's files go. */
const DELETE_CONCURRENCY = 16

/** The catalog's data path, which every relative file path is under, ending with "/". */
export async function catalogDataPath(
  options: Pick<DuckLakeStorageOptions, "alias" | "catalog">,
  runtime: DuckDbQueryRuntime
): Promise<string> {
  const [row] = await runtime.query(
    `SELECT value FROM ${duckLakeMetadataTableName(options, "ducklake_metadata")} WHERE key = 'data_path' AND scope IS NULL`
  )
  const value = row === undefined ? undefined : getOptionalString(row, "value")
  if (!value) throw new LakeStorageError("[SixbDuckLake] The lake's catalog names no data path.")
  return withTrailingSlash(value)
}

export function withTrailingSlash(path: string): string {
  return path.endsWith("/") ? path : `${path}/`
}

/**
 * A directory beside the data path, never under it, where DuckLake's orphan search would delete
 * what it holds: for `.../lake/` and `branches`, `.../lake-branches/`.
 */
export function siblingRoot(dataPath: string, suffix: string): string {
  const trimmed = dataPath.replace(/\/+$/, "")
  if (isBucketRoot(trimmed)) {
    throw new LakeStorageError(
      `[SixbDuckLake] The lake's dataPath '${dataPath}' is the root of its bucket or container. Give it a prefix, such as '${trimmed}/lake/', so its branches' files can sit beside it.`
    )
  }
  return `${trimmed}-${suffix}/`
}

/**
 * Whether a path, without its last "/", names a whole bucket or container. An Azure path may name
 * the storage account first, `az://<account>.blob.core.windows.net/<container>`: a sibling of that
 * would be another container.
 */
function isBucketRoot(path: string): boolean {
  return (
    /^[a-z0-9]+:\/\/[^/]+$/i.test(path) ||
    (isAzurePath(path) && /^[a-z]+:\/\/[^/@]+\.[^/@]+\/[^/]+$/i.test(path))
  )
}

/**
 * Deletes every file under `root`, a directory of the data path's storage ending with "/".
 * Deleting what is already gone does nothing. Object stores are reached with the lake's own
 * secrets, as DuckDB reaches them.
 */
export async function deleteFilesUnder(
  options: Pick<DuckLakeStorageOptions, "secrets">,
  runtime: DuckDbRuntime,
  root: string
): Promise<void> {
  if (isAzurePath(root)) {
    await deleteAzureFilesUnder(runtime, root)
    return
  }

  const store = objectStoreOf(options, root)
  if (store === undefined) {
    await rm(localPath(root), { recursive: true, force: true })
    return
  }

  const prefix = objectKey(root)
  for (;;) {
    // Every listing starts over: what the previous one listed is deleted.
    const page = await store.list({ prefix })
    const keys = (page.contents ?? []).map((object) => object.key)
    if (keys.length === 0) return

    for (let start = 0; start < keys.length; start += DELETE_CONCURRENCY) {
      await Promise.all(
        keys.slice(start, start + DELETE_CONCURRENCY).map((key) => store.delete(key))
      )
    }
  }
}

/**
 * Has DuckLake delete the files, through DuckDB's own connection to Azure: any credential the lake
 * runs with works here, a managed identity included. To an empty catalog whose data path is
 * `root`, every data and delete file there is an orphan, and a lake writes nothing else.
 *
 * It runs beside the lake's other work, on a connection of its own: files go one request at a time.
 */
async function deleteAzureFilesUnder(runtime: DuckDbRuntime, root: string): Promise<void> {
  // DuckLake lists `<root>**`: a wildcard in the root would match other directories' files too.
  if (/[*?[\\]/.test(root)) {
    throw new LakeStorageError(
      `[SixbDuckLake] The files under '${root}' were not deleted: a data path on Azure with branches cannot contain *, ?, [ or \\.`
    )
  }

  const alias = `sixb_branch_files_${randomBytes(6).toString("hex")}`

  try {
    await runtime.withConnection(async (connection) => {
      await connection.run(
        `ATTACH 'ducklake::memory:' AS ${alias} (DATA_PATH ${quoteSqlString(root)})`
      )
      try {
        await connection.run(
          `CALL ducklake_delete_orphaned_files(${quoteSqlString(alias)}, cleanup_all => true)`
        )
      } finally {
        await connection.run(`DETACH ${alias}`)
      }
    })
  } catch (error) {
    throw new LakeStorageError(
      `[SixbDuckLake] The files under '${root}' are not all deleted; the lake's Azure login needs the right to list and delete blobs there. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

function isAzurePath(path: string): boolean {
  return /^(az|azure|abfss?):\/\//i.test(path)
}

const OBJECT_STORES = new Set(["s3", "r2", "gcs", "gs"])

/** The client of the object store a path is in, with the lake's own credentials; none for a local path. */
function objectStoreOf(
  options: Pick<DuckLakeStorageOptions, "secrets">,
  path: string
): S3Client | undefined {
  const scheme = /^([a-z0-9]+):\/\//i.exec(path)?.[1]?.toLowerCase()
  if (scheme !== undefined && scheme !== "file" && !OBJECT_STORES.has(scheme)) {
    throw new LakeStorageError(
      `[SixbDuckLake] A branch keeps its files on a local data path or on S3, R2, GCS or Azure; '${path}' is on none of them.`
    )
  }

  return scheme !== undefined && OBJECT_STORES.has(scheme)
    ? s3Client(options.secrets ?? [], path)
    : undefined
}

function localPath(location: string): string {
  return location.replace(/^file:\/\//, "")
}

function objectKey(location: string): string {
  return new URL(location.replace(/^(gs|gcs|r2):/, "s3:")).pathname.replace(/^\//, "")
}

/** One client, with the credentials DuckDB reads the data path with. */
function s3Client(secrets: readonly DuckDbSecretOptions[], dataPath: string): S3Client {
  const bucket = new URL(dataPath.replace(/^(gs|gcs|r2):/, "s3:")).hostname
  const secret = secrets.find(
    (candidate) =>
      candidate.type !== "azure" &&
      (candidate.scope === undefined || dataPath.startsWith(candidate.scope))
  )
  if (secret === undefined || secret.type === "azure") return new S3Client({ bucket })

  const protocol = secret.useSsl === false ? "http" : "https"
  const endpoint =
    secret.endpoint !== undefined
      ? `${protocol}://${secret.endpoint}`
      : secret.type === "r2" && secret.accountId !== undefined
        ? `https://${secret.accountId}.r2.cloudflarestorage.com`
        : secret.type === "gcs"
          ? "https://storage.googleapis.com"
          : undefined

  const options: S3Options = {
    bucket,
    ...(secret.keyId === undefined ? {} : { accessKeyId: secret.keyId }),
    ...(secret.secret === undefined ? {} : { secretAccessKey: secret.secret }),
    ...(secret.sessionToken === undefined ? {} : { sessionToken: secret.sessionToken }),
    ...(secret.region === undefined ? {} : { region: secret.region }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(secret.urlStyle === "vhost" ? { virtualHostedStyle: true } : {}),
  }
  return new S3Client(options)
}
