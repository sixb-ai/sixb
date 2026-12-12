import { afterEach, expect, jest, test } from "bun:test"
import { waitForAbort } from "../src/run-fate"

afterEach(() => {
  jest.useRealTimers()
})

// An agent worker on a project without agents waits this way for its stop. Reproduce: pass `ms`
// to `setTimeout` as it is; the wait ends after 1 ms, and the worker restarts until it gives up.
test("waits for the abort alone when no time bounds it", async () => {
  jest.useFakeTimers()
  const controller = new AbortController()
  let ended = false
  const waiting = waitForAbort(Number.POSITIVE_INFINITY, controller.signal).then(() => {
    ended = true
  })

  jest.advanceTimersByTime(60_000)
  // `setImmediate` stays real under Bun's fake timers: whatever the timers resolved has run.
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve))
  expect(ended).toBe(false)

  controller.abort()
  await waiting
  expect(ended).toBe(true)
})
