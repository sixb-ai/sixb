import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDuckDbRuntime } from "../src/internal/duckdb-runtime"

describe("DuckLake driver e2e", () => {
  test("isolates spill files between runtimes and only cleans its own directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-spill-e2e-"))
    await writeFile(join(root, "keep.txt"), "caller-owned")
    const options = { config: { temp_directory: root, memory_limit: "64MB", threads: "1" } }
    const first = await createDuckDbRuntime(options)
    const second = await createDuckDbRuntime(options)
    try {
      const setting = "SELECT current_setting('temp_directory') AS directory"
      const [a] = await first.query(setting)
      const [b] = await second.query(setting)
      // Red check: pass options.config directly to DuckDBInstance.create(). Both engines then
      // use the same filenames; asserting isolation first avoids deliberately corrupting data.
      expect(a?.directory).not.toBe(b?.directory)
      expect(String(a?.directory).startsWith(root)).toBe(true)
      expect(String(b?.directory).startsWith(root)).toBe(true)
      await first.run(
        "CREATE TEMP TABLE spill AS SELECT i, md5(i::VARCHAR) AS value FROM range(1000000) t(i)"
      )
      await second.run(
        "CREATE TEMP TABLE spill AS SELECT i, md5((i+1)::VARCHAR) AS value FROM range(1000000) t(i)"
      )
      expect(
        await first.query("SELECT count(*) AS invalid FROM spill WHERE value != md5(i::VARCHAR)")
      ).toEqual([{ invalid: 0n }])
      await first.close()
      expect(
        await second.query(
          "SELECT count(*) AS invalid FROM spill WHERE value != md5((i+1)::VARCHAR)"
        )
      ).toEqual([{ invalid: 0n }])
    } finally {
      await first.close()
      await second.close()
      expect(await readdir(root)).toEqual(["keep.txt"])
      await rm(root, { recursive: true, force: true })
    }
  })

  test("preserves exact decimals across eager and exclusive queries, and rows read in batches", async () => {
    const runtime = await createDuckDbRuntime()
    const sql = `
      SELECT
        9007199254740993.123456789::DECIMAL(38, 9) AS amount,
        NULL::DECIMAL(38, 9) AS nullable_amount
    `

    try {
      const expected = {
        amount: "9007199254740993.123456789",
        nullable_amount: null,
      }

      expect(await runtime.query(sql)).toEqual([expected])
      expect(await runtime.withExclusive((exclusive) => exclusive.query(sql))).toEqual([expected])

      const rows = await runtime.queryRows(sql)
      expect(await Array.fromAsync(rows.batches())).toEqual([[expected]])
      rows.close()
    } finally {
      await runtime.close()
    }
  })
})
