import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createCleanup } from "../src/cleanup"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("cleanup", () => {
  test("undoes everything once, the latest first, past one that fails", async () => {
    const undone: string[] = []
    const listeners = process.listenerCount("SIGINT")
    const cleanup = createCleanup()
    cleanup.add(async () => undone.push("first"))
    cleanup.add(async () => {
      throw new Error("failed")
    })
    cleanup.add(async () => undone.push("last"))

    await Promise.all([cleanup.run(), cleanup.run()])

    expect(undone).toEqual(["last", "first"])
    expect(process.listenerCount("SIGINT")).toBe(listeners)
  })

  // Guard check: drop the signal listeners from createCleanup, and the file is never written.
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    test(`undoes it when ${signal} ends the process`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "sixb-cleanup-"))
      tempDirs.push(dir)
      const entry = join(dir, "entry.ts")
      await writeFile(
        entry,
        `
import { createCleanup } from ${JSON.stringify(resolve(import.meta.dir, "../src/cleanup.ts"))}
const cleanup = createCleanup()
cleanup.add(() => Bun.write(${JSON.stringify(join(dir, "undone"))}, "yes"))
setInterval(() => {}, 1000)
console.log("ready")
`
      )
      const child = Bun.spawn([process.execPath, entry], {
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 10_000,
        killSignal: "SIGKILL",
      })
      await child.stdout.getReader().read()
      child.kill(signal)

      expect(await child.exited).toBe(code)
      expect(await readFile(join(dir, "undone"), "utf8")).toBe("yes")
    })
  }
})
