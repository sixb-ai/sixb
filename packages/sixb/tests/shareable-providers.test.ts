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

const EVENT_PLANE_ROLES: readonly ProductionRole[] = [
  "api",
  "orchestrator",
  "worker",
  "worker-group",
]

describe("assertShareableProviders", () => {
  // Reproduce: drop the storage slot, and a worker starts on rows only its own process writes.
  test("refuses in-memory storage in every role that touches the event plane", () => {
    for (const role of EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableProviders(sixbWith({ storage: new InMemoryStorage() }), role),
        role
      ).toThrow(/requires a storage provider that can be shared across processes/)
    }
  })

  test("refuses an in-memory broker", () => {
    for (const role of EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableProviders(sixbWith({ broker: new InMemoryBroker() }), role),
        role
      ).toThrow(/requires a broker provider that can be shared across processes/)
    }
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
      assertShareableProviders(sixbWith({ broker: new InMemoryBroker() }), "api")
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

  test("lets the UI-only role through", () => {
    // `app` reads auth.isEnabled() and the project id off the runtime and never publishes or
    // claims, so refusing to boot would block a valid UI container.
    expect(() =>
      assertShareableProviders(
        sixbWith({ broker: new InMemoryBroker(), storage: new InMemoryStorage() }),
        "app"
      )
    ).not.toThrow()
  })

  test("accepts providers that are shareable", () => {
    for (const role of EVENT_PLANE_ROLES) {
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
