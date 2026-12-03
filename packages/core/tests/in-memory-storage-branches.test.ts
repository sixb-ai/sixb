import { expect, test } from "bun:test"
import { InMemoryStorage } from "../src/storage"
import { runStorageBranchesContractSuite } from "../src/testing"

runStorageBranchesContractSuite("InMemoryStorage branches", {
  createStorage: async () => new InMemoryStorage(),
})

test("a branch name must be a git branch name", async () => {
  const storage = new InMemoryStorage()

  for (const name of ["", "has space", "line\nbreak", "x".repeat(256)]) {
    const refused = await storage.branches!.create(name).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(Error)
  }
  expect(await storage.branches!.list()).toEqual([])
})
