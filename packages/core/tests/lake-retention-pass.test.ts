import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  InMemoryLakeStorage,
  type LakeMaintenanceOptions,
  prop,
  SixbHost,
} from "../src"
import type { LakeMaintenance } from "../src/lake-storage"
import type { LakeRetentionState } from "../src/maintenance/lake-retention-status"
import { MaintenanceLoop } from "../src/maintenance/loop"
import { lakeRetentionPass } from "../src/maintenance/passes/lake-retention-pass"
import { InMemoryJobStorage, type JobStorage } from "../src/storage/jobs"
import type { JobPut } from "../src/workers"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const projectId = "project"

/** Nine minutes past an hour, so a first request and an interval's start are told apart. */
const STARTED_AT = new Date("2026-11-05T10:09:00.000Z")

/** A jobs store, and what a lake worker would find in it: reading a request runs it. */
function lanes(jobs: JobStorage = new InMemoryJobStorage()) {
  return {
    jobs,
    async requested(): Promise<readonly string[]> {
      const intervals: string[] = []
      for (;;) {
        const job = await jobs.claimNext({ projectId, kinds: ["lake.retention"] })
        if (!job) return intervals

        const { projectId: _, kind, key, execution } = job
        await jobs.complete({ projectId, kind, key, executionToken: execution.token })
        intervals.push(key)
      }
    },
  }
}

function startLoop(jobs: JobPut, failures: unknown[] = [], state: LakeRetentionState = "ok") {
  const loop = new MaintenanceLoop({
    passes: [
      lakeRetentionPass({
        projectId,
        cleanupEveryMs: HOUR,
        jobs,
        status: async () => ({ state }),
      }),
    ],
    onError: (error) => failures.push(error),
  })
  loop.start()

  return loop
}

/** Lets a request the timer started reach storage. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms)
  await settle()
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(STARTED_AT)
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe("the lake-retention pass", () => {
  test("requests the current interval as soon as it starts, under the interval's key", async () => {
    const { jobs } = lanes()
    const loop = startLoop(jobs)
    await settle()

    const claimed = await jobs.claimNext({ projectId, kinds: ["lake.retention"] })

    expect(claimed).toMatchObject({
      kind: "lake.retention",
      key: "2026-11-05T10:00:00.000Z",
      payload: { intervalStart: "2026-11-05T10:00:00.000Z" },
    })
    await loop.stop()
  })

  // Reproduce: return `lastFinishedAt + cleanupEveryMs` from nextRunAt in lake-retention-pass.ts.
  test("then requests each interval as it starts, not one interval after the last request", async () => {
    const { jobs, requested } = lanes()
    const loop = startLoop(jobs)
    await settle()
    await requested()

    await advance(51 * MINUTE - 1)
    expect(await requested()).toEqual([])

    await advance(1)
    expect(await requested()).toEqual(["2026-11-05T11:00:00.000Z"])

    await advance(HOUR)
    expect(await requested()).toEqual(["2026-11-05T12:00:00.000Z"])

    await loop.stop()
  })

  // Reproduce: put a random suffix on the job key in lake-retention-pass.ts.
  test("requests nothing more when it restarts within an interval", async () => {
    const { jobs, requested } = lanes()

    const first = startLoop(jobs)
    await settle()
    await first.stop()

    jest.setSystemTime(STARTED_AT.getTime() + 20 * MINUTE)
    const second = startLoop(jobs)
    await settle()
    await second.stop()

    expect(await requested()).toEqual(["2026-11-05T10:00:00.000Z"])
  })

  // Reproduce: set `requested` before the put in lake-retention-pass.ts; the next try then waits
  // for the next interval.
  test("tries a failed request again a minute later, not an interval later", async () => {
    const { jobs, requested } = lanes()
    const failures: unknown[] = []
    let refuse = true
    const refusing: JobPut = {
      put: async (input) => {
        if (refuse) throw new Error("storage is unreachable")
        return jobs.put(input)
      },
    }

    const loop = startLoop(refusing, failures)
    await settle()
    expect(failures).toHaveLength(1)

    await advance(MINUTE - 1)
    expect(failures).toHaveLength(1)

    await advance(1)
    expect(failures).toHaveLength(2)

    refuse = false
    await advance(MINUTE)
    expect(await requested()).toEqual(["2026-11-05T10:00:00.000Z"])

    await loop.stop()
  })

  // Reproduce: drop the `requested` check from nextRunAt in lake-retention-pass.ts; the pass then
  // comes due again a minute after each request.
  test("asks for nothing else within the interval", async () => {
    const { jobs, requested } = lanes()
    let requests = 0
    const counting: JobPut = {
      put: async (input) => {
        requests += 1
        return jobs.put(input)
      },
    }

    const loop = startLoop(counting)
    await settle()
    await advance(30 * MINUTE)

    expect(requests).toBe(1)
    expect(await requested()).toEqual(["2026-11-05T10:00:00.000Z"])

    await loop.stop()
  })
})

describe("a request nobody answers", () => {
  // Separate `sixb serve worker <type>` processes leave no one able to tell at startup. Reproduce:
  // drop the `status` check from run in lake-retention-pass.ts.
  test("says so in the orchestrator's output", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const { jobs } = lanes()

    const loop = startLoop(jobs, [], "no-worker")
    await settle()
    await loop.stop()

    expect(String(warn.mock.calls[0])).toContain("no lake worker has run it")
  })

  test("says nothing when a worker answers", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const { jobs, requested } = lanes()

    const loop = startLoop(jobs)
    await settle()
    await loop.stop()

    // The pass got as far as the status: the request is out, so this silence can be trusted.
    expect(await requested()).toEqual(["2026-11-05T10:00:00.000Z"])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe("SixbHost.startMaintenance", () => {
  const Stub = defineObjectType({
    id: "Stub",
    name: "Stub",
    properties: [prop("id", "string", { required: true, primary: true })],
  })

  const rooms = defineDataset("raw.rooms", { schema: [col("id", "string")] })

  class MaintainedLakeStorage extends InMemoryLakeStorage {
    readonly maintenance: LakeMaintenance = {
      applyRetention: async () => {
        throw new Error("the loop only requests retention")
      },
      describeStorage: async () => [],
    }
  }

  function host(lakeMaintenance: LakeMaintenanceOptions) {
    return new SixbHost({
      id: projectId,
      ontology: [Stub],
      datasets: [rooms],
      ...createTestRuntimeDeps(),
      lakeStorage: new MaintainedLakeStorage(),
      lakeMaintenance,
    })
  }

  async function runMaintenance(sixb: SixbHost): Promise<readonly string[] | undefined> {
    const maintenance = sixb.startMaintenance([])
    await settle()
    await maintenance.stop()

    const heartbeats = await sixb.storage.maintenanceHeartbeats?.list({ projectId })
    return heartbeats?.flatMap((heartbeat) => heartbeat.passes.map((pass) => pass.id))
  }

  // Reproduce: drop `lakeRetentionPasses()` from `SixbHost.startMaintenance`.
  test("requests lake retention beside the project's other upkeep", async () => {
    const sixb = host({})

    expect(await runMaintenance(sixb)).toContain("lake-retention")
    expect(await lanes(sixb.storage.jobs).requested()).toEqual(["2026-11-05T10:00:00.000Z"])
  })

  // The heartbeat lists every pass the loop runs, so this cannot pass for want of time.
  test("requests none when it is turned off", async () => {
    const sixb = host({ enabled: false })

    const passes = await runMaintenance(sixb)

    expect(passes).toContain("cron")
    expect(passes).not.toContain("lake-retention")
  })
})
