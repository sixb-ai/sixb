import { InMemoryStorage } from "../src"
import { getInMemoryStorageTestingAdapter } from "../src/storage/in-memory/testing"
import { getInMemoryOntologyStorageTestingAdapter } from "../src/storage/ontology/in-memory/testing"
import {
  runMaterializationFailureContractSuite,
  runMaterializerStorageContractSuite,
  runOntologyStorageContractSuite,
  takeTestProjectionRun,
} from "../src/testing"

runOntologyStorageContractSuite("in-memory ontology storage contract", {
  createStorage: () => new InMemoryStorage(),
})

runMaterializerStorageContractSuite("in-memory materializer storage contract", {
  createStorage: () => new InMemoryStorage(),
  async countCommitTouches(storage) {
    return getInMemoryOntologyStorageTestingAdapter(storage.ontology).snapshot().commitTouches.size
  },
  async claimBesideRunning(storage, run) {
    // The projection's running runs hide their lease meanwhile, as runs an older version started
    // have none, so none holds the projection.
    const { rows } = storage.projectionRuns as unknown as {
      rows: Map<
        string,
        {
          readonly projectId: string
          readonly id: string
          readonly status: string
          readonly identity: { readonly projectionId: string }
          readonly leaseExpiresAt?: Date
        }
      >
    }
    const projectionId = rows.get(JSON.stringify([run.projectId, run.id]))?.identity.projectionId
    const hidden = [...rows].filter(
      ([, other]) =>
        other.projectId === run.projectId &&
        other.identity.projectionId === projectionId &&
        other.status === "running" &&
        other.leaseExpiresAt !== undefined
    )
    for (const [key, other] of hidden) rows.set(key, { ...other, leaseExpiresAt: undefined })

    try {
      return await takeTestProjectionRun(storage.projectionRuns, run)
    } finally {
      for (const [key, other] of hidden) {
        const current = rows.get(key)
        if (current) rows.set(key, { ...current, leaseExpiresAt: other.leaseExpiresAt })
      }
    }
  },
})

runMaterializationFailureContractSuite("in-memory materialization failure contract", {
  createStorage: () => new InMemoryStorage(),
  captureState(storage) {
    return getInMemoryStorageTestingAdapter(storage).snapshot()
  },
  injectFailure(storage, boundary, failure) {
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({
      beforeWrite(current) {
        if (current === boundary) throw failure
      },
    })
  },
  clearFailure(storage) {
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({})
  },
})
