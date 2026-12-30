import { describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type SixbErrorHandler,
  SixbHost,
  type SixbHostOptions,
  type SyncDefinition,
} from "@sixb/core"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import {
  claimTestRun,
  createTestSixb,
  RecoveryGate,
  runRunRecoveryContractSuite,
} from "@sixb/core/testing"
import { SyncWorker } from "../src"

const projectId = "sync-recovery"
const runId = "run-1"
const RETRY_BACKOFF_MS = 1_000

const orders = defineDataset("orders", { schema: [col("id", "string")] })

const erpDb = defineConnector("erpDb", {
  type: "sql",
  connect() {
    return {}
  },
})

/** Tells a test when an execution has nothing left to do, which `stop` would otherwise decide. */
class WatchedSyncWorker extends SyncWorker {
  ended: Promise<void> = Promise.resolve()

  protected override executeRun(...args: Parameters<SyncWorker["executeRun"]>): Promise<void> {
    const execution = super.executeRun(...args)
    this.ended = execution.then(
      () => {},
      () => {}
    )
    return execution
  }
}

function createHost(
  sync: SyncDefinition,
  onError?: SixbErrorHandler,
  parts: Partial<Pick<SixbHostOptions, "storage" | "lakeStorage">> = {}
) {
  return new SixbHost({
    id: projectId,
    ontology: [],
    connectors: [erpDb],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    datasets: [orders],
    syncs: [sync],
    onError,
    ...parts,
  })
}

