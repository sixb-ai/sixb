import { expect, test } from "bun:test"
import { createPgClient } from "../src/pg-client"

const branch = { login: { user: "sixb_branch_ab12", password: "drawn" }, lockScope: "shop_branch" }

/** Where a branch's pool connects, and as whom: it opens nothing until a query. */
function target(options: Partial<Parameters<typeof createPgClient>[0]>) {
  const { database, user, pass } = createPgClient({
    max: 1,
    schemaName: "shop_branch",
    branch,
    ...options,
  }).options as unknown as { database: string; user: string; pass: string }
  return { database, user, pass }
}

// Reproduce: drop `productionDatabase` from `createPgClient`. An address without a database means the
// user's own: the branch looks for one named after its login, which nobody made.
test.each([
  ["names it", { connectionString: "postgres://shop:secret@db.example.com/orders" }, "orders"],
  ["names none", { connectionString: "postgres://shop:secret@db.example.com:5432" }, "shop"],
  ["is spelled out", { host: "db.example.com", database: "orders", user: "shop" }, "orders"],
  ["is spelled out without one", { host: "db.example.com", user: "shop" }, "shop"],
])(
  "a branch opens production's database as its own login, when the address %s",
  (_case, options, database) => {
    expect(target(options)).toEqual({
      database,
      user: branch.login.user,
      pass: branch.login.password,
    })
  }
)
