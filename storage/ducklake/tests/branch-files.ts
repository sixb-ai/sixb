import { readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import { S3Client } from "bun"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import { branchDataPath } from "../src/internal/ducklake-branches"
import type { DuckLakeConnectionManager } from "../src/internal/ducklake-connection-manager"
import { withTrailingSlash } from "../src/internal/lake-files"

/** A lake whose `branches` is there: every catalog the suites run on branches. */
export type BranchingDuckLake = DuckLakeStorage & {
  readonly branches: NonNullable<DuckLakeStorage["branches"]>
}

export function branchingLake(options: DuckLakeStorageOptions): BranchingDuckLake {
  const lake = new DuckLakeStorage(options)
  if (lake.branches === undefined) {
    throw new Error(`A ${options.catalog.type} catalog at this path does not branch.`)
  }
  return lake as BranchingDuckLake
}

/** Every file under a lake's data path, or under a branch's. */
export function listLakeFiles(lake: DuckLakeStorage, branch?: string): Promise<string[]> {
  const { dataPath } = optionsOf(lake)
  if (dataPath === undefined) throw new Error("The suites give every lake a data path.")

  const main = withTrailingSlash(dataPath)
  const root = branch === undefined ? main : branchDataPath(main, branch)

  return root.startsWith("s3://") ? listBucket(new URL(root).pathname.slice(1)) : listLocal(root)
}

export function connectionsOf(lake: DuckLakeStorage): DuckLakeConnectionManager {
  return (lake as unknown as { readonly connections: DuckLakeConnectionManager }).connections
}

export function optionsOf(lake: DuckLakeStorage): DuckLakeStorageOptions {
  return (connectionsOf(lake) as unknown as { readonly options: DuckLakeStorageOptions }).options
}

async function listLocal(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])

  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
}

/** Every object under a prefix of the test bucket. */
async function listBucket(prefix: string): Promise<string[]> {
  const s3 = new S3Client({
    bucket: process.env.SIXB_DUCKLAKE_S3_BUCKET ?? "sixb-ducklake",
    accessKeyId: process.env.SIXB_DUCKLAKE_S3_KEY_ID ?? "sixb",
    secretAccessKey: process.env.SIXB_DUCKLAKE_S3_SECRET ?? "sixb-secret",
    endpoint: `http://${process.env.SIXB_DUCKLAKE_S3_ENDPOINT ?? "127.0.0.1:19000"}`,
    region: "us-east-1",
  })

  const keys: string[] = []
  let startAfter: string | undefined
  for (;;) {
    const page = await s3.list({ prefix, ...(startAfter ? { startAfter } : {}) })
    keys.push(...(page.contents ?? []).map((object) => object.key))
    if (!page.isTruncated || !page.contents?.length) return keys.sort()
    startAfter = page.contents[page.contents.length - 1]?.key
  }
}
