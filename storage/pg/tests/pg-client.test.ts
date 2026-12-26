import { describe, expect, test } from "bun:test"
import { createPgClient } from "../src/pg-client"

// The pool opens no connection until its first query, so configuration errors surface here
// without a database.
function client(connectionString: string, ssl?: "require" | "prefer") {
  return createPgClient({ connectionString, max: 1, schemaName: "public", ssl })
}

describe("createPgClient direct TLS", () => {
  test.each([
    ["postgres://db.example:5432/app?sslnegotiation=direct&sslmode=require", undefined],
    ["postgres://db.example:5432/app?sslnegotiation=direct&sslmode=verify-full", undefined],
    ["postgres://db.example:5432/app?sslnegotiation=direct&sslrootcert=system", undefined],
    // The ssl option stands in for the sslmode.
    ["postgres://db.example:5432/app?sslnegotiation=direct", "require"],
  ] as const)("accepts %s with ssl %p", async (connectionString, ssl) => {
    await client(connectionString, ssl).end()
  })

  test.each([
    ["postgres://db.example:5432/app?sslnegotiation=direct", "got no sslmode"],
    ["postgres://db.example:5432/app?sslnegotiation=direct&sslmode=prefer", 'got "prefer"'],
    ["postgres://db.example:5432/app?sslnegotiation=direct&sslmode=disable", 'got "disable"'],
  ])("refuses a mode that could fall back to plaintext: %s", (connectionString, message) => {
    expect(() => client(connectionString)).toThrow(message)
  })

  test("refuses several hosts", () => {
    expect(() =>
      client("postgres://a.example:5432,b.example:5432/app?sslnegotiation=direct&sslmode=require")
    ).toThrow("one TCP host:port")
  })
})

describe("createPgClient idle connections", () => {
  const options = { connectionString: "postgres://u:p@127.0.0.1:1/db", schemaName: "s", max: 1 }

  test("are closed after a minute unless configured", () => {
    expect(createPgClient(options).options.idle_timeout).toBe(60)
    expect(createPgClient({ ...options, idleTimeoutMillis: 5_000 }).options.idle_timeout).toBe(5)
  })
})

describe("createPgClient application name", () => {
  const options = { connectionString: "postgres://u:p@127.0.0.1:1/db", schemaName: "s", max: 1 }
  const nameOf = (sql: ReturnType<typeof createPgClient>) => sql.options.connection.application_name

  test("names the connections, unless the connection string does", () => {
    expect(nameOf(createPgClient({ ...options, applicationName: "sixb web" }))).toBe("sixb web")
    expect(
      nameOf(
        createPgClient({
          ...options,
          connectionString: `${options.connectionString}?application_name=shop`,
          applicationName: "sixb web",
        })
      )
    ).toBe("shop")
  })
})

// Red check: spread `user` and `password` before the connection string's own, or read them from
// `options` alone: a branch then connects as production.
describe("createPgClient on a branch", () => {
  const branch = {
    login: { user: "sixb_branch_ab12", password: "drawn-for-it" },
    lockScope: "app_branch_churn",
  }
  const target = { schemaName: "app_branch_churn", max: 1, branch }

  test.each([
    { ...target, connectionString: "postgres://prod:secret@db.test:5432/shop" },
    { ...target, host: "db.test", database: "shop", user: "prod", password: "secret" },
  ])("connects with the branch's login, wherever the project's is", (options) => {
    const { user, pass, host, database } = createPgClient(options).options

    expect({ user, pass, host, database }).toEqual({
      user: "sixb_branch_ab12",
      pass: "drawn-for-it",
      host: ["db.test"],
      database: "shop",
    })
  })
})
