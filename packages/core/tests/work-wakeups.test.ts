import { InMemoryStorage } from "@sixb/core"
import { runWorkWakeupsContractSuite } from "../src/testing"

runWorkWakeupsContractSuite("InMemoryStorage", {
  createStorage: () => new InMemoryStorage(),
  hearsOtherProcesses: false,
})
