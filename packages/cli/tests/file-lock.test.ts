import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { withFileLock } from "../src/file-lock"

let folder = ""
let path = ""

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "sixb-lock-"))
  path = join(folder, "session.lock")
})

afterEach(() => rm(folder, { recursive: true, force: true }))

/** Takes the lock `count` times at once, and says how many ran, and how many at the same time. */
async function contend(count: number) {
  let running = 0
  let most = 0
  let ran = 0
  await Promise.all(
    Array.from({ length: count }, () =>
      withFileLock(path, async () => {
        running += 1
        most = Math.max(most, running)
        // Reads, so the others get to try while this one holds it.
        for (let read = 0; read < 5; read++) await readFile(path)
        running -= 1
        ran += 1
      })
    )
  )
  return { ran, most }
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"])
  await child.exited
  return child.pid
}

describe("withFileLock", () => {
  test("lets one through at a time, and leaves nothing behind", async () => {
    expect(await contend(20)).toEqual({ ran: 20, most: 1 })
    expect(await readdir(folder)).toEqual([])
  })

  test("lets go when the work fails", async () => {
    const failed = await withFileLock(path, async () => {
      throw new Error("offline")
    }).catch((error: unknown) => error)
    expect(failed).toMatchObject({ message: "offline" })
    expect(await readdir(folder)).toEqual([])
  })

  // Reproduce: drop the owner's check from withFileLock's release (src/file-lock.ts).
  test("leaves the lock to whoever took it over meanwhile", async () => {
    await withFileLock(path, () => writeFile(path, "another owner"))
    expect(await readFile(path, "utf8")).toBe("another owner")
  })

  // Reproduce: drop isDeadHere from abandonedOwner (src/file-lock.ts); this then takes 30 seconds.
  test("takes over at once from a command that was killed, one waiter at a time", async () => {
    await writeFile(path, JSON.stringify({ host: hostname(), pid: await deadPid(), id: "killed" }))
    expect(await contend(20)).toEqual({ ran: 20, most: 1 })
    expect(await readdir(folder)).toEqual([])
  })

  test("takes over a lock of another machine, or half written, only once it is old", async () => {
    for (const owner of [JSON.stringify({ host: "elsewhere", pid: 1, id: "away" }), ""]) {
      await writeFile(path, owner)
      // Older than a refresh may take: its owner may still be at it.
      const aWhileAgo = new Date(Date.now() - 22_000)
      await utimes(path, aWhileAgo, aWhileAgo)
      let taken = false
      const waiting = withFileLock(path, async () => {
        taken = true
      })
      // Another lock comes and goes meanwhile: long enough for the waiter to have looked.
      for (let other = 0; other < 20; other++) {
        await withFileLock(`${path}.other`, () => readFile(path))
      }
      expect(taken).toBe(false)

      const longAgo = new Date(Date.now() - 31_000)
      await utimes(path, longAgo, longAgo)
      await waiting
      expect(taken).toBe(true)
    }
  })
})
