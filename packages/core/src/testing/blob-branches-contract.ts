import { describe, expect, test } from "bun:test"
import type { BlobStorage } from "../blob-storage/types"
import { supportsDirectUpload, supportsRangeRead } from "../blob-storage/validation"
import type { Branches } from "../provider-branches"

export interface BlobBranchesContractSuiteOptions<TStorage extends BlobStorage = BlobStorage> {
  /** Factory that produces an isolated storage, with `branches`, for each test case. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  /** Optional cleanup invoked after every test case. */
  readonly teardown?: (storage: TStorage) => void | Promise<void>
}

/**
 * Runs the shared contract of `BlobStorage.branches`: a branch writes to a folder of its own,
 * reads it before main's files, and dropping it deletes that folder and nothing of main's.
 */
export function runBlobBranchesContractSuite<TStorage extends BlobStorage>(
  label: string,
  options: BlobBranchesContractSuiteOptions<TStorage>
): void {
  const encoder = new TextEncoder()

  const withStorage = async (
    body: (main: TStorage, branches: Branches<BlobStorage>) => Promise<void>
  ): Promise<void> => {
    const storage = await options.createStorage()
    try {
      if (!storage.branches) {
        throw new Error(`${label}: the storage has no branches.`)
      }

      await body(storage, storage.branches)
    } finally {
      await options.teardown?.(storage)
    }
  }

  const text = async (stream: ReadableStream<Uint8Array>) => new Response(stream).text()

  describe(label, () => {
    test("lists the branches it created, sorted, and refuses a name twice", async () => {
      await withStorage(async (_main, branches) => {
        expect(await branches.list()).toEqual([])

        await branches.create("feature/churn")
        await branches.create("alpha")

        expect(await branches.list()).toEqual(["alpha", "feature/churn"])

        const again = await branches.create("feature/churn").catch((error) => error)
        expect(again).toBeInstanceOf(Error)
        expect(String(again)).toContain("'feature/churn' already exists")
      })
    })

    test("refuses to open a branch that was never created or was dropped", async () => {
      await withStorage(async (_main, branches) => {
        const missing = await branches.open("feature/missing").catch((error) => error)
        expect(String(missing)).toContain("'feature/missing' does not exist")

        await branches.create("feature/gone")
        await branches.drop("feature/gone")

        const dropped = await branches.open("feature/gone").catch((error) => error)
        expect(String(dropped)).toContain("'feature/gone' does not exist")
        expect(await branches.list()).toEqual([])
      })
    })

    test("refuses a name that is not a branch name", async () => {
      await withStorage(async (_main, branches) => {
        for (const name of ["", "  ", "line\nbreak"]) {
          const error = await branches.create(name).catch((caught) => caught)
          expect(String(error)).toContain("Invalid branch name")
        }
      })
    })

    test("reads main's files and keeps its own writes from main", async () => {
      await withStorage(async (main, branches) => {
        const before = await main.put({ body: encoder.encode("main before") })
        await branches.create("feature/read")
        const branch = await branches.open("feature/read")
        const after = await main.put({ body: encoder.encode("main after") })

        expect(await text(await branch.open(before.blobId))).toBe("main before")
        expect(await text(await branch.open(after.blobId))).toBe("main after")
        expect(await branch.stat(before.blobId)).toEqual({
          blobId: before.blobId,
          digest: before.digest,
          sizeBytes: before.sizeBytes,
        })

        if (supportsRangeRead(branch)) {
          const range = await branch.openRange(before.blobId, { start: 5, endInclusive: 10 })
          expect(await text(range)).toBe("before")
        }

        const own = await branch.put({ body: encoder.encode("branch only") })

        expect(await text(await branch.open(own.blobId))).toBe("branch only")
        expect(await main.stat(own.blobId)).toBeNull()
        expect(await main.open(own.blobId).catch((error) => error)).toBeInstanceOf(Error)
      })
    })

    test("opens a branch with the provider's optional capabilities", async () => {
      await withStorage(async (main, branches) => {
        await branches.create("feature/capabilities")
        const branch = await branches.open("feature/capabilities")

        expect(supportsRangeRead(branch)).toBe(supportsRangeRead(main))
        expect(supportsDirectUpload(branch)).toBe(supportsDirectUpload(main))
        expect(branch.branches).toBeUndefined()
      })
    })

    // The branch's folder must never be main's: root a provider's branch folders at main's base
    // path and dropping the branch deletes main's copy of the bytes it put again.
    test("a branch that puts main's bytes leaves main's blob in place when dropped", async () => {
      await withStorage(async (main, branches) => {
        const original = await main.put({ body: encoder.encode("shared bytes") })
        await branches.create("feature/same-bytes")
        const branch = await branches.open("feature/same-bytes")

        const again = await branch.put({ body: encoder.encode("shared bytes") })
        expect(again.blobId).toBe(original.blobId)

        await branches.drop("feature/same-bytes")

        expect(await main.stat(original.blobId)).toEqual({
          blobId: original.blobId,
          digest: original.digest,
          sizeBytes: original.sizeBytes,
        })
        expect(await text(await main.open(original.blobId))).toBe("shared bytes")
      })
    })

    test("drop deletes what the branch wrote, and dropping twice does nothing", async () => {
      await withStorage(async (_main, branches) => {
        await branches.create("feature/drop")
        const written = await (
          await branches.open("feature/drop")
        ).put({
          body: encoder.encode("dropped with the branch"),
        })

        await branches.drop("feature/drop")
        await branches.drop("feature/drop")
        await branches.drop("feature/never-created")

        await branches.create("feature/drop")
        const recreated = await branches.open("feature/drop")
        expect(await recreated.stat(written.blobId)).toBeNull()
      })
    })

    test("keeps branches apart, even when their names read alike", async () => {
      await withStorage(async (main, branches) => {
        await branches.create("feature/churn")
        await branches.create("feature-churn")
        const slashed = await branches.open("feature/churn")
        const dashed = await branches.open("feature-churn")

        const kept = await slashed.put({ body: encoder.encode("slashed") })
        await dashed.put({ body: encoder.encode("dashed") })
        expect(await dashed.stat(kept.blobId)).toBeNull()

        await branches.drop("feature-churn")

        expect(await branches.list()).toEqual(["feature/churn"])
        expect(await text(await slashed.open(kept.blobId))).toBe("slashed")
        expect(await main.stat(kept.blobId)).toBeNull()
      })
    })
  })
}