async function queueRun(host: SixbHost, id = runId) {
  const syncRuns = host.storage.syncRuns!
  await host.storage.executions.create({
    id: `exec:${id}`,
    projectId,
    executor: { type: "primitive", kind: "sync", runId: id },
    source: { type: "schedule", eventId: `event:${id}` },
    correlationId: `correlation:${id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "sync", id: "orders-sync", runId: id },
    },
  })
  await syncRuns.queue({
    id,
    projectId,
    executionId: `exec:${id}`,
    syncId: "orders-sync",
    datasetId: orders.id,
    mode: "append",
  })
}

/** The first commit lands, and the connection dies before its answer gets back. */
function loseFirstCommitReply(host: SixbHost): void {
  let lost = false
  const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)

  host.lakeStorage.beginWrite = async (input) => {
    const session = await beginWrite(input)
    const commit = session.commit.bind(session)

    session.commit = async (commitInput) => {
      const committed = await commit(commitInput)
      if (lost) return committed

      lost = true
      throw new Error("connection lost during COMMIT")
    }
    return session
  }
}

/** Dies right after the commit, before anything records it. */
function dieAfterCommit(host: SixbHost): RecoveryGate {
  const died = new RecoveryGate()
  const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)

  host.lakeStorage.beginWrite = async (input) => {
    const session = await beginWrite(input)
    const commit = session.commit.bind(session)

    session.commit = async (commitInput) => {
      const committed = await commit(commitInput)
      await died.wait()
      return committed
    }
    return session
  }

  return died
}

async function runEnded(host: SixbHost): Promise<boolean> {
  const status = await runStatus(host)
  return status !== "queued" && status !== "running"
}

async function readRows(host: SixbHost) {
  if (!(await host.lakeStorage.getLatestVersion(orders.id))) return []

  const rows: unknown[] = []
  for await (const row of host.lakeStorage.readRows({ datasetId: orders.id })) rows.push(row)
  return rows
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function runWorkerUntil(host: SixbHost, done: () => boolean | Promise<boolean>) {
  const worker = new SyncWorker(host)
  await worker.start()
  try {
    await waitFor(done)
  } finally {
    await worker.stop()
  }
}

/** Counts the claims that found nothing ready: a worker that looked, and left every run alone. */
function countEmptyClaims(host: SixbHost): () => number {
  const syncRuns = host.storage.syncRuns!
  const claimNext = syncRuns.claimNext.bind(syncRuns)
  let empty = 0

  syncRuns.claimNext = async (input) => {
    const taken = await claimNext(input)
    if (!taken) empty += 1
    return taken
  }
  return () => empty
}

async function readRuns(host: SixbHost) {
  const { runs } = await host.storage.syncRuns!.list({ projectId, order: "asc" })
  return runs
}

/** Executions that took the run in turn and died: each claim spends an attempt, then lets go. */
async function spendAttempts(host: SixbHost, count: number) {
  for (let crash = 1; crash <= count; crash += 1) {
    const { execution } = await claimTestRun(host.storage.syncRuns!, { projectId, id: runId })
    await host.storage.syncRuns!.handBack({
      projectId,
      id: runId,
      executionToken: execution.token,
      spentAttempt: true,
    })
  }
}

async function runStatus(host: SixbHost, id = runId): Promise<string | undefined> {
  return (await host.storage.syncRuns!.getById({ projectId, id }))?.status
}

runRunRecoveryContractSuite("Sync", async () => {
  const gate = new RecoveryGate()
  let starts = 0

  const sync = defineSync("orders-sync", { mode: "append" })
    .from(erpDb)
    .read(async function* (_client, { signal }) {
      starts += 1
      yield { id: "order-1" }
      await gate.wait(signal)
      yield { id: "order-2" }
    })
    .intoDataset(orders)

  const host = createHost(sync)
  const first = new WatchedSyncWorker(host)
  const emptyClaims = countEmptyClaims(host)

  return {
    afterCrash: "resumes",
    afterShutdown: "resumes",
    leaseMs: RUN_LEASE_MS,

    async begin() {
      await queueRun(host)
      await first.start()
      await gate.reached
    },
    unblock: () => gate.open(),
    firstExecutionEnded: () => first.ended,
    stop: () => first.stop(),

    redeliver: () => runWorkerUntil(host, async () => (await runStatus(host)) !== "running"),

    // A second worker looks for work while the first holds the run.
    async deliverDuplicate() {
      const before = emptyClaims()
      await runWorkerUntil(host, () => emptyClaims() > before)
    },

    status: async () => String(await runStatus(host)),
    workStarts: () => starts,
    outputCopies: async () => (await readRows(host)).length / 2,
    dispose: () => first.stop(),
  }
})

describe("SyncWorker recovery", () => {
  // Drop `prepareCommit` from the sync's `beforeCommit` to watch the checkpoint go missing, and the
  // lookup in `runSyncJob` to watch the rows land twice.
  test("records a commit that landed before the crash, with what it read", async () => {
    const reads: (string | undefined)[] = []
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { checkpoint, setCheckpoint }) {
        reads.push(checkpoint)
        yield { id: `order-after-${checkpoint ?? "start"}` }
        setCheckpoint("next")
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const syncRuns = host.storage.syncRuns!
    const died = dieAfterCommit(host)

    const dead = new SyncWorker(host)
    await dead.start()
    await died.reached

    expect(await runStatus(host)).toBe("running")
    expect(await readRows(host)).toHaveLength(1)

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(reads).toEqual([undefined])
    expect(await readRows(host)).toHaveLength(1)

    const run = await syncRuns.getById({ projectId, id: runId })
    expect(run?.output?.datasetId).toBe(orders.id)
    expect(run?.rowsRead).toBe(1)
    expect(await host.events.read({ types: ["dataset.version.committed"] })).toHaveLength(1)

    await queueRun(host, "run-2")
    await runWorkerUntil(host, async () => (await runStatus(host, "run-2")) === "succeeded")

    expect(reads).toEqual([undefined, "next"])
    expect(await readRows(host)).toHaveLength(2)

    died.open()
    await dead.stop()
  })

  test("reads again from the last succeeded checkpoint when the commit never landed", async () => {
    const gate = new RecoveryGate()
    const reads: (string | undefined)[] = []
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { checkpoint, setCheckpoint, signal }) {
        reads.push(checkpoint)
        yield { id: "order-1" }
        setCheckpoint("moved-before-the-crash")
        await gate.wait(signal)
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const dead = new SyncWorker(host)
    await dead.start()
    await gate.reached
    expect(await readRows(host)).toEqual([])

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(reads).toEqual([undefined, undefined])
    expect(await readRows(host)).toHaveLength(1)

    await dead.stop()
  })

  // Skip `landedCommitBehind` in the catch of `runSyncJob` to watch the rows land twice.
  test("a commit that landed and answered with an error is a commit", async () => {
    const reads: (string | undefined)[] = []
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { checkpoint, setCheckpoint }) {
        reads.push(checkpoint)
        yield { id: `order-after-${checkpoint ?? "start"}` }
        setCheckpoint("next")
      })
      .intoDataset(orders)
    const host = createHost(sync)
    loseFirstCommitReply(host)
    await queueRun(host)

    await runWorkerUntil(host, () => runEnded(host))

    expect(await runStatus(host)).toBe("succeeded")
    expect(await readRows(host)).toEqual([{ id: "order-after-start" }])
    expect((await readRuns(host))[0]).toMatchObject({ attempt: 1, rowsRead: 1 })

    await queueRun(host, "run-2")
    await runWorkerUntil(host, async () => (await runStatus(host, "run-2")) === "succeeded")

    expect(reads).toEqual([undefined, "next"])
    expect(await readRows(host)).toHaveLength(2)
  })

  // Ask the lake only when it can answer to watch this run fail with its commit in the dataset.
  test("a lake that cannot say whether the commit landed is asked again", async () => {
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* () {
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync)
    loseFirstCommitReply(host)
    await queueRun(host)

    let unreachable = true
    const listVersions = host.lakeStorage.listVersions.bind(host.lakeStorage)
    host.lakeStorage.listVersions = async (input) => {
      if (!unreachable) return listVersions(input)

      unreachable = false
      throw new Error("lake unreachable")
    }

    const logged = spyOn(console, "error").mockImplementation(() => {})
    await runWorkerUntil(host, async () => {
      const run = await host.storage.syncRuns!.getById({ projectId, id: runId })
      return run?.availableAt !== undefined
    })
    logged.mockRestore()
    expect(await runStatus(host)).toBe("running")

    setSystemTime(new Date(Date.now() + RETRY_BACKOFF_MS))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(await readRows(host)).toHaveLength(1)
  })

  // Give up ahead of the lookups, the one on resuming and the one in the catch of `runSyncJob`, to
  // watch this commit end up `failed`.
  test("a run out of attempts still records the commit that landed", async () => {
    const reads: (string | undefined)[] = []
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { checkpoint, setCheckpoint }) {
        reads.push(checkpoint)
        yield { id: "order-1" }
        setCheckpoint("next")
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const died = dieAfterCommit(host)
    const dead = new SyncWorker(host)
    await dead.start()
    await died.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await spendAttempts(host, 4)

    await runWorkerUntil(host, async () => (await runStatus(host)) !== "running")
    setSystemTime()

    expect(await runStatus(host)).toBe("succeeded")
    expect(await readRows(host)).toHaveLength(1)

    died.open()
    await dead.stop()

    await queueRun(host, "run-2")
    await runWorkerUntil(host, async () => (await runStatus(host, "run-2")) === "succeeded")

    expect(reads).toEqual([undefined, "next"])
  })

  // Put `requireSync` ahead of the lookups, the one on resuming and the one in the catch of
  // `runSyncJob`, to watch the deploy fail a landed commit.
  test("a deploy that changes the sync does not lose the commit it finds", async () => {
    const definition = (mode: "append" | "snapshot") =>
      defineSync("orders-sync", { mode })
        .from(erpDb)
        .read(async function* () {
          yield { id: "order-1" }
        })
        .intoDataset(orders)

    const host = createHost(definition("append"))
    await queueRun(host)

    const died = dieAfterCommit(host)
    const dead = new SyncWorker(host)
    await dead.start()
    await died.reached

    const deployed = createHost(definition("snapshot"), undefined, {
      storage: host.storage,
      lakeStorage: host.lakeStorage,
    })

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(deployed, async () => (await runStatus(deployed)) !== "running")
    setSystemTime()

    expect(await runStatus(deployed)).toBe("succeeded")
    expect(await readRows(deployed)).toHaveLength(1)

    died.open()
    await dead.stop()
  })

  // Drop the `commitPreparedAt` check in `findLandedCommit` to watch a long sync look through a
  // busy dataset for a commit it never made.
  test("a run that never reached its commit does not ask the lake for it", async () => {
    const gate = new RecoveryGate()
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* (_client, { signal }) {
        yield { id: "order-1" }
        await gate.wait(signal)
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const dead = new SyncWorker(host)
    await dead.start()
    await gate.reached

    let lookups = 0
    const listVersions = host.lakeStorage.listVersions.bind(host.lakeStorage)
    host.lakeStorage.listVersions = async (input) => {
      lookups += 1
      return listVersions(input)
    }

    gate.open()
    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(lookups).toBe(0)

    await dead.stop()
  })

  // Remove the attempt check from `RunClaimWorker.hold` to watch this run forever.
  test("gives up on a run that keeps taking its worker down", async () => {
    const reports: string[] = []
    const gate = new RecoveryGate()
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* (_client, { signal }) {
        await gate.wait(signal)
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync, (error) => {
      reports.push(error.message)
    })
    await queueRun(host)

    await spendAttempts(host, 5)

    await runWorkerUntil(host, async () => (await runStatus(host)) === "failed")

    expect(reports).toEqual([expect.stringContaining("given up after 5 attempts")])
  })

  // Write `cancelled` from the abort path of `runSyncJob` to watch a deploy cancel runs again.
  test("a cancel recorded on the run ends it, and a worker being stopped never records one", async () => {
    const gate = new RecoveryGate()
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* (_client, { signal }) {
        await gate.wait(signal)
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const worker = new WatchedSyncWorker(host)
    await worker.start()
    await gate.reached

    await host.storage.syncRuns!.finish({ projectId, id: runId, status: "cancelled" })

    gate.open()
    await worker.ended

    expect(await runStatus(host)).toBe("cancelled")
    expect(await readRows(host)).toEqual([])

    await worker.stop()
  })

  test("a run cancelled while it reads writes nothing, says nothing, and lets the next one in", async () => {
    const gate = new RecoveryGate()
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* (_client, { signal }) {
        yield { id: "order-1" }
        await gate.wait(signal)
      })
      .intoDataset(orders)
    const reported: unknown[] = []
    const host = createHost(sync, (error) => void reported.push(error))
    await queueRun(host)
    const said = [spyOn(console, "warn"), spyOn(console, "error")]

    const worker = new WatchedSyncWorker(host)
    await worker.start()
    await gate.reached
    const result = await createTestSixb(host).syncs.runs.cancel(runId)
    gate.open()
    await worker.ended
    const lines = said.flatMap((spy) => spy.mock.calls)
    for (const spy of said) spy.mockRestore()

    expect(result).toMatchObject({ outcome: "cancelled" })
    expect(await runStatus(host)).toBe("cancelled")
    expect(await readRows(host)).toEqual([])
    expect(lines).toEqual([])
    expect(reported).toEqual([])

    await queueRun(host, "next")
    await waitFor(async () => {
      const next = await host.storage.syncRuns!.getById({ projectId, id: "next" })
      return next?.status === "succeeded"
    })
    expect(await readRows(host)).toHaveLength(1)
    await worker.stop()
  })

  // Never cancelled with its rows written: the commit was on its way when the cancel came. Answer
  // `cancelled` from `planRunCancel` whatever `commitPreparedAt` says to watch exactly that.
  test("a run cancelled while it commits is left to finish", async () => {
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* () {
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)
    const committed = dieAfterCommit(host)
    const worker = new WatchedSyncWorker(host)
    await worker.start()
    await committed.reached

    expect(await createTestSixb(host).syncs.runs.cancel(runId)).toMatchObject({
      outcome: "saving",
      run: { status: "running" },
    })

    committed.open()
    await worker.ended
    expect(await runStatus(host)).toBe("succeeded")
    expect(await readRows(host)).toHaveLength(1)
    await worker.stop()
  })

  // Commit without `guardLatestVersion` to watch the sleeping execution append the rows twice.
  test("refuses the commit of an execution that slept past its own fence", async () => {
    let reads = 0
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* () {
        reads += 1
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    // It passed its fence, and sleeps right before the commit.
    const asleep = new RecoveryGate()
    const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)
    host.lakeStorage.beginWrite = async (input) => {
      const session = await beginWrite(input)
      const commit = session.commit.bind(session)
      session.commit = async (commitInput) => {
        await asleep.wait()
        return commit(commitInput)
      }
      return session
    }

    const sleeping = new WatchedSyncWorker(host)
    await sleeping.start()
    await asleep.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    await runWorkerUntil(host, async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(await readRows(host)).toHaveLength(1)

    asleep.open()
    await sleeping.ended

    expect(reads).toBe(2)
    expect(await readRows(host)).toHaveLength(1)
    expect(await runStatus(host)).toBe("succeeded")

    await sleeping.stop()
  })

  // Commit before `findLandedCommit` runs in `prepareCommit` to watch both commits land.
  test("records the commit of an execution that woke up just before its own", async () => {
    const asleep = new RecoveryGate()
    const reading = new RecoveryGate()
    let reads = 0
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { setCheckpoint }) {
        reads += 1
        yield { id: "order-1" }
        setCheckpoint(`read-${reads}`)
        if (reads === 2) await reading.wait()
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    const beginWrite = host.lakeStorage.beginWrite.bind(host.lakeStorage)
    host.lakeStorage.beginWrite = async (input) => {
      const session = await beginWrite(input)
      const commit = session.commit.bind(session)
      session.commit = async (commitInput) => {
        if (reads === 1) await asleep.wait()
        return commit(commitInput)
      }
      return session
    }

    const sleeping = new WatchedSyncWorker(host)
    await sleeping.start()
    await asleep.reached

    setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
    const second = new SyncWorker(host)
    await second.start()
    await reading.reached

    // The sleeper's commit lands while the second execution reads what it already read.
    reads = 1
    asleep.open()
    await sleeping.ended
    expect(await readRows(host)).toHaveLength(1)

    reads = 2
    reading.open()
    await waitFor(async () => (await runStatus(host)) === "succeeded")
    setSystemTime()

    expect(await readRows(host)).toHaveLength(1)
    expect(
      (await host.storage.syncRuns!.getById({ projectId, id: runId }))?.checkpoint
    ).toMatchObject({ value: "read-1" })

    await second.stop()
    await sleeping.stop()
  })

  // Drop the `sibling` check from the stores to watch the second run read the first one's rows.
  test("runs one run of a sync at a time, and the next as soon as the first ends", async () => {
    const gate = new RecoveryGate()
    const reads: (string | undefined)[] = []
    const sync = defineSync("orders-sync", { mode: "append" })
      .checkpoint<string>()
      .from(erpDb)
      .read(async function* (_client, { checkpoint, setCheckpoint, signal }) {
        reads.push(checkpoint)
        yield { id: `after-${checkpoint ?? "start"}` }
        await gate.wait(signal)
        setCheckpoint("moved")
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)
    await queueRun(host, "run-2")

    const emptyClaims = countEmptyClaims(host)
    const worker = new SyncWorker(host, { concurrency: 2 })
    await worker.start()
    await gate.reached
    await waitFor(() => emptyClaims() > 0)

    expect(reads).toEqual([undefined])
    expect(await runStatus(host, "run-2")).toBe("queued")

    // The first run's end wakes the worker, which claims the second at once.
    gate.open()
    await waitFor(async () => (await runStatus(host, "run-2")) === "succeeded")
    await worker.stop()

    expect(reads).toEqual([undefined, "moved"])
  })

  // Drop `syncRunFinishedEvent` from `finishRun` to watch a schedule on this sync never
  // hear of it.
  test("a run given up on is failed for everyone who reads the outcome", async () => {
    const sync = defineSync("orders-sync", { mode: "append" })
      .from(erpDb)
      .read(async function* () {
        yield { id: "order-1" }
      })
      .intoDataset(orders)
    const host = createHost(sync)
    await queueRun(host)

    await spendAttempts(host, 5)

    await runWorkerUntil(host, async () => (await runStatus(host)) === "failed")

    const [finished] = await host.events.read({ types: ["sync.run.finished"] })
    expect(finished?.payload).toMatchObject({ runId, status: "failed" })

    const run = await host.storage.syncRuns!.getById({ projectId, id: runId })
    expect(run?.error?.message).toContain("stopped 5 times")
  })
})
