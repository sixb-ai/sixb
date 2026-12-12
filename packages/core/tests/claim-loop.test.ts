import { afterEach, describe, expect, jest, test } from "bun:test"
import { claimLoop } from "../src/workers/claim-loop"

afterEach(() => {
  jest.useRealTimers()
})

async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

describe("claimLoop", () => {
  // Reproduce: await `input.claim()` without `withinClaimTimeout`; the loop waits on the first
  // claim for good, never retries, and never stops.
  test("a claim that never settles counts as failed, so the loop recovers and stops", async () => {
    jest.useFakeTimers()
    const stop = new AbortController()
    let claims = 0
    let done = false

    const running = claimLoop<string>({
      slots: 1,
      claiming: stop.signal,
      what: "an item",
      claim: () => {
        claims += 1
        return claims === 1 ? new Promise<never>(() => {}) : Promise.resolve(null)
      },
      hold: async () => {},
    }).then(() => {
      done = true
    })

    for (let second = 0; second < 62; second += 1) {
      jest.advanceTimersByTime(1_000)
      await flush()
    }

    expect(claims).toBeGreaterThan(1)
    stop.abort()
    await running
    expect(done).toBe(true)
  })
})
