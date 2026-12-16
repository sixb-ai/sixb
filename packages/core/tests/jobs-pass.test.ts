import { afterEach, describe, expect, jest, test } from "bun:test"
import { defineObjectType, prop, SixbHost } from "../src"
import { MaintenanceLoop } from "../src/maintenance/loop"
import { jobsPass } from "../src/maintenance/passes/jobs-pass"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const projectId = "jobs-pass"
const HOUR = 60 * 60_000

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

afterEach(() => {
  jest.useRealTimers()
})

describe("jobsPass", () => {
  // Purge on every loop wake-up to watch it run 120 times an hour.
  test("purges the project's finished jobs as the loop starts, then once an hour", async () => {
    jest.useFakeTimers()
    const purges: string[] = []
    const loop = new MaintenanceLoop({
      passes: [
        jobsPass({
          projectId,
          jobs: {
            purge: async (input) => {
              purges.push(input.projectId)
              return 0
            },
          },
        }),
      ],
      onError: (error) => {
        throw error
      },
    })

    loop.start()
    await settle()
    expect(purges).toEqual([projectId])

    jest.advanceTimersByTime(HOUR - 1)
    await settle()
    expect(purges).toHaveLength(1)

    jest.advanceTimersByTime(1)
    await settle()
    expect(purges).toHaveLength(2)

    await loop.stop()
  })
})

describe("SixbHost.startMaintenance", () => {
  const Stub = defineObjectType({
    id: "Stub",
    name: "Stub",
    properties: [prop("id", "string", { required: true, primary: true })],
  })

  // Reproduce: drop the jobs pass from `SixbHost.startMaintenance`.
  test("purges finished jobs beside the project's other upkeep", async () => {
    const sixb = new SixbHost({ id: projectId, ontology: [Stub], ...createTestRuntimeDeps() })
    // Its other passes share the storage, so the purge is awaited rather than counted in turns.
    const { jobs } = sixb.storage
    const purge = jobs.purge.bind(jobs)
    const purged = Promise.withResolvers<void>()
    jobs.purge = (input) => purge(input).finally(() => purged.resolve())

    const maintenance = sixb.startMaintenance([])
    await purged.promise
    await settle()
    await maintenance.stop()

    // The heartbeat a stop writes says how each pass's last run went.
    const [heartbeat] = (await sixb.storage.maintenanceHeartbeats?.list({ projectId })) ?? []
    expect(heartbeat?.passes).toContainEqual({
      id: "jobs",
      lastSucceededAt: expect.any(Date),
      consecutiveFailures: 0,
    })
  })
})
