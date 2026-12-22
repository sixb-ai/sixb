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
  // Red check: give `places` as many as there are connections in PgAdmission; `edit 2` then starts
  // beside the others.
  const { ask, done, granted } = line(new PgAdmission({ connections: 4 }))
  void ask("edit 1", "write")
  void ask("search 1", "scan")
  void ask("search 2", "scan")
  void ask("edit 2", "write")
  void ask("edit 3", "write")
  await settled()
  expect(granted).toEqual(["edit 1", "search 1", "search 2"])

  await done("search 1")
  expect(granted).toEqual(["edit 1", "search 1", "search 2", "edit 2"])

  await done("edit 1")
  expect(granted).toEqual(["edit 1", "search 1", "search 2", "edit 2", "edit 3"])
})

test.each([
  ["write", "scan"],
  ["scan", "write"],
  ["aggregate", "write"],
] as const)("every place is never a %s: one is left to a %s", async (many, other) => {
  // Red check: give `write` and `scan` the limit of `places` in PgAdmission; the last one then
  // waits for one of those before it.
  const { ask, granted } = line(new PgAdmission({ connections: 4, aggregates: 4 }))
  for (const name of ["a", "b", "c", "d"]) void ask(name, many)
  await settled()
  expect(granted).toEqual(["a", "b"])

  void ask("other", other)
  await settled()
  expect(granted).toEqual(["a", "b", "other"])
})

test("the smallest pools still have a place", async () => {
  for (const connections of [1, 2]) {
    const { ask, done, granted } = line(new PgAdmission({ connections }))
    void ask("a", "write")
    void ask("b", "aggregate")
    await settled()
    expect(granted).toEqual(["a"])

    await done("a")
    expect(granted).toEqual(["a", "b"])
  }
})

test("an aggregate waits for the one before it, and holds nobody else up", async () => {
  // Red check: drop "aggregate" from what an aggregate counts in; `count 2` then starts at once.
  const { ask, done, granted } = line(new PgAdmission({ connections: 4 }))
  void ask("count 1", "aggregate")
  void ask("count 2", "aggregate")
  void ask("search", "scan")
  void ask("edit", "write")
  await settled()
  expect(granted).toEqual(["count 1", "search", "edit"])

  await done("search")
  expect(granted).toEqual(["count 1", "search", "edit"])

  await done("count 1")
  expect(granted.at(-1)).toBe("count 2")
})

test("work that waited too long gives up, saying why, and takes no place afterwards", async () => {
  jest.useFakeTimers()
  const { ask, done, granted } = line(new PgAdmission({ connections: 2 }))
  void ask("a", "write")
  await settled()

  const refused = ask("b", "write").catch((error: unknown) => error)
  jest.advanceTimersByTime(TIMEOUT_MS)
  const error = await refused

  expect(isSixbError(error) && error.code === "storage.unavailable").toBe(true)
  expect((error as Error).message).toContain("Gave up after waiting 30 s for a database connection")
  expect((error as Error).message).toContain("at most 1 of its transactions at once")

  await done("a")
  await ask("c", "write")
  expect(granted).toEqual(["a", "c"])
})
