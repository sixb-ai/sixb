import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runBlobBranchesContractSuite, runBlobStorageContractSuite } from "@sixb/core/testing"
import { LocalBlobStorage } from "../src"

const basePaths = new WeakMap<LocalBlobStorage, string>()

async function createStorage(): Promise<LocalBlobStorage> {
  const basePath = await mkdtemp(join(tmpdir(), "sixb-blob-local-contract-"))
  const storage = new LocalBlobStorage({ basePath })
  basePaths.set(storage, basePath)
  return storage
}

async function teardown(storage: LocalBlobStorage): Promise<void> {
  const basePath = basePaths.get(storage)
  if (basePath) {
    await rm(basePath, { recursive: true, force: true })
    await rm(`${basePath}-branches`, { recursive: true, force: true })
  }
}

runBlobStorageContractSuite("LocalBlobStorage contract", { createStorage, teardown })

runBlobBranchesContractSuite("LocalBlobStorage branches contract", { createStorage, teardown })
