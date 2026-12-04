import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  defineAction,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  prop,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage } from "./helpers"

// Concurrent Action commits on PostgreSQL. Each commit is a SERIALIZABLE transaction, and two of
// them abort each other even when they edit different objects: PostgreSQL reports a serialization
// failure, and the Action has to run its commit again the way it does for a read conflict.
//
// PostgreSQL aborts a transaction this way only once a concurrent one committed, and a run's next
// attempt starts after that commit, so it cannot lose to it again. A run can therefore lose at most
// once to each of the seven others: fewer than the nine transactions it gets (three Action
// attempts, of three Materializer transactions each), and more than the three it got before.
//
// Reproduce: in `translateActionPhaseError` (`packages/core/src/actions/run/normalize.ts`), drop
// the branch that turns a storage serialization failure into `action.read_conflict`. Five of the
// eight runs then fail with `action.phase_failed`.

const RUNS = 8

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true }), prop("status", "string")],
})

const markPaid = defineAction("mark-paid")
  .on(Invoice)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Invoice).byId(subject.primaryId).update({ status: "paid" })
  })

let testStorage: PostgresStorage
let storage: PostgresStorage
let host: SixbHost

beforeEach(async () => {
  const created = await createTestStorage()
  testStorage = created.storage

  // A pool as wide as the runs, so all of their commits are open at once.
  storage = new PostgresStorage({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: RUNS + 2,
  })
  host = new SixbHost({
    id: "pg-action-commits",
    ontology: [Invoice],
    actions: [markPaid],
    storage,
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    queues: new InMemoryQueues(),
  })
  await host.closeBroker()
})

afterEach(async () => {
  await storage.close()
  await disposeTestStorage(testStorage)
})

test("independent Action runs committed at once all succeed", async () => {
  const sixb = createTestSixb(host)
  for (let index = 0; index < RUNS; index++) {
    await sixb.objects(Invoice).upsert({ properties: { id: `inv-${index}`, status: "open" } })
  }

  const runs = await Promise.all(
    Array.from({ length: RUNS }, (_, index) =>
      sixb.objects(Invoice).byId(`inv-${index}`).requestAction({ action: markPaid, params: {} })
    )
  )

  expect(runs.map((run) => run.error?.code ?? run.status)).toEqual(
    Array.from({ length: RUNS }, () => "succeeded")
  )
  const { objects } = await sixb.objects(Invoice).query().list()
  expect(objects.map((invoice) => invoice.properties.status)).toEqual(
    Array.from({ length: RUNS }, () => "paid")
  )
})
