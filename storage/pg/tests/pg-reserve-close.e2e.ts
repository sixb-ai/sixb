import { describe, expect, test } from "bun:test"
import postgres from "postgres"

function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error("[SixbPg] DATABASE_URL is required. Run `bun run test:e2e` from @sixb/pg.")
  }
  return url
}

/** Within `ms`, or `"never settled"`: a lost reserve is never settled, so waiting would hang. */
function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | "never settled"> {
  return Promise.race([promise, Bun.sleep(ms).then(() => "never settled" as const)])
}

// Every transaction reserves a connection (`withReservedPgConnection`). postgres.js 3.4.x lost a
// reserve that waited while the pool's connection closed: it reopened the connection for the
// reserve and never handed it over, so a pool of one, such as the orchestrator's, waited forever
// on whatever was about to start a transaction. `createPgClient` leaves `max_lifetime` at its
// default, so this test opens the pool itself.
describe("PostgreSQL reserve across a connection closing", () => {
  // To see this test fail, pin `postgres` to 3.4.9 in package.json and run `bun install`.
  test("hands a waiting reserve a connection when its connection reaches its lifetime", async () => {
    const sql = postgres(databaseUrl(), { max: 1, max_lifetime: 1, onnotice: () => {} })
    try {
      // The only connection is still busy when its one-second lifetime ends, so it closes as soon
      // as this query is answered, with the reserve first in line for it.
      const busy = sql`SELECT pg_sleep(1.5)`.then(() => "answered")
      // postgres.js hands a query to the pool a microtask after `then`; a reserve asked before
      // that would take the connection first, and the query would wait behind it.
      await new Promise((resolve) => setImmediate(resolve))
      const reserving = sql.reserve()

      expect(await busy).toBe("answered")
      const reserved = await settledWithin(reserving, 5_000)
      expect(reserved).not.toBe("never settled")
      if (reserved === "never settled") return

      const [row] = await reserved<{ one: number }[]>`SELECT 1 AS one`
      expect(row?.one).toBe(1)
      reserved.release()
      expect(
        await settledWithin(
          sql`SELECT 1`.then(() => "answered"),
          5_000
        )
      ).toBe("answered")
    } finally {
      await sql.end({ timeout: 0 })
    }
  }, 15_000)
})
