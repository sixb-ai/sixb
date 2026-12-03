import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BlobStorageError } from "@sixb/core/blob-storage/server"
import { LocalBlobStorage } from "../src"

const encoder = new TextEncoder()

describe("LocalBlobStorage", () => {
  let basePath: string
  let store: LocalBlobStorage

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), "sixb-blob-local-"))
    store = new LocalBlobStorage({ basePath })
  })

  afterEach(async () => {
    await rm(basePath, { recursive: true, force: true })
    await rm(`${basePath}-branches`, { recursive: true, force: true })
  })

  test("stores blobs using the default sha256 content-addressed layout", async () => {
    const fileRef = await store.put({
      body: encoder.encode("hello blob"),
      fileName: "hello.txt",
      mediaType: "text/plain",
      logicalPath: "docs/hello.txt",
    })
    const hex = fileRef.digest.slice("sha256:".length)

    expect(fileRef.blobId).toBe(`blob_${hex}`)
    expect(fileRef.fileName).toBe("hello.txt")
    expect(fileRef.mediaType).toBe("text/plain")
    expect(fileRef.logicalPath).toBe("docs/hello.txt")

    const contentPath = join(basePath, "blobs", "sha256", hex)
    expect(await readFile(contentPath, "utf8")).toBe("hello blob")
  })

  test("returns the same id for identical bytes and different ids for different bytes", async () => {
    const first = await store.put({ body: encoder.encode("same") })
    const second = await store.put({ body: new Blob(["same"]) })
    const third = await store.put({ body: encoder.encode("different") })

    expect(second.blobId).toBe(first.blobId)
    expect(second.digest).toBe(first.digest)
    expect(third.blobId).not.toBe(first.blobId)
  })

  test("opens whole blobs and byte ranges from disk and stats the stored size", async () => {
    const fileRef = await store.put({ body: encoder.encode("stored body") })
    const hex = fileRef.digest.slice("sha256:".length)
    const contentStat = await stat(join(basePath, "blobs", "sha256", hex))

    expect(await new Response(await store.open(fileRef.blobId)).text()).toBe("stored body")
    expect(
      await new Response(
        await store.openRange(fileRef.blobId, { start: 7, endInclusive: 10 })
      ).text()
    ).toBe("body")
    expect(await store.stat(fileRef.blobId)).toEqual({
      blobId: fileRef.blobId,
      digest: fileRef.digest,
      sizeBytes: contentStat.size,
    })
  })

  test("unknown blob ids return null from stat and throw from open", async () => {
    const missingBlobId = "blob_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    await expect(store.stat(missingBlobId)).resolves.toBeNull()
    await expect(store.open(missingBlobId)).rejects.toBeInstanceOf(BlobStorageError)
    await expect(store.open(missingBlobId)).rejects.toThrow(`Unknown blob '${missingBlobId}'`)
  })

  test("writes a branch's blobs in its own folder beside the base path, and drop deletes it", async () => {
    const branches = store.branches
    await branches.create("feature/churn")
    const branch = await branches.open("feature/churn")

    const fileRef = await branch.put({ body: encoder.encode("on the branch") })
    const hex = fileRef.digest.slice("sha256:".length)
    const [folder] = await readdir(`${basePath}-branches`)

    expect(folder).toMatch(/^feature-churn_[a-f0-9]{16}$/)
    expect(
      await readFile(join(`${basePath}-branches`, `${folder}`, "blobs", "sha256", hex), "utf8")
    ).toBe("on the branch")

    await branches.drop("feature/churn")

    expect(await readdir(`${basePath}-branches`)).toEqual([])
  })
})
