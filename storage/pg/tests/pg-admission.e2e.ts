import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  link,
  type ObjectQuery,
  prop,
  SixbHost,
} from "@sixb/core"
import { compileSelectedObjectReadScope, type ObjectReadStorage } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

// A storage's pool keeps its last connection for short work (README.md, "Work that may last").
// Removal proof: drop `limitLastingWork` from the constructor in `index.ts`. The waiting edits, or
// lists, then hold both connections of the smallest pool, and every read here waits for them.

const PROJECT = "admission"

const Order = defineObjectType({
  id: "AdmissionOrder",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("total", "integer")],
  links: [link.self("next")],
})

const free = { projectId: PROJECT, objectTypeId: Order.id, primaryId: "free" }

let storage: PostgresStorage
let connectionString: string
let other: SQL
let host: SixbHost

beforeEach(async () => {
  const created = await createTestStorage({ max: 2 })
  storage = created.storage
  connectionString = created.connectionString
  other = createPgClient({ connectionString, schemaName: created.schemaName, max: 1 })

  host = new SixbHost({
    id: PROJECT,
    ontology: [Order],
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  // Its background dispatch would take the pool's place in turn with what is tested here.
  await host.closeBroker()
  await edit(free.primaryId, 1)
})

afterEach(async () => {
  await other.end()
  await disposeTestStorage(storage)
})

test("edits that wait for a row hold up neither the reads of other objects nor claims", async () => {
  const ids = ["locked-1", "locked-2", "locked-3"]
  for (const id of ids) await edit(id, 1)
  const lock = await hold(
    (tx) => tx`SELECT 1 FROM objects WHERE primary_id = ANY(${ids}) FOR UPDATE`
  )

  const edits = Promise.all(ids.map((id) => edit(id, 2)))
  await waitForLockWait(connectionString, edits)
  const read = await within(2_000, readFreeObject())
  const shared = await within(2_000, sharedReader().getByPrimaryId(free))
  const claims = await within(2_000, claimEachKind())
  // As the check of a shared page's session, which each of its requests starts with.
  const checked = await within(
    2_000,
    storage.transaction(async () => "checked", { short: true })
  )
  await lock.release()
  await edits

  expect(read).toEqual(["free", "free"])
  expect(shared).toMatchObject({ primaryId: "free" })
  expect(claims).toEqual([null, null, null, null])
  expect(checked).toBe("checked")
})

test("lists that take long leave the reads of objects alone", async () => {
  // The lists follow links, which this holds: they last as long as it does.
  const lock = await hold((tx) => tx`LOCK TABLE links IN ACCESS EXCLUSIVE MODE`)
  const query: ObjectQuery = {
    kind: "traverse",
    input: { kind: "start", objectTypeId: Order.id },
    linkId: "next",
    direction: "outgoing",
  }

  const lists = Promise.all([
    storage.objects.queryObjects!({ projectId: PROJECT, query }),
    storage.objects.queryObjects!({ projectId: PROJECT, query, includeTotal: false }),
    storage.objects.countObjects!({ projectId: PROJECT, query }),
  ])
  await waitForLockWait(connectionString, lists)
  const read = await within(2_000, readFreeObject())
  await lock.release()
  await lists

  expect(read).toEqual(["free", "free"])
})

/** The free object as `/ready` and an object page read: by its id, and in a query that names it. */
async function readFreeObject(): Promise<readonly (string | undefined)[]> {
  await storage.ping()

  const row = await storage.objects.getByPrimaryId(free)
  const { objects } = await storage.objects.queryObjects!({
    projectId: PROJECT,
    query: { kind: "refs", refs: [free] },
  })
  return [row?.primaryId, objects[0]?.primaryId]
}

/** One claim per query that takes work, each finding none. */
function claimEachKind(): Promise<readonly unknown[]> {
  return Promise.all([
    storage.syncRuns.claimNext({ projectId: PROJECT }),
    storage.jobs.claimNext({ projectId: PROJECT, kinds: ["none"] }),
    storage.workflowRuns.claimNext({
      projectId: PROJECT,
      definitionHashes: new Map([["none", "hash"]]),
    }),
    storage.workflowRuns.agentNodes.claimNext({ projectId: PROJECT }),
  ])
}

/** Reads through a share of the free object: each takes a transaction, for one snapshot. */
function sharedReader(): ObjectReadStorage {
  return storage.objects.createSelectedReadScope({
    projectId: PROJECT,
    scope: compileSelectedObjectReadScope({
      kind: "selected",
      roots: [
        {
          anchor: { objectTypeId: Order.id, primaryId: free.primaryId },
          node: { objects: [{ objectTypeId: Order.id, propertyIds: ["id"] }], links: [] },
        },
      ],
    }),
    limits: { maxTraversalFacts: 100, maxOutputJsonBytes: 100_000 },
  })
}

function edit(id: string, total: number): Promise<unknown> {
  return createTestSixb(host).objects(Order).upsert({ properties: { id, total } })
}

/** Another session's transaction, holding the lock it takes until released. */
async function hold(take: (tx: SQL) => Promise<unknown>) {
  const connection = await other.reserve()
  await connection.unsafe("BEGIN")
  await take(connection as unknown as SQL)

  return {
    release: async () => {
      await connection.unsafe("COMMIT")
      connection.release()
    },
  }
}

/** `promise`'s value, or "still waiting" once `ms` have passed. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "still waiting"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"still waiting">((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), ms)
  })
  try {
    return await Promise.race([promise, bound])
  } finally {
    clearTimeout(timer)
  }
}
