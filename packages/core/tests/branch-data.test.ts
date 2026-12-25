import { describe, expect, test } from "bun:test"
import {
  type BranchDataHost,
  branchNamespaceName,
  createBranchData,
  dropBranchData,
  unbranchedProvider,
} from "../src/branches"
import type { Branches } from "../src/provider-branches"

// Production's side of a copy: each provider branches what it holds, and production only says under
// which name, and in what order. The providers' own suites prove what `create`, `open`
// and `drop` do with what they hold; this is the order around them.

const NAME = "feature/invoices@1a2b3c4d"

/** A provider's branches, saying each call in `log`, and failing `drop` when told to. */
function branches(
  what: string,
  log: string[],
  options: { readonly failDrop?: boolean } = {}
): Branches<object> {
  const held = new Set<string>()

  return {
    async create(name) {
      log.push(`create ${what}`)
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

function production(failing: { readonly drop?: "objects" | "lake" | "files" } = {}) {
  const log: string[] = []
  const provider = (what: "objects" | "lake" | "files") =>
    branches(what, log, { failDrop: failing.drop === what })

  const host = {
    storage: { branches: provider("objects") },
    lakeStorage: { branches: provider("lake") },
    blobStorage: { branches: provider("files") },
  } as unknown as BranchDataHost

  return { host, log }
}

describe("a copy's data", () => {
  // No object is ahead of the lake: the copy's projections catch up on what the lake holds more.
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

  // A worker paused mid-copy may have lost it to another attempt, which reuses the name: it goes
  // no further, and leaves what it made to that one. Guard check: drop the `fence()` call in
  // `createBranchData`: the lake is made as well.
  test("stops once another attempt makes the copy", async () => {
    const { host, log } = production()
    let fences = 0
    const lost = new Error("lost the copy")
    // The objects' step goes through; the hold is lost before the next.
    const fence = async () => {
      fences += 1
      if (fences > 1) throw lost
    }

    const error = await createBranchData(host, NAME, fence).catch((caught: unknown) => caught)

    expect(error).toBe(lost)
    expect(log).toEqual(["create objects"])
    expect(await host.storage.branches?.list()).toEqual([NAME])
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
    expect(branchNamespaceName("feature/invoices")).toMatch(/^feature-invoices-[0-9a-f]{8}$/)
    expect(branchNamespaceName("feature/a")).not.toBe(branchNamespaceName("feature-a"))
    expect(branchNamespaceName("x".repeat(100)).length).toBeLessThanOrEqual(40)
  })
})
