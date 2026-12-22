import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
import { InMemoryStorage } from "../src"
import { DEFAULT_EVENTS_RETENTION_MS, ORCHESTRATOR_READER } from "../src/events"
import { OntologyMaintenance } from "../src/maintenance/ontology-maintenance"
import { VectorIndexingDispatcher } from "../src/objects/vectors/indexing-dispatch"
import { readLoggedEvents } from "../src/testing"
import { createMaterializerFixture } from "./materializer-fixture"

afterEach(() => {
  jest.useRealTimers()
  setSystemTime()
})

describe("OntologyMaintenance", () => {
  // Regression proof: return after settlesWithin times out; cleanup can then access closed storage.
  test("shutdown warns after its grace period but waits for the active maintenance pass", async () => {
    jest.useFakeTimers()
    const storage = new InMemoryStorage()
    const pass = new HeldPass(storage)
    const errors: unknown[] = []
    const maintenance = new OntologyMaintenance({
      projectId: "project",
      storage,
      vectorIndexing: pass,
      options: { shutdownTimeoutMs: 5 },
      onError: (error) => errors.push(error),
    })
    const handle = await maintenance.start()
    await pass.started
    let stopped = false
    const stopping = handle.stop().then(() => {
      stopped = true
    })
    try {
      jest.advanceTimersByTime(4)
      await flush()
      expect(errors).toHaveLength(0)

      jest.advanceTimersByTime(1)
      await flush()
      expect(errors).toHaveLength(1)
      expect(String(errors[0])).toContain("still stopping after 5ms")
      expect(stopped).toBe(false)
    } finally {
      pass.release()
      await stopping
    }
    expect(stopped).toBe(true)
  })

  test("does not start timers from construction and runs a pass once when hosted", async () => {
    jest.useFakeTimers()
    const storage = new InMemoryStorage()
    const pass = new CountedPass(storage)
    const maintenance = new OntologyMaintenance({
      projectId: "project",
      storage,
      vectorIndexing: pass,
      options: { intervalMs: 60_000 },
    })

    expect(jest.getTimerCount()).toBe(0)
    expect(pass.calls).toBe(0)

    const handle = await maintenance.start()
    await waitFor(async () => (await heartbeatOf(storage))?.passes[0]?.lastSucceededAt != null)
    expect(pass.calls).toBe(1)
    expect(await maintenance.getOperationalStatus()).toMatchObject({
      maintenance: { owner: "embedded", passes: [{ consecutiveFailures: 0 }] },
    })
    expect(jest.getTimerCount()).toBe(1)
    await handle.stop()
    expect(jest.getTimerCount()).toBe(0)
  })

  test("returns its handle before startup catch-up completes", async () => {
    const storage = new InMemoryStorage()
    const pass = new HeldPass(storage)
    const maintenance = new OntologyMaintenance({
      projectId: "project",
      storage,
      vectorIndexing: pass,
      options: { intervalMs: 60_000 },
    })

    const handle = await maintenance.start()
    await pass.started

    expect(pass.concurrent).toBe(1)
    pass.release()
    await waitFor(() => pass.concurrent === 0)
    await handle.stop()
  })

  test("never overlaps periodic passes", async () => {
    jest.useFakeTimers()
    const storage = new InMemoryStorage()
    const pass = new HeldPass(storage)
    const maintenance = new OntologyMaintenance({
      projectId: "project",
      storage,
      vectorIndexing: pass,
      options: { intervalMs: 5 },
    })

    const starting = maintenance.start()
    await pass.started
    jest.advanceTimersByTime(20)
    await flush()
    expect(pass.maxConcurrent).toBe(1)
    expect(pass.calls).toBe(1)

    pass.release()
    const handle = await starting
    await flush()
    for (let pass = 0; pass < 3; pass++) {
      jest.advanceTimersByTime(5)
      await flush()
    }
    expect(pass.maxConcurrent).toBe(1)
    expect(pass.calls).toBe(4)
    await handle.stop()
  })

  test("shares one loop across multiple lifecycle owners", async () => {
    jest.useFakeTimers()
    const storage = new InMemoryStorage()
    const pass = new CountedPass(storage)
    const maintenance = new OntologyMaintenance({
      projectId: "project",
      storage,
      vectorIndexing: pass,
      options: { intervalMs: 5 },
    })

    const first = await maintenance.start()
    const second = await maintenance.start()
    await flush()
    expect(pass.calls).toBe(1)

    await first.stop()
    jest.advanceTimersByTime(5)
    await flush()
    expect(pass.calls).toBe(2)

    await second.stop()
    expect(jest.getTimerCount()).toBe(0)
    jest.advanceTimersByTime(60_000)
    await flush()
    expect(pass.calls).toBe(2)
  })

  // Reproduce: leave the heartbeat read out of `getOperationalStatus`; the second maintenance sees
  // no beat and stays `unknown` whatever the first one does.
  test("tells another process when passes fail, and when they stop", async () => {
    const storage = new InMemoryStorage()
    let failing = false
    storage.ontology.sources.purgeRetired = async () => {
      if (failing) throw new Error("connection to postgres://admin:hunter2@db failed")
      return 0
    }
    let nowMs = Date.parse("2026-01-02T03:04:05.000Z")
    const now = () => new Date(nowMs)
    const reported: unknown[] = []
    const running = new OntologyMaintenance({
      projectId: "project",
      storage,
      now,
      onError: (error) => reported.push(error),
    })
    const reader = new OntologyMaintenance({
      projectId: "project",
      storage,
      now,
    })
    expect((await reader.getOperationalStatus()).status).toBe("unknown")

    await running.runNow()
    expect(await reader.getOperationalStatus()).toMatchObject({
      status: "ok",
      maintenance: { passes: [{ id: "ontology", consecutiveFailures: 0 }] },
    })

    failing = true
    await running.runNow()
    await running.runNow()
    const degraded = await reader.getOperationalStatus()
    expect(degraded).toMatchObject({
      status: "degraded",
      maintenance: { stale: false, passes: [{ consecutiveFailures: 2 }] },
    })

    // Reproduce: put the error's message back in `passHealth`; the password reaches the row, and
    // whoever can read `/api/status`. What failed goes to `onError`, and only there.
    expect((reported[0] as AggregateError).errors[0].message).toContain("hunter2")
    const row = await storage.maintenanceHeartbeats.list({ projectId: "project" })
    expect(JSON.stringify([degraded, row])).not.toContain("hunter2")

    failing = false
    await running.runNow()
    expect((await reader.getOperationalStatus()).status).toBe("ok")

    // Nothing runs a pass any more: no failure, and still not `ok`.
    nowMs += 60_001
    expect(await reader.getOperationalStatus()).toMatchObject({
      status: "degraded",
      maintenance: { stale: true },
    })
  })

  // Reproduce: return after the first batch in `purgeRetiredSources`; the rest waits for a pass.
  test("deletes what an earlier release left of sources until a batch comes back short", async () => {
    const storage = new InMemoryStorage()
    const limits: number[] = []
    storage.ontology.sources.purgeRetired = async ({ limit }) => {
      limits.push(limit)
      return limits.length < 3 ? limit : limit - 1
    }
    const maintenance = new OntologyMaintenance({ projectId: "project", storage })

    await maintenance.runNow()
    expect(limits).toHaveLength(3)
  })

  // Reproduce: leave the reader's lag out of `getOperationalStatus`.
  test("says how far behind the orchestrator is", async () => {
    const storage = new InMemoryStorage()
    const { materializer } = createMaterializerFixture({ storage })
    const maintenance = new OntologyMaintenance({ projectId: "project", storage })
    expect((await maintenance.getOperationalStatus()).events).toBeNull()

    await storage.events.readers.open({
      projectId: "project",
      reader: ORCHESTRATOR_READER,
      lanes: ["workflow:welcome"],
    })
    await seedObject(materializer)

    expect((await maintenance.getOperationalStatus()).events).toMatchObject({
      target: "workflow:welcome",
      behind: 1,
    })
  })

  // Reproduce: leave `events.trim` out of `trimLogs`, or trim at every pass.
  test("forgets the events past the log's retention, looking every ten minutes", async () => {
    const storage = new InMemoryStorage()
    const { materializer } = createMaterializerFixture({ storage })
    await seedObject(materializer)
    expect(await readLoggedEvents(storage, "project")).toHaveLength(1)
    const maintenance = new OntologyMaintenance({ projectId: "project", storage })

    setSystemTime(Date.now() + DEFAULT_EVENTS_RETENTION_MS - 1_000)
    await maintenance.runNow()
    expect(await readLoggedEvents(storage, "project")).toHaveLength(1)

    setSystemTime(Date.now() + 60_000)
    await maintenance.runNow()
    expect(await readLoggedEvents(storage, "project")).toHaveLength(1)

    setSystemTime(Date.now() + 9 * 60_000)
    await maintenance.runNow()
    expect(await readLoggedEvents(storage, "project")).toHaveLength(0)
  })
})

