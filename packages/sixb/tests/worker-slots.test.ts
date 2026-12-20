import { describe, expect, test } from "bun:test"
import { withWorkerSlots, workerSlots } from "../src/lib/worker-slots"

describe("worker slots", () => {
  test("follow the lake's operations, the storage's and the cores", () => {
    expect(workerSlots({ cpus: 8, lakeOperations: 4, storageOperations: 10 })).toEqual({
      pipeline: 4,
      sync: 4,
      workflow: 8,
      projection: 4,
    })

    // Projections also compute: more storage does not help a process that has one core.
    expect(workerSlots({ cpus: 1, lakeOperations: 1, storageOperations: 40 })).toMatchObject({
      workflow: 38,
      projection: 2,
    })
  })

  test("never fall under one, whatever the providers can run", () => {
    const one = { pipeline: 1, sync: 1, workflow: 1, projection: 1 }

    expect(workerSlots({ cpus: 8 })).toEqual(one)
    expect(workerSlots({ cpus: 8, lakeOperations: 1, storageOperations: 2 })).toEqual(one)
  })

  test("a value the operator set wins", () => {
    // Red check: spread `configured` first in withWorkerSlots; the projection gets the storage's.
    const concurrency = withWorkerSlots(
      { pipeline: 7, projection: 20 },
      { lakeStorage: { maxConcurrentOperations: 4 }, storage: { maxConcurrentOperations: 10 } }
    )

    expect(concurrency).toEqual({ pipeline: 7, projection: 20, sync: 4, workflow: 8 })
  })
})
