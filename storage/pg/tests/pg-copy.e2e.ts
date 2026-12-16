import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyIn } from "../src/copy"
import { createPgClient, type SQL } from "../src/pg-client"
import { runPgTransaction } from "../src/transactions"

function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error("[SixbPg] DATABASE_URL is required. Run `bun run test:e2e` from @sixb/pg.")
  }
  return url
}

describe("PostgreSQL COPY FROM STDIN", () => {
  const table = `copy_${crypto.randomUUID().replaceAll("-", "")}`
  const statement = `COPY ${table} (n) FROM STDIN`
  let sql: SQL

  beforeAll(async () => {
    sql = createPgClient({ connectionString: databaseUrl(), max: 1, schemaName: "public" })
    await sql.unsafe(`CREATE TABLE ${table} (n integer NOT NULL)`)
  })
  afterAll(async () => {
    await sql.unsafe(`DROP TABLE IF EXISTS ${table}`)
    await sql.end()
  })

  async function rowCount(): Promise<number> {
    const [row] = await sql.unsafe<{ count: number }[]>(
      `SELECT count(*)::integer AS count FROM ${table}`
    )
    return row?.count ?? Number.NaN
  }

  test("resolves once the server has accepted every chunk", async () => {
    // Past the stream's buffer, so writing waits for it to drain.
    const many = Array.from({ length: 200_000 }, (_, n) => `${n}\n`).join("")
    await runPgTransaction(sql, (tx) => copyIn(tx, statement, ["1\n2\n", many]))
    expect(await rowCount()).toBe(200_002)
    await sql.unsafe(`TRUNCATE ${table}`)
  })

  // To see these fail, settle `copyIn` on `stream.end(() => …)` without listening for the
  // stream's error: postgres.js 4 calls that back before it destroys the stream with the server's
  // error, so the copy reports success and the error is thrown out of the process.
  test("rejects with the server's reason when it refuses a row", async () => {
    const error = await runPgTransaction(sql, (tx) =>
      copyIn(tx, statement, ["3\nnot-a-number\n4\n"])
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(`PostgreSQL refused a row (COPY ${table})`)
    expect((error as Error).message).toContain("invalid input syntax for type integer")
    expect(await rowCount()).toBe(0)
  })

  test("rejects outside a transaction too, and the connection stays usable", async () => {
    const connection = await sql.reserve()
    try {
      const error = await copyIn(connection, statement, ["5\nbad\n"]).catch(
        (caught: unknown) => caught
      )
      expect((error as Error).message).toContain("PostgreSQL refused a row")
    } finally {
      connection.release()
    }
    expect(await rowCount()).toBe(0)
  })
})
