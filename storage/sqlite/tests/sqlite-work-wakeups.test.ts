import { runWorkWakeupsContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

runWorkWakeupsContractSuite("SqliteStorage", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
  hearsOtherProcesses: false,
})
