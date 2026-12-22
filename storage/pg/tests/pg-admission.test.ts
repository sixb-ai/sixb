import { afterEach, expect, jest, test } from "bun:test"
import { isSixbError } from "@sixb/core/internal/errors"
import { PgAdmission, type PgWork } from "../src/admission"

afterEach(() => {
  jest.useRealTimers()
})

const TIMEOUT_MS = 30_000

/** Asks for places in the order given, and tells which were granted, in which order. */
function line(admission: PgAdmission) {
  const granted: string[] = []
  const leave = new Map<string, () => void>()

  return {
    granted,
    ask: (name: string, work: Exclude<PgWork, "short">) =>
      admission.enter(work, TIMEOUT_MS).then((leaves) => {
        granted.push(name)
        leave.set(name, leaves)
      }),
    /** Gives `name`'s place back, and lets those it admits take theirs. */
    done: async (name: string) => {
      leave.get(name)?.()
      await settled()
    },
  }
}

async function settled(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve()
}

test("work that may last leaves one connection of the pool, and takes its places in turn", async () => {
  // Red check: give it as many places as connections in PgAdmission; `d` starts beside the others.
  const { ask, done, granted } = line(new PgAdmission({ connections: 4 }))
  for (const name of ["a", "b", "c", "d", "e"]) void ask(name, "long")
  await settled()
  expect(granted).toEqual(["a", "b", "c"])

  await done("b")
  expect(granted).toEqual(["a", "b", "c", "d"])

  await done("a")
  expect(granted).toEqual(["a", "b", "c", "d", "e"])
})

test("the smallest pools still have a place", async () => {
  for (const connections of [1, 2]) {
    const { ask, done, granted } = line(new PgAdmission({ connections }))
    void ask("a", "long")
    void ask("b", "aggregate")
    await settled()
    expect(granted).toEqual(["a"])

    await done("a")
    expect(granted).toEqual(["a", "b"])
  }
})

test("an aggregate waits for the one before it, and holds nobody else up", async () => {
  // Red check: admit only the first in line in PgAdmission's #leave; `edit` then waits for `count 2`.
  const { ask, done, granted } = line(new PgAdmission({ connections: 4 }))
  void ask("count 1", "aggregate")
  void ask("search 1", "long")
  void ask("search 2", "long")
  void ask("count 2", "aggregate")
  void ask("edit", "long")
  await settled()
  expect(granted).toEqual(["count 1", "search 1", "search 2"])

  await done("search 1")
  expect(granted).toEqual(["count 1", "search 1", "search 2", "edit"])

  await done("count 1")
  expect(granted.at(-1)).toBe("count 2")
})

test("work that waited too long gives up, saying why, and takes no place afterwards", async () => {
  jest.useFakeTimers()
  const { ask, done, granted } = line(new PgAdmission({ connections: 2 }))
  void ask("a", "long")
  await settled()

  const refused = ask("b", "long").catch((error: unknown) => error)
  jest.advanceTimersByTime(TIMEOUT_MS)
  const error = await refused

  expect(isSixbError(error) && error.code === "storage.unavailable").toBe(true)
  expect((error as Error).message).toContain("Gave up after waiting 30 s for a database connection")
  expect((error as Error).message).toContain("at most 1 of its transactions, searches and counts")

  await done("a")
  await ask("c", "long")
  expect(granted).toEqual(["a", "c"])
})
