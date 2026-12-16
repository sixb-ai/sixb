import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import {
  type AuthorizationContext,
  can,
  col,
  type DatasetDefinition,
  type DatasetRow,
  defineDataset,
  defineGroup,
  defineMarking,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineProjection,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  resolveAuthorizationContext,
  SixbHost,
  type StoredDomainEvent,
} from "@sixb/core"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import type { DatasetColumnLineage, DatasetVersion } from "@sixb/core/lake-storage"
import type { ProjectionRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { ProjectionWorker } from "../src"

// A step computed `title` from the marked `amount`, and `Invoice.title` declared the marking. The
// step is fixed and the marking removed; the pipeline reruns and the projection applies a version
// whose titles are real. Objects then hold real titles. Events name what changed and carry no
// values, so none holds an amount: not the `before` values the projection replaced, not the rows
// it deleted, not what a user's edit changed.
//
// Pipeline versions are committed as the pipeline worker commits them (producer, inputs, lineage):
// the in-memory lake cannot analyze SQL.

const warn = spyOn(console, "warn").mockImplementation(() => {})
afterAll(() => warn.mockRestore())

const projectId = "event-markings"
const financial = defineMarking("financial")
const sales = defineGroup("sales")
const finance = defineGroup("finance")

const rawInvoices = defineDataset("raw_invoices", {
  schema: [
    col("id", "string"),
    col("title", "string"),
    col("amount", "decimal", { markings: [financial] }),
  ],
})

const invoices = defineDataset("invoices", {
  schema: [col("id", "string"), col("title", "string"), col("amount", "decimal")],
})

const normalize = definePipelineStep("normalize-invoices")
  .inputs({ invoices: rawInvoices })
  .output(invoices)
  .sql(({ invoices }) => `SELECT id, title, amount FROM ${invoices}`)

const RAW = [
  { id: "inv-1", title: "July maintenance", amount: "120" },
  { id: "inv-2", title: "Chiller retrofit", amount: "4500" },
]

/** What the first step computed from `amount`: no reader without `financial` may receive it. */
const AMOUNTS = new Set(RAW.map((row) => row.amount))

interface Shared {
  readonly storage: InMemoryStorage
  readonly lake: InMemoryLakeStorage
  readonly broker: InMemoryBroker
}

/** One deployment of the code over the storage, lake and broker every deployment shares. */
function deploy(shared: Shared, titleMarked: boolean) {
  const Invoice = defineObjectType({
    id: "Invoice",
    name: "Invoice",
    properties: [
      prop("id", "string", { required: true, primary: true }),
      prop("title", "string", titleMarked ? { markings: [financial] } : {}),
      prop("notes", "string"),
      prop("amount", "decimal", { markings: [financial] }),
    ],
  })

  const host = new SixbHost({
    id: projectId,
    ontology: [Invoice],
    markings: [financial],
    groups: [sales, finance],
    roles: [
      defineRole("invoice-reader", {
        grantedTo: [sales, finance],
        grants: [can.view([Invoice]), can.edit(Invoice)],
      }),
      defineRole("finance-clearance", { grantedTo: [finance], clearances: [financial] }),
    ],
    datasets: [rawInvoices, invoices],
    pipelines: [definePipeline("finance").then(normalize)],
    projections: [
      defineProjection("invoices", Invoice)
        .fromDataset(invoices)
        .properties({ id: "id", title: "title", amount: "amount" }),
    ],
    broker: shared.broker,
    storage: shared.storage,
    lakeStorage: shared.lake,
    blobStorage: new InMemoryBlobStorage(),
  })

  const reader = (groupId: string): AuthorizationContext =>
    resolveAuthorizationContext({
      principal: { type: "user", id: `user-${groupId}` },
      groupIds: [groupId],
      roles: host.definitions.security.listResolvedRoles(),
    })

  return {
    host,
    Invoice,
    sales: createTestSixb(host, { authorization: reader("sales") }),
    finance: createTestSixb(host, { authorization: reader("finance") }),
  }
}

type Deployment = ReturnType<typeof deploy>

/** A raw sync, then the `invoices` version the step computed from it. */
async function runPipeline(
  lake: InMemoryLakeStorage,
  raw: readonly DatasetRow[],
  output: readonly DatasetRow[],
  titleFrom: "title" | "amount"
): Promise<DatasetVersion> {
  const rawVersion = await commit(lake, rawInvoices, raw, {
    producer: { kind: "sync", id: "erp" },
  })

  const from = (column: string) => [{ datasetId: rawInvoices.id, column }]
  return commit(lake, invoices, output, {
    producer: { kind: "pipeline", id: "finance", stepId: "normalize-invoices" },
    inputs: [{ datasetId: rawVersion.datasetId, versionId: rawVersion.versionId }],
    lineage: {
      rows: [],
      columns: { id: from("id"), title: from(titleFrom), amount: from("amount") },
    },
  })
}

async function commit(
  lake: InMemoryLakeStorage,
  dataset: DatasetDefinition,
  rows: readonly DatasetRow[],
  write: {
    readonly producer:
      | { readonly kind: "sync"; readonly id: string }
      | { readonly kind: "pipeline"; readonly id: string; readonly stepId: string }
    readonly inputs?: { readonly datasetId: string; readonly versionId: string }[]
    readonly lineage?: DatasetColumnLineage
  }
): Promise<DatasetVersion> {
  await lake.createDataset(dataset)
  const writer = await lake.beginWrite({ dataset, mode: "snapshot", ...write })
  await writer.writeRows(rows)
  const { outcome: _outcome, ...version } = await writer.commit({ commitMessage: dataset.id })
  return version
}

async function project(app: Deployment, version: DatasetVersion): Promise<ProjectionRunRecord> {
  const { runId } = await new ProjectionRunDispatcher(app.host).dispatch({
    projectionId: "invoices",
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })

  const worker = new ProjectionWorker(app.host)
  await worker.start()
  try {
    const startedAt = Date.now()
    while (Date.now() - startedAt < 5_000) {
      const run = await app.host.storage.projectionRuns?.getById({ projectId, id: runId })
      if (run?.status === "succeeded" || run?.status === "failed") return run
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error(`[Test] Projection run '${runId}' did not settle.`)
  } finally {
    await worker.stop()
  }
}

/** Each place an amount appears in the payload of an object event, by path. */
function amountsIn(events: readonly StoredDomainEvent[]): string[] {
  const found: string[] = []
  const visit = (value: unknown, path: string) => {
    if (typeof value === "string" && AMOUNTS.has(value)) found.push(path)
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
    }
  }

  for (const event of events) {
    if (event.topic === "objects") visit(event.payload, `${event.type}:${event.payload.primaryId}`)
  }
  return found
}

describe("events hold no values a marking covered", () => {
  let app: Deployment
  let stored: readonly StoredDomainEvent[]

  beforeAll(async () => {
    const shared = {
      storage: new InMemoryStorage(),
      lake: new InMemoryLakeStorage(),
      broker: new InMemoryBroker(),
    }

    // Day 1: titles are computed from amounts and the code marks them. A user edits a note.
    const dayOne = deploy(shared, true)
    const leaking = await runPipeline(
      shared.lake,
      RAW,
      RAW.map((row) => ({ ...row, title: row.amount })),
      "amount"
    )
    expect((await project(dayOne, leaking)).status).toBe("succeeded")

    await shared.storage.auth?.users.create({ projectId, id: "user-finance", email: "f@x.test" })
    await dayOne.finance.objects.upsert(dayOne.Invoice.id, { id: "inv-1", notes: "Checked" })

    // Day 2: the step is fixed and the marking removed. Day 3: the pipeline reruns without inv-2
    // and with a new inv-3, and the projection applies the fixed version.
    app = deploy(shared, false)
    const dayThree = [RAW[0]!, { id: "inv-3", title: "Pump service", amount: "75" }]
    const fixed = await runPipeline(shared.lake, dayThree, dayThree, "title")
    expect((await project(app, fixed)).status).toBe("succeeded")

    stored = await app.host.events.read()
  })

  const last = (type: StoredDomainEvent["type"], primaryId: string) => {
    const event = [...stored]
      .reverse()
      .find(
        (candidate) =>
          candidate.type === type &&
          candidate.topic === "objects" &&
          candidate.payload.primaryId === primaryId
      )
    if (!event) throw new Error(`[Test] No ${type} event for '${primaryId}'.`)
    return event
  }

  test("objects hold the real titles", async () => {
    const invoice = await app.sales.objects.get(app.Invoice.id, "inv-1")
    expect(invoice?.properties.title).toBe("July maintenance")
  })

  // Reproduce: store each event's properties in its draft, in buildObjectEventDraft of
  // materializer/effective/build-events.ts; the day-1 titles and the replaced values are amounts.
  test("no event holds an amount, as stored or as delivered", async () => {
    expect(amountsIn(stored)).toEqual([])
    expect(amountsIn(await app.sales.events.read())).toEqual([])
    expect(amountsIn(await app.finance.events.read())).toEqual([])
  })

  test("events name what the fixed version changed, to readers with and without the marking", async () => {
    const changes = async (reader: Deployment["sales"], event: StoredDomainEvent) => {
      const [delivered] = await reader.events.visible([event])
      return delivered?.topic === "objects" ? delivered.payload.changes : undefined
    }

    for (const reader of [app.sales, app.finance]) {
      expect(await changes(reader, last("object.updated", "inv-1"))).toEqual({ title: "updated" })
      expect(await changes(reader, last("object.created", "inv-3"))).toMatchObject({
        title: "created",
      })
      expect(await changes(reader, last("object.deleted", "inv-2"))).toMatchObject({
        title: "cleared",
      })
    }
  })
})
