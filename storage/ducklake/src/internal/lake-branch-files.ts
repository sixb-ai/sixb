import { randomBytes } from "node:crypto"
import { mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises"
import { dirname, join, relative, sep } from "node:path"
import type {
  LakeBranchFileEntry,
  LakeBranchFiles,
  LakeBranchFilesPage,
  LakeFile,
  ListLakeBranchFilesInput,
} from "@sixb/core/lake-storage"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { S3Client } from "bun"
import type { DuckLakeStorageOptions } from "../types"
import {
  assertServedPath,
  isMissingObject,
  localPath,
  objectKey,
  objectStoreOf,
  siblingRoot,
  sliced,
} from "./lake-files"

/** A file being written, outside every branch's files until it is whole. */
const WRITING = ".writing"

/** How many objects a slice's drop or retention deletes at once. */
const DELETES_AT_ONCE = 8

/**
 * The files branches write to their lake, which production keeps for them in its own storage:
 * `<dataPath>-branch-files/<slice id>/<path>`, beside the data path and never under it, where
 * DuckLake's orphan search would delete them. A local data path keeps them on disk, an object
 * store's (S3, R2, GCS) in the same bucket, with production's own credentials.
 *
 * Every path is relative to one slice's prefix and checked before it reaches storage: no segment
 * is empty, `.` or `..`, so none leaves that prefix.
 */
export class LakeBranchFileStore implements LakeBranchFiles {
  readonly root: string
  private readonly s3: S3Client | undefined
  /** The root's key in the bucket. A branch's paths are appended to it, never parsed as a URL. */
  private readonly rootKey: string

  constructor(options: Pick<DuckLakeStorageOptions, "secrets">, dataPath: string) {
    this.root = siblingRoot(dataPath, "branch-files")
    this.s3 = objectStoreOf(options, dataPath)
    this.rootKey = this.s3 ? objectKey(this.root) : ""
  }

  async open(sliceId: string, path: string): Promise<LakeFile | null> {
    const location = this.location(sliceId, path)

    if (this.s3) {
      const file = this.s3.file(this.key(sliceId, path))
      try {
        const stats = await file.stat()
        return {
          sizeBytes: stats.size,
          lastModified: new Date(stats.lastModified),
          read: (range) => sliced(file, range).stream(),
        }
      } catch (error) {
        if (isMissingObject(error)) return null
        throw error
      }
    }

    const stats = await stat(localPath(location)).catch(() => null)
    if (!stats?.isFile()) return null

    const file = Bun.file(localPath(location))
    return {
      sizeBytes: stats.size,
      lastModified: stats.mtime,
      read: (range) => sliced(file, range).stream(),
    }
  }

  async write(sliceId: string, path: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const location = this.location(sliceId, path)

    // An object store commits an upload whole, and drops one whose body fails.
    if (this.s3) {
      await this.s3.file(this.key(sliceId, path)).write(new Response(body))
      return
    }

    // A local file appears whole or not at all.
    const target = localPath(location)
    const writing = join(localPath(this.root), WRITING, randomBytes(12).toString("hex"))
    await mkdir(dirname(writing), { recursive: true })
    try {
      await Bun.write(writing, new Response(body))
      await mkdir(dirname(target), { recursive: true })
      await rename(writing, target)
    } catch (error) {
      await rm(writing, { force: true })
      throw error
    }
  }

  async delete(sliceId: string, path: string): Promise<void> {
    const location = this.location(sliceId, path)

    if (this.s3) {
      await this.deleteObject(this.key(sliceId, path))
      return
    }
    await rm(localPath(location), { force: true })
  }

  async list(sliceId: string, input: ListLakeBranchFilesInput): Promise<LakeBranchFilesPage> {
    const base = this.sliceRoot(sliceId)
    assertPrefix(input.prefix)

    if (this.s3) {
      const baseKey = `${this.rootKey}${sliceId}/`
      const page = await this.s3.list({
        prefix: `${baseKey}${input.prefix}`,
        maxKeys: input.limit,
        ...(input.after === undefined ? {} : { startAfter: `${baseKey}${input.after}` }),
      })
      const files = (page.contents ?? []).map((object) => ({
        path: object.key.slice(baseKey.length),
        sizeBytes: object.size ?? 0,
        lastModified: new Date(object.lastModified ?? 0),
      }))
      const last = files.at(-1)
      return { files, ...(page.isTruncated && last ? { next: last.path } : {}) }
    }

    const matching = (await walk(localPath(base))).filter(
      (file) =>
        file.path.startsWith(input.prefix) && (input.after === undefined || file.path > input.after)
    )
    const files = matching.slice(0, input.limit)
    const last = files.at(-1)
    return { files, ...(matching.length > files.length && last ? { next: last.path } : {}) }
  }

  async drop(sliceId: string): Promise<void> {
    const base = this.sliceRoot(sliceId)

    if (this.s3) {
      const keys = (await this.listObjects(`${this.rootKey}${sliceId}/`)).map(
        (object) => object.key
      )
      await this.deleteObjects(keys)
      return
    }
    await rm(localPath(base), { recursive: true, force: true })
  }

  /**
   * Deletes the files of every branch whose slice is not `live`, written before `cutoff`: a
   * slice's files go once it is gone, but the files of a slice recorded after `live` was read are
   * younger than the cutoff. Writes that never finished go the same way. Returns how many it
   * deleted. On an object store, a pass lists every branch's files.
   */
  async release(live: ReadonlySet<string>, cutoff: Date): Promise<number> {
    if (this.s3) {
      const released = (await this.listObjects(this.rootKey)).filter((object) => {
        const sliceId = object.key.slice(this.rootKey.length).split("/")[0] ?? ""
        return !live.has(sliceId) && object.lastModified.getTime() < cutoff.getTime()
      })
      await this.deleteObjects(released.map((object) => object.key))
      return released.length
    }

    const root = localPath(this.root)
    const directories = await readdir(root).catch(() => [] as string[])
    let released = 0
    for (const directory of directories) {
      // Writes in flight (`.writing`) are no slice's: only those a stopped process left go.
      if (live.has(directory)) continue

      const files = await walk(join(root, directory))
      const due = files.filter((file) => file.lastModified.getTime() < cutoff.getTime())
      for (const file of due) {
        await rm(join(root, directory, file.path), { force: true })
      }
      if (directory !== WRITING) released += due.length

      await removeEmptyDirectories(join(root, directory))
    }
    return released
  }

  private location(sliceId: string, path: string): string {
    try {
      assertServedPath(path)
    } catch {
      throw new LakeStorageError(
        `[SixbDuckLake] '${path}' is not a path under a branch's own files.`
      )
    }
    return `${this.sliceRoot(sliceId)}${path}`
  }

  /** The object's key: the root's, the slice's id and the path, as they are. */
  private key(sliceId: string, path: string): string {
    this.location(sliceId, path)
    return `${this.rootKey}${sliceId}/${path}`
  }

  private sliceRoot(sliceId: string): string {
    if (!SLICE_ID.test(sliceId)) {
      throw new LakeStorageError(`[SixbDuckLake] '${sliceId}' is not a lake slice's id.`)
    }
    return `${this.root}${sliceId}/`
  }

  private async listObjects(prefix: string) {
    if (!this.s3) return []

    const objects: { key: string; lastModified: Date }[] = []
    let startAfter: string | undefined
    for (;;) {
      const page = await this.s3.list({ prefix, ...(startAfter ? { startAfter } : {}) })
      for (const object of page.contents ?? []) {
        objects.push({ key: object.key, lastModified: new Date(object.lastModified ?? 0) })
      }
      if (!page.isTruncated || !page.contents?.length) return objects
      startAfter = page.contents[page.contents.length - 1]?.key
    }
  }

  private async deleteObjects(keys: readonly string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += DELETES_AT_ONCE) {
      await Promise.all(
        keys.slice(start, start + DELETES_AT_ONCE).map((key) => this.deleteObject(key))
      )
    }
  }

  private async deleteObject(key: string): Promise<void> {
    if (!this.s3) return
    try {
      await this.s3.file(key).delete()
    } catch (error) {
      if (!isMissingObject(error)) throw error
    }
  }
}

