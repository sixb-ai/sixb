import { describe, expect, test } from "bun:test"
import { matchesWorkerSizes } from "../src/storage/run-claim"
import { workerDuckDbLimits, workerSizeFromEnv } from "../src/workers/sizes"

describe("worker sizing helpers", () => {
  test("workerSizeFromEnv returns undefined when unset and rejects unknown sizes", () => {
    expect(workerSizeFromEnv({})).toBeUndefined()
    expect(workerSizeFromEnv({ SIXB_WORKER_SIZE: "  " })).toBeUndefined()
    expect(workerSizeFromEnv({ SIXB_WORKER_SIZE: "large" })).toBe("large")
    expect(() => workerSizeFromEnv({ SIXB_WORKER_SIZE: "huge" })).toThrow(
      "[Sixb] Invalid SIXB_WORKER_SIZE 'huge'"
    )
  })

  test("workerDuckDbLimits scales memory by dedicated vs shared ratio and constrainedMemory cap", () => {
    expect(workerDuckDbLimits({ size: "large" })).toEqual({
      threads: "4",
      memory_limit: "7372MiB",
    })
    expect(workerDuckDbLimits({ size: "large", dedicatedSingleSlot: true })).toEqual({
      threads: "4",
      memory_limit: "10649MiB",
    })
    // Bounded by a smaller container memory cap when provided.
    expect(
      workerDuckDbLimits({
        size: "large",
        dedicatedSingleSlot: true,
        constrainedMemoryBytes: 4 * 1024 ** 3,
      })
    ).toEqual({
      threads: "4",
      memory_limit: "2662MiB",
    })
    // Ignores non-finite or zero constrainedMemory values.
    expect(
      workerDuckDbLimits({
        size: "small",
        constrainedMemoryBytes: Number.POSITIVE_INFINITY,
      })
    ).toEqual({
      threads: "1",
      memory_limit: "921MiB",
    })
  })

  test("matchesWorkerSizes treats unsized work as small and rejects empty lists", () => {
    expect(matchesWorkerSizes(undefined, undefined)).toBe(true)
    expect(matchesWorkerSizes("large", undefined)).toBe(true)
    expect(matchesWorkerSizes(undefined, [])).toBe(false)
    expect(matchesWorkerSizes("small", [])).toBe(false)
    expect(matchesWorkerSizes(undefined, ["large"])).toBe(false)
    expect(matchesWorkerSizes(undefined, ["small", "large"])).toBe(true)
    expect(matchesWorkerSizes("large", ["medium", "large"])).toBe(true)
  })
})
