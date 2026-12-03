import { describe, expect, spyOn, test } from "bun:test"
import {
  type BranchDataHost,
  branchNamespaceName,
  createBranchData,
  dropBranchData,
  unbranchedProvider,
} from "../src/branches"
import type { Branches } from "../src/provider-branches"

// Production's side of a branch's data: each provider branches what it holds, and production
// only says which branch, and in what order. The providers' own suites prove what `create`, `open`
// and `drop` do with what they hold; these are the order and the clean-up around them.

const NAME = "feature/invoices"

/** A provider's branches, saying each call in `log`, and failing `create` when told to. */
function branches(
  what: string,
  log: string[],
  options: { readonly failCreate?: boolean; readonly failDrop?: boolean } = {}
): Branches<object> {
  const held = new Set<string>()

  return {
    async create(name) {
      log.push(`create ${what}`)
      if (options.failCreate) throw new Error(`${what} is full`)
      if (held.has(name)) throw new Error(`${what} holds ${name} already`)
      held.add(name)
    },
    async open() {
      return {}
    },
    async list() {
      return [...held].sort()
    },
    async drop(name) {
      log.push(`drop ${what}`)
      if (options.failDrop) throw new Error(`${what} cannot drop`)
      held.delete(name)
    },
  }
}

function production(
  failing: {
    readonly create?: "objects" | "lake" | "files"
    readonly drop?: "objects" | "lake" | "files"
  } = {}
) {
  const log: string[] = []
  const provider = (what: "objects" | "lake" | "files") =>
    branches(what, log, { failCreate: failing.create === what, failDrop: failing.drop === what })

  const host = {
    storage: { branches: provider("objects") },
    lakeStorage: { branches: provider("lake") },
    blobStorage: { branches: provider("files") },
  } as unknown as BranchDataHost

  return { host, log }
}

describe("a branch's data", () => {
  // No object is ahead of the lake: the branch's projections catch up on what the lake holds more.
  // Guard check: create the providers in another order in `branchedProviders` (`branches/data.ts`).
  test("is made objects first, then the lake, then files, and dropped the other way", async () => {
    const { host, log } = production()

    await createBranchData(host, NAME)
    await dropBranchData(host, NAME)

    expect(log).toEqual([
      "create objects",
      "create lake",
      "create files",
      "drop files",
      "drop lake",
      "drop objects",
    ])
    expect(await host.storage.branches?.list()).toEqual([])
  })

  // A branch has all of its data or none. Guard check: drop the `catch` that drops what was
  // created in `createBranchData`: the objects and the lake stay, and the next copy, refused by a
  // name its providers hold, never starts.
  test("drops what it made when a later provider fails", async () => {
    for (const failing of ["lake", "files"] as const) {
      const { host, log } = production({ create: failing })

      const error = await createBranchData(host, NAME).catch((caught: unknown) => caught)

      expect(String(error)).toContain(`${failing} is full`)
      expect(await host.storage.branches?.list()).toEqual([])
      expect(await host.lakeStorage.branches?.list()).toEqual([])
      expect(log).toEqual(
        failing === "lake"
          ? ["create objects", "create lake", "drop objects"]
          : ["create objects", "create lake", "create files", "drop lake", "drop objects"]
      )
    }
  })

  test("keeps the provider's failure when dropping after it fails too", async () => {
    const { host } = production({ create: "files", drop: "lake" })
    const logged = spyOn(console, "error").mockImplementation(() => {})

    try {
      const error = await createBranchData(host, NAME).catch((caught: unknown) => caught)

      expect(String(error)).toContain("files is full")
      expect(String(logged.mock.calls[0]?.[0])).toContain("could not drop its lake")
    } finally {
      logged.mockRestore()
    }
  })

  // A worker paused mid-copy may have lost the branch to another, whose copy reuses the name: it
  // goes no further, and drops nothing that may now be the other's. Guard check: drop the `fence()`
  // calls in `createBranchData`: the lake is made, then the objects are dropped.
  test("stops, dropping nothing, once the caller no longer holds the branch", async () => {
    for (const lostAt of ["step", "clean-up"] as const) {
      const { host, log } = production(lostAt === "clean-up" ? { create: "lake" } : {})
      let fences = 0
      const lost = new Error("lost the branch")
      // The objects' step goes through; the hold is lost before the next step, or before the
      // clean-up after the lake fails.
      const fence = async () => {
        fences += 1
        if (fences > (lostAt === "step" ? 1 : 2)) throw lost
      }

      const error = await createBranchData(host, NAME, fence).catch((caught: unknown) => caught)

      expect(error).toBe(lost)
      expect(log).toEqual(
        lostAt === "step" ? ["create objects"] : ["create objects", "create lake"]
      )
      expect(await host.storage.branches?.list()).toEqual([NAME])
    }
  })

  // Guard check: stop at the first failure in `dropBranchData`: the objects are never dropped.
  test("asks every provider to drop, then says the first that failed", async () => {
    const { host, log } = production({ drop: "lake" })
    await createBranchData(host, NAME)

    const error = await dropBranchData(host, NAME).catch((caught: unknown) => caught)

    expect(String(error)).toContain("lake cannot drop")
    expect(log.slice(3)).toEqual(["drop files", "drop lake", "drop objects"])
    expect(await host.storage.branches?.list()).toEqual([])
  })

  test("needs every provider to branch what it holds, and names the first that cannot", async () => {
    const { host } = production()
    const without = (key: keyof BranchDataHost) =>
      ({ ...host, [key]: {} }) as unknown as BranchDataHost

    expect(unbranchedProvider(host)).toBeNull()
    expect(unbranchedProvider(without("storage"))?.code).toBe("storage")
    expect(unbranchedProvider(without("lakeStorage"))?.code).toBe("lake-storage")
    expect(unbranchedProvider(without("blobStorage"))?.code).toBe("blob-storage")

    const refused = await createBranchData(without("blobStorage"), NAME).catch(
      (caught: unknown) => caught
    )
    expect(String(refused)).toContain("production's blob storage to branch its uploaded files")
    expect(await host.storage.branches?.list()).toEqual([])
  })
})

describe("a branch's namespace", () => {
  test("is readable, and kept apart from every other branch's by its exact name", () => {
    expect(branchNamespaceName(NAME)).toMatch(/^feature-invoices-[0-9a-f]{8}$/)
    expect(branchNamespaceName("feature/a")).not.toBe(branchNamespaceName("feature-a"))
    expect(branchNamespaceName("x".repeat(100)).length).toBeLessThanOrEqual(40)
  })
})
