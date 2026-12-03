import { expect, test } from "bun:test"
import { PostgresStorage } from "../src"

// A branch's sandbox reaches production's PostgreSQL only where the storage said it connects.
// Guard check: set `endpoints` to `[]` in `PostgresStorage`'s constructor: no
// endpoint is listed, and the sandbox's network leaves the database out.

test("says where it connects, by host and port, without its login", async () => {
  const storage = new PostgresStorage({
    connectionString: "postgres://shop:secret@db.example.com:6543/shop?sslmode=require",
  })

  try {
    expect(storage.endpoints).toEqual([{ name: "PostgreSQL", url: "db.example.com:6543" }])
  } finally {
    await storage.close()
  }
})

test("defaults to localhost:5432, and says nothing of a Unix socket", async () => {
  const local = new PostgresStorage({ database: "shop" })
  const socket = new PostgresStorage({ host: "/var/run/postgresql", database: "shop" })

  try {
    expect(local.endpoints).toEqual([{ name: "PostgreSQL", url: "localhost:5432" }])
    expect(socket.endpoints).toEqual([])
  } finally {
    await Promise.all([local.close(), socket.close()])
  }
})
