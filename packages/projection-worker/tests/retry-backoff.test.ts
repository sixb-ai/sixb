import { describe, expect, test } from "bun:test"
import { projectionRetryDelayMs } from "../src/retry-backoff"

describe("projection retry backoff", () => {
  test("grows exponentially and caps the delay without capping attempts", () => {
    const delay = (attempt: number) => projectionRetryDelayMs({ runId: "projection-1", attempt })

    expect(delay(1)).toBeGreaterThanOrEqual(500)
    expect(delay(2)).toBeGreaterThanOrEqual(1_000)
    expect(delay(8)).toBeGreaterThanOrEqual(64_000)
    expect(delay(100_000)).toBeLessThanOrEqual(5 * 60_000)
  })

  test("uses stable per-run jitter", () => {
    const first = projectionRetryDelayMs({ runId: "projection-1", attempt: 4 })
    expect(projectionRetryDelayMs({ runId: "projection-1", attempt: 4 })).toBe(first)
    expect(projectionRetryDelayMs({ runId: "projection-2", attempt: 4 })).not.toBe(first)
  })
})
