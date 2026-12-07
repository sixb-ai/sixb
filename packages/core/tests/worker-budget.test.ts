import { describe, expect, test } from "bun:test"
import { workerBudget } from "../src/workers"
import { workerLimits } from "../src/workers/provider"

const MB = 1024 ** 2

describe("workerBudget", () => {
  // Ignore the cap to watch a worker on a small machine hold itself to its whole size.
  test("holds a worker to the memory its provider caps it at, below its size", () => {
    const env = { SIXB_WORKER_MEMORY_MB: "1024", SIXB_WORKER_SIZE: "medium" }

    expect(workerBudget("medium", env).memoryBytes).toBe(1024 * MB)
    expect(workerLimits(env)).toEqual({ size: "medium", cpu: 2, memoryBytes: 1024 * MB })
    // A cap past its size leaves its size.
    expect(workerBudget("small", { SIXB_WORKER_MEMORY_MB: "65536" }).memoryBytes).toBe(2048 * MB)
  })

  test("refuses a cap that is not a positive number", () => {
    expect(() => workerBudget("small", { SIXB_WORKER_MEMORY_MB: "lots" })).toThrow(
      "[SixbWorker] SIXB_WORKER_MEMORY_MB is 'lots'. Use a positive number of MB."
    )
  })
})
