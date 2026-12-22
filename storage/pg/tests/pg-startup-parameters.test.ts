import { afterEach, expect, spyOn, test } from "bun:test"
import { createServer, type Server } from "node:net"
import { PostgresStorage } from "../src"

// PgBouncer refuses a connection that sends a startup parameter it was not told to ignore, and the
// deployment docs list the ones to name. A parameter only some of the storage's connections send
// fails those alone: a process looks healthy, and loses its leases. Removal proof: give the lease
// client in `index.ts` one more parameter, or add one in `createPgClient` without its place in the
// docs.
const DOCUMENTED = ["enable_incremental_sort", "jit", "search_path"]

/** What PostgreSQL itself needs, and `application_name`, which PgBouncer follows. */
const HANDLED = ["application_name", "client_encoding", "database", "user"]

let server: Server | undefined

afterEach(() => {
  server?.close()
})

test("every connection of a storage sends the startup parameters a pooler is told of", async () => {
  using _ = spyOn(console, "error").mockImplementation(() => {})
  const { port, connections } = await startServer()
  const storage = new PostgresStorage({
    connectionString: `postgres://sixb:sixb@127.0.0.1:${port}/app`,
    connectTimeoutMillis: 1_000,
    shutdownTimeoutMillis: 1_000,
  })

  // The pool, the lease renewals and the listener, each on a connection of its own.
  const pending = [
    storage.ping(),
    storage.jobs.renew({ projectId: "p", kind: "k", key: "j", executionToken: "t" }),
  ].map((query) => query.catch(() => undefined))
  const watch = storage.wakeups.watch({ projectId: "p", topics: [], onReady: () => {} })
  const parameters = await connections(3)
  watch.stop()
  await storage.close()
  await Promise.all(pending)

  for (const sent of parameters) expect(sent).toEqual([...DOCUMENTED, ...HANDLED].sort())
})

/** A server that reads each connection's startup packet, and never answers it. */
async function startServer() {
  const received: string[][] = []
  let arrived = () => {}

  server = createServer((socket) => {
    socket.on("error", () => {})
    socket.once("data", (packet) => {
      received.push(startupParameters(packet))
      arrived()
    })
  })
  const listening = server
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve))

  return {
    port: (listening.address() as { port: number }).port,
    connections: async (count: number) => {
      while (received.length < count) {
        await new Promise<void>((resolve) => {
          arrived = resolve
        })
      }
      return received
    },
  }
}

/** The names in a startup packet: its length, the protocol version, then `name\0value\0` pairs. */
function startupParameters(packet: Buffer): string[] {
  const fields = packet.subarray(8).toString().split("\0")
  return fields.filter((field, index) => index % 2 === 0 && field !== "").sort()
}
