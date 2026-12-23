import { describe, expect, test } from "bun:test"
import { InMemoryBroker, InMemoryStorage } from "@sixb/core"
import { SixbCliError } from "../src/lib/errors"
import type { LoadedSixbHost } from "../src/lib/loadSixb"
import type { ProductionRole } from "../src/lib/production-roles"
import { assertShareableStorage, separateBrokerWarnings } from "../src/lib/shareable-providers"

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
  "web",
  "orchestrator",
  "worker",
  "worker-group",
]

describe("assertShareableStorage", () => {
  // Reproduce: drop the storage slot, and a worker starts on rows only its own process writes.
  test("refuses in-memory storage in every role that touches the event plane", () => {
    for (const role of EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableStorage(sixbWith({ storage: new InMemoryStorage() }), role),
        role
      ).toThrow(/requires a storage provider that can be shared across processes/)
    }
  })

  // Reproduce: refuse a process-local broker too; a project without Redis or NATS cannot deploy.
  test("accepts an in-memory broker in every role", () => {
    for (const role of EVENT_PLANE_ROLES) {
      expect(
        () => assertShareableStorage(sixbWith({ broker: new InMemoryBroker() }), role),
        role
      ).not.toThrow()
    }
  })

  test("carries the replacement as a remediation, not buried in the diagnosis", () => {
    // The terminal gives a remediation its own place, so a reader is not left to find the
    // instruction inside a paragraph that also explains the failure.
    const storageFailure = expectSixbCliError(() =>
      assertShareableStorage(sixbWith({ storage: new InMemoryStorage() }), "worker")
    )
    expect(storageFailure.remediation).toContain("@sixb/pg")
    expect(storageFailure.message).not.toContain("@sixb/pg")
  })

  test("refuses a provider on its own declaration", () => {
    // No `instanceof` in the guard, so a provider nobody here has heard of answers the same
    // question the in-memory ones do.
    expect(() =>
      assertShareableStorage(sixbWith({ storage: new ProcessLocalStorage() }), "worker")
    ).toThrow(/requires a storage provider/)
  })

  test("accepts providers that are shareable", () => {
    for (const role of EVENT_PLANE_ROLES) {
      expect(() => assertShareableStorage(sixbWith({}), role), role).not.toThrow()
    }
  })
})

describe("separateBrokerWarnings", () => {
  const ofBroker = (broker: unknown) => sixbWith({ broker })

  test("says what a worker that runs the agent cannot show without a shared broker", () => {
    const [warning, ...rest] = separateBrokerWarnings(ofBroker(new ProcessLocalBroker()), [
      "sync",
      "agent",
    ])
    expect(rest).toEqual([])
    expect(warning).toContain("once they end, not word by word")
    expect(warning).toContain("PostgresBroker from @sixb/pg")
    expect(warning).toContain("@sixb/broker-redis or @sixb/broker-nats")
  })

  test("says nothing of a shared broker, nor for a worker without the agent", () => {
    expect(separateBrokerWarnings(ofBroker(new SharedBroker()), ["agent"])).toEqual([])
    expect(separateBrokerWarnings(ofBroker(new InMemoryBroker()), ["sync", "lake"])).toEqual([])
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