async function heartbeatOf(storage: InMemoryStorage) {
  const [heartbeat] = await storage.maintenanceHeartbeats.list({ projectId: "project" })
  return heartbeat
}

/** One step of the pass, counted. */
class CountedPass extends VectorIndexingDispatcher {
  calls = 0

  constructor(storage: InMemoryStorage) {
    super("project", storage.ontology.vectorIndexing!, storage.jobs!)
  }

  override async drain(): Promise<void> {
    this.calls += 1
  }
}

/** One step of the pass, held until the test lets it go. */
class HeldPass extends CountedPass {
  private readonly begun = Promise.withResolvers<void>()
  private readonly released = Promise.withResolvers<void>()
  readonly started = this.begun.promise
  concurrent = 0
  maxConcurrent = 0

  override async drain(): Promise<void> {
    this.calls += 1
    this.concurrent += 1
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent)
    this.begun.resolve()
    await this.released.promise
    this.concurrent -= 1
  }

  release(): void {
    this.released.resolve()
  }
}

async function seedObject(
  materializer: ReturnType<typeof createMaterializerFixture>["materializer"]
): Promise<void> {
  await materializer.edits.commit({
    mode: "atomic",
    source: { kind: "runtime", requestId: "request-maintenance" },
    operations: [
      {
        id: "create-maintenance",
        kind: "object.create",
        ref: { objectTypeId: "Device", primaryId: "maintenance" },
        properties: { name: "maintenance" },
      },
    ],
    expectedObjects: [],
    expectedLinks: [],
    expectedLinkScopes: [],
  })
}

/** `setImmediate` stays real under Bun's fake timers, so this drains every pending microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Waits for a pass that needs no timer: every step of it is a promise the loop can drain. */
async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let turn = 0; turn < 100; turn++) {
    if (await predicate()) return
    await flush()
  }
  throw new Error("Timed out waiting for maintenance condition.")
}
