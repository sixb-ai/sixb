import { expect, test } from "bun:test"
import type { LogRecord } from "@sixb/core/storage"
import { runLogStorageContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient } from "../src/pg-client"
import { PgLogStorage } from "../src/pg-log-storage"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

const tests = new Map<PostgresStorage, TestStorage>()

runLogStorageContractSuite("PostgresStorage", {
  createStorage: async () => {
    const test = await createTestStorage()
    tests.set(test.storage, test)
    return test.storage
  },
  cleanup: async (storage) => {
    tests.delete(storage)
    await disposeTestStorage(storage)
  },
  elapse: async (storage, ms) => {
    const test = tests.get(storage)
    if (!test) throw new Error("[Test] Unknown storage.")

    const sql = createPgClient({ ...test, max: 1 })
    try {
      await sql`UPDATE log_lines SET logged_at = logged_at - ${ms} * interval '1 millisecond'`
    } finally {
      await sql.end()
    }
  },
})

// Reproduce: drop the `turn` lock from `append`. The second append takes a later place and commits
// first, so a reader that saw it starts after the first one's lines and never reads them.
test("a reader misses no line of two appends at once", async () => {
  const own = await createTestStorage()
  const sql = createPgClient({ ...own, max: 2 })
  const projectId = "concurrent-logs"
  const line = (message: string): LogRecord => ({
    level: "info",
    message,
    at: "2026-01-01T00:00:00.000Z",
    context: { run: { kind: "sync", id: "s1" } },
  })

  const read: string[] = []
  let cursor: string | undefined
  const readOn = async () => {
    const after = cursor === undefined ? {} : { after: cursor }
    const page = await own.storage.logs.read({ projectId, limit: 10, ...after })
    read.push(...page.lines.map(({ message }) => message))
    cursor = page.cursor
  }

  try {
    let second: Promise<void> = Promise.resolve()
    await sql.begin(async (tx) => {
      await new PgLogStorage(tx).append({ projectId, lines: [line("first")] })
      second = own.storage.logs.append({ projectId, lines: [line("second")] })
      await waitForLockWait(own.connectionString, second)
      await readOn()
    })
    await second
    await readOn()

    expect(read).toEqual(["first", "second"])
  } finally {
    await sql.end({ timeout: 1 })
    await disposeTestStorage(own.storage)
  }
})
