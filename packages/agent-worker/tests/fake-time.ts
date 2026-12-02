import { jest } from "bun:test"

const MAX_STEPS = 2_000
const STEPS_PER_EXTRA_TURN = 100

/**
 * One real event-loop turn, so pending I/O settles while timers are fake. A message is used because
 * a `setImmediate` callback was seen to wait up to a second for an unrelated wake-up in this mode.
 */
export function realLoopTurn(): Promise<void> {
  const { port1, port2 } = new MessageChannel()
  return new Promise((resolve) => {
    port1.onmessage = () => {
      port1.close()
      port2.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

/**
 * Drive fake timers until `check` holds. Each step takes real event-loop turns, then moves fake time
 * forward by `stepMs`. A step of 0 never moves the clock, to wait for a phase without letting a
 * deadline pass (Bun's `advanceTimersByTime(0)` moves it 1ms, so it is not called).
 *
 * The longer it takes, the more turns a step has: files and processes answer in real time, which a
 * busy machine stretches, and fake time must not run out before they do.
 */
export async function underFakeTime<T>(
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  label: string,
  stepMs = 50
): Promise<T> {
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const turns = 1 + Math.floor(step / STEPS_PER_EXTRA_TURN)
    for (let turn = 0; turn < turns; turn += 1) await realLoopTurn()
    const value = await check()
    if (value !== null && value !== undefined && value !== false) return value
    if (stepMs > 0) jest.advanceTimersByTime(stepMs)
  }
  throw new Error(`[test] ${label} did not settle under fake time.`)
}

/** What a promise settles to, driving fake time until it does. */
export async function settleUnderFakeTime<T>(promise: Promise<T>, label: string): Promise<T> {
  let outcome: { readonly value: T } | { readonly error: unknown } | undefined
  promise.then(
    (value) => {
      outcome = { value }
    },
    (error: unknown) => {
      outcome = { error }
    }
  )
  const settled = await underFakeTime(() => outcome, label)
  if ("error" in settled) throw settled.error
  return settled.value
}
