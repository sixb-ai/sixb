import { jest } from "bun:test"

/** Moves the fake clock on until `awaited` settles; under `jest.useFakeTimers()`. */
export async function underFakeTime<T>(awaited: Promise<T>, stepMs = 250): Promise<T> {
  let settled = false
  void awaited.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  for (let step = 0; step < 4_000 && !settled; step += 1) {
    jest.advanceTimersByTime(stepMs)
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  }
  return awaited
}
