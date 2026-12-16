import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"

/**
 * Stands in for a provider other processes share, which is all a production role's loader reads
 * of it: the in-memory ones a project starts with are refused there.
 */
function shared<Provider extends object>(provider: Provider): Provider {
  return Object.defineProperty(provider, "scope", { value: "shared" })
}

export const sixb = new SixbHost({
  id: "cli-production-role",
  ontology: [],
  broker: shared(new InMemoryBroker()),
  storage: shared(new InMemoryStorage()),
  lakeStorage: new InMemoryLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
})