/** A slice's id as storage records it: one path segment, never `.` or `..`. */
const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/** A listing's prefix: a path, a path ending with `/`, or nothing. */
function assertPrefix(prefix: string): void {
  if (prefix === "") return

  try {
    assertServedPath(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix)
  } catch {
    throw new LakeStorageError(
      `[SixbDuckLake] '${prefix}' is not a prefix under a branch's own files.`
    )
  }
}

/**
 * Removes the directories under `directory`, and it, that hold no file, deepest first. One that a
 * write fills meanwhile stays.
 */
async function removeEmptyDirectories(directory: string): Promise<void> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort((left, right) => right.length - left.length)

  for (const empty of [...directories, directory]) {
    await rmdir(empty).catch(() => undefined)
  }
}

/**
 * Every file under `directory`, by path relative to it, in path order. Each page of a listing
 * walks the slice's directory again: a local data path serves development, not large lakes.
 */
async function walk(directory: string): Promise<LakeBranchFileEntry[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])

  const files: LakeBranchFileEntry[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue

    const full = join(entry.parentPath, entry.name)
    const stats = await stat(full).catch(() => null)
    if (!stats) continue

    const path = relative(directory, full).split(sep).join("/")
    files.push({ path, sizeBytes: stats.size, lastModified: stats.mtime })
  }

  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}
