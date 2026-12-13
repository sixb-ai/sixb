import { describe, expect, test } from "bun:test"
import { InMemoryBroker, InMemoryStorage } from "@sixb/core"
import { SixbCliError } from "../src/lib/errors"
import type { LoadedSixbHost } from "../src/lib/loadSixb"
import type { ProductionRole } from "../src/lib/production-roles"
import { assertShareableProviders } from "../src/lib/shareable-providers"

function sixbWith(providers: { broker?: unknown; storage?: unknown }): LoadedSixbHost {
  return {
    id: "test",
    broker: providers.broker ?? new SharedBroker(),
    storage: providers.storage ?? new FileStorage(),
  } as unknown as LoadedSixbHost
}

// Stand-ins for providers that reach beyond the process, which is all the guard reads: a broker
// declares it, and a file-backed storage declares nothing.
class SharedBroker {
  readonly scope = "shared" as const
}
class FileStorage {}

/** A third-party provider that only works inside one process. */
class ProcessLocalBroker {
  readonly scope = "process" as const
}
class ProcessLocalStorage {
  readonly scope = "process" as const
}

const SPLIT_EVENT_PLANE_ROLES: readonly ProductionRole[] = [
  "web",
  "orchestrator",
  "worker",
  "branches",
]

describe("assertShareableProviders", () => {
  // Reproduce: drop the storage slot, and a worker starts on rows only its own process writes.
  test("refuses in-memory storage in every split role that touches the event plane", () => {
    for (const role of SPLIT_EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableProviders(sixbWith({ storage: new InMemoryStorage() }), role),
        role
      ).toThrow(/requires a storage provider that can be shared across processes/)
    }
  })

  test("refuses an in-memory broker in split roles, but allows it in single-process `sixb serve`", () => {
    for (const role of SPLIT_EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableProviders(sixbWith({ broker: new InMemoryBroker() }), role),
        role
      ).toThrow(/requires a broker provider that can be shared across processes/)
    }
    expect(() =>
      assertShareableProviders(sixbWith({ broker: new InMemoryBroker() }), "serve")
    ).not.toThrow()
    expect(() =>
      assertShareableProviders(sixbWith({ storage: new InMemoryStorage() }), "serve")
    ).toThrow(/requires persistent storage/)
  })

  test("carries the replacement as a remediation, not buried in the diagnosis", () => {
    // The terminal gives a remediation its own place, so a reader is not left to find the
    // instruction inside a paragraph that also explains the failure.
    const storageFailure = expectSixbCliError(() =>
      assertShareableProviders(sixbWith({ storage: new InMemoryStorage() }), "worker")
    )
    expect(storageFailure.remediation).toContain("@sixb/pg")
    expect(storageFailure.message).not.toContain("@sixb/pg")

    const brokerFailure = expectSixbCliError(() =>
      assertShareableProviders(sixbWith({ broker: new InMemoryBroker() }), "web")
    )
    expect(brokerFailure.remediation).toContain("@sixb/broker-redis or @sixb/broker-nats")
  })

  test("refuses a provider on its own declaration", () => {
    // No `instanceof` in the guard, so a provider nobody here has heard of answers the same
    // question the in-memory ones do.
    expect(() =>
      assertShareableProviders(sixbWith({ broker: new ProcessLocalBroker() }), "worker")
    ).toThrow(/requires a broker provider/)
    expect(() =>
      assertShareableProviders(sixbWith({ storage: new ProcessLocalStorage() }), "worker")
    ).toThrow(/requires a storage provider/)
  })

  test("accepts providers that are shareable", () => {
    for (const role of [...SPLIT_EVENT_PLANE_ROLES, "serve" as const]) {
      expect(() => assertShareableProviders(sixbWith({}), role), role).not.toThrow()
    }
  })
})

function expectSixbCliError(run: () => void): SixbCliError {
  try {
    run()
  } catch (error) {
    if (error instanceof SixbCliError) return error
    throw error
  }
  throw new Error("Expected the call to throw a SixbCliError.")
}
