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

/** The role each load's providers were constructed in, as they read it. */
export const constructedInRoles: (string | undefined)[] = []

/** A new host on every load, so what one role's load records says nothing of the next one's. */
export const sixb = () => {
  constructedInRoles.push(process.env.SIXB_ROLE)
  return new SixbHost({
    id: "cli-production-role",
    ontology: [],
    broker: shared(new InMemoryBroker()),
    storage: shared(new InMemoryStorage()),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
}
