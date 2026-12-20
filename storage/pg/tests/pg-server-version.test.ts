import { expect, test } from "bun:test"
import { createPostgresStorageMigrators } from "../src/migrations"
import type { SQL } from "../src/pg-client"

// Red check: drop the call to `requireSupportedServer`; the migration then takes a connection.
test("refuses a server older than PostgreSQL 14 before it changes anything", async () => {
  const statements: string[] = []
  const sql = {
    unsafe: async (text: string) => {
      statements.push(text)
      return [{ number: 130_014, version: "13.14" }]
    },
    reserve: async () => {
      throw new Error("[Test] The migration started.")
    },
  } as unknown as SQL

  const [migrator] = createPostgresStorageMigrators(sql, "sixb")

  await expect(migrator?.migrate()).rejects.toThrow(
    "[SixbPg] Sixb needs PostgreSQL 14 or later; this server runs 13.14."
  )
  expect(statements).toHaveLength(1)
})
