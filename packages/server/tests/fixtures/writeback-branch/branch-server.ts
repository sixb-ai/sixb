import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSixb,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"
import { SixbServer } from "../../../src/server"
import { branchable } from "../../helpers"
import { billingProject } from "./project"

// The billing project's branch, as production starts one: its own process with `SIXB_BRANCH` and
// the branch's key set, on production's database, opened by createSixb() like any project. It
// prints its URL, and stops when its parent closes its stdin.

const env = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const { definitions } = billingProject(env("LEDGER_URL"))
const storage = new PostgresStorage({
  connectionString: env("DATABASE_URL"),
  schemaName: env("SCHEMA"),
  max: 12,
})

// The lake and the files are not what this branch is about: each opens on a store of its own.
const host = await createSixb({
  ...definitions,
  projectRoot: await mkdtemp(join(tmpdir(), "billing-branch-")),
  storage,
  lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
  blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
  broker: new InMemoryBroker(),
  queues: new InMemoryQueues(),
})

const server = new SixbServer({
  host,
  port: 0,
  hostname: "127.0.0.1",
  quiet: true,
  browser: { publicOrigin: env("SIXB_BRANCH_PUBLIC_ORIGIN"), allowedOrigins: [] },
})
await server.start()
console.log(JSON.stringify({ url: `http://127.0.0.1:${server.getPort()}` }))

for await (const _ of Bun.stdin.stream()) {
  // Nothing is read: the loop ends when the parent closes stdin, or dies.
}
await server.stop({ timeoutMs: 0 })
process.exit(0)
