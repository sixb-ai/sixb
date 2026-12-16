import { describe, expect, test } from "bun:test"
import {
  GIVE_UP_AFTER_MS,
  maySupersede,
  replacementStall,
  shouldGiveUp,
} from "../src/replacement-stall"

const startedAt = new Date("2026-06-01T12:00:00.000Z")
const queuedAt = new Date("2026-06-01T11:59:00.000Z")

/** A run claimed for its `attempt`, that last read further in `progressedIn`, at `progressedAt`. */
function run(attempt: number, progressedIn?: number, progressedAt = startedAt) {
  return {
    attempt,
    startedAt,
    queuedAt,
    ...(progressedIn === undefined
      ? {}
      : { lastProgress: { at: progressedAt, attempt: progressedIn } }),
  }
}

describe("replacementStall", () => {
  test("counts the attempts in a row since the run last read further", () => {
    expect(replacementStall(run(1))).toEqual({ attempts: 0, since: startedAt })
    expect(replacementStall(run(3))).toEqual({ attempts: 2, since: startedAt })

    const progressedAt = new Date("2026-06-01T12:30:00.000Z")
    expect(replacementStall(run(2, 1, progressedAt))).toEqual({ attempts: 0, since: progressedAt })
    expect(replacementStall(run(4, 1, progressedAt))).toEqual({ attempts: 2, since: progressedAt })
  })

  test("counts no attempt a deploy gave back", () => {
    // Attempt 3 got further, a deploy gave its attempt back, and the claim made it attempt 3 again.
    expect(replacementStall(run(3, 3)).attempts).toBe(0)
  })
})

describe("maySupersede", () => {
  // Removal proof: return true whenever the run has progressed; the first case below fails.
  test("spares a run that gets further, and lets go of one that has not or no longer does", () => {
    expect(maySupersede(run(2, 1))).toBe(false)
    expect(maySupersede(run(3, 1))).toBe(false)
    expect(maySupersede(run(4, 1))).toBe(true)
    expect(maySupersede(run(5))).toBe(true)
  })
})

describe("shouldGiveUp", () => {
  test("needs five attempts in a row that read nothing new, and an hour", () => {
    const hourLater = startedAt.getTime() + GIVE_UP_AFTER_MS

    expect(shouldGiveUp(run(7, 1), hourLater)).toBe(true)
    expect(shouldGiveUp(run(6, 1), hourLater)).toBe(false)
    expect(shouldGiveUp(run(7, 1), hourLater - 1)).toBe(false)
    expect(shouldGiveUp(run(6), hourLater)).toBe(true)
  })
})
