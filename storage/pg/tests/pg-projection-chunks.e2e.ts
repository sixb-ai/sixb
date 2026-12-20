import { runProjectionChunksContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage } from "./helpers"

runProjectionChunksContractSuite<PostgresStorage>("PostgreSQL", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})
