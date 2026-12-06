import { describe, expect, spyOn, test } from "bun:test"
import {
  change,
  col,
  defineDataset,
  defineMarking,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  type LakeStorageWithSql,
  prop,
  SixbHost,
} from "@sixb/core"
import { createTestingScope } from "../../core/src/execution/scopes"
import { SixbServer } from "../src/server"
import { createTestBrowserPolicy, getFreePort } from "./helpers"

describe("SixbServer start", () => {
  // Reproduce: return `this.port` from `getPort()` and log it; both report 0 and nothing answers.
  test("reports the port it bound when asked for port 0", async () => {
    const server = new SixbServer({
      host: new SixbHost({
        id: "test-project",
        ontology: [],
        broker: new InMemoryBroker(),
        storage: new InMemoryStorage(),
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
      }),
      hostname: "127.0.0.1",
      port: 0,
      browser: createTestBrowserPolicy(),
    })
    const log = spyOn(console, "log").mockImplementation(() => {})
    let logged: unknown[] = []
    try {
      await server.start()
      logged = log.mock.calls.map(([line]) => line)
    } finally {
      log.mockRestore()
    }

    try {
      const port = server.getPort()
      expect(port).toBeGreaterThan(0)
      expect(logged[0]).toBe(`Sixb server running at http://127.0.0.1:${port}`)
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
    } finally {
      await server.stop()
    }
  })

  // Reproduce: start `startOntologyMaintenance()` only when the option is true; the embedded server
  // recovers nothing. Then always start it; the second case fails.
  test.each([
    { name: "by default, for an embedded server", option: undefined, calls: 1 },
    { name: "not when an orchestrator owns it", option: false, calls: 0 },
  ])("hosts ontology maintenance $name", async ({ option, calls }) => {
    const host = new SixbHost({
      id: "test-project",
      ontology: [],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
    })
    const maintenance = spyOn(host, "startOntologyMaintenance")
    const server = new SixbServer({
      host,
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      browser: createTestBrowserPolicy(),
      ...(option === undefined ? {} : { ontologyMaintenance: option }),
    })

    await server.start()

    try {
      expect(maintenance).toHaveBeenCalledTimes(calls)
    } finally {
      await server.stop()
    }
  })

  // Reproduce: drop `setIngestFlush` from `SixbServer.start()`; an embedded server then asks for a
  // job no worker runs, and the dataset stops moving with no error.
  test.each([
    { name: "before it returns, in an embedded server", option: undefined, versions: 1, jobs: 0 },
    { name: "through a job, when a lake worker owns it", option: false, versions: 0, jobs: 1 },
  ])("writes ingested changes $name", async ({ option, versions, jobs }) => {
    const contacts = defineDataset("crm.contacts", {
      schema: [col("id", "string"), col("name", "string")],
      primaryKey: "id",
    })
    const lakeStorage = new InMemoryLakeStorage()
    const storage = new InMemoryStorage()
    const host = new SixbHost({
      id: "test-project",
      ontology: [],
      datasets: [contacts],
      broker: new InMemoryBroker(),
      storage,
      lakeStorage,
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
    })
    const server = new SixbServer({
      host,
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      browser: createTestBrowserPolicy(),
      ...(option === undefined ? {} : { ingestFlush: option }),
    })

    await server.start()

    try {
      const sixb = host.withScope(createTestingScope({ projectId: host.id }))
      await sixb.datasets.ingest(contacts, {
        changes: [change.upsert({ id: "c1", name: "Ada" })],
      })

      const written = await lakeStorage.listVersions(contacts.id)
      const asked = await storage.jobs.claimNext({
        projectId: host.id,
        kinds: ["dataset.ingest.flush"],
      })

      expect(written).toHaveLength(versions)
      expect(asked === null ? 0 : 1).toBe(jobs)
    } finally {
      await server.stop()
    }
  })

  // Reproduce: remove `checkPipelineMarkings` from `SixbServer.start()`; the server listens.
  test("refuses to start when a SQL step gives a projected column undeclared markings", async () => {
    const financial = defineMarking("financial")
    const rawInvoices = defineDataset("raw_invoices", {
      schema: [col("id", "string"), col("amount", "decimal", { markings: [financial] })],
    })
    const invoices = defineDataset("invoices", {
      schema: [col("id", "string"), col("title", "string")],
    })
    const Invoice = defineObjectType({
      id: "Invoice",
      name: "Invoice",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("title", "string"),
      ],
    })
    const normalize = definePipelineStep("normalize-invoices")
      .inputs({ invoices: rawInvoices })
      .output(invoices)
      .sql(({ invoices }) => `SELECT id, CAST(amount AS VARCHAR) AS title FROM ${invoices}`)

    // Analyzes every query as the one above: `title` holds `amount`.
    const lakeStorage: LakeStorageWithSql = Object.assign(new InMemoryLakeStorage(), {
      sql: {
        dialect: "duckdb" as const,
        capabilities: { preview: false, supportsAppend: true, supportsSnapshot: true },
        preview: () => {
          throw new Error("preview is not used")
        },
        execute: () => {
          throw new Error("execute is not used")
        },
        analyze: async () => ({
          supported: true as const,
          lineage: {
            rows: [],
            columns: {
              id: [{ source: "invoices", column: "id" }],
              title: [{ source: "invoices", column: "amount" }],
            },
          },
        }),
      },
    })

    const port = await getFreePort()
    const baseUrl = `http://127.0.0.1:${port}`
    const server = new SixbServer({
      host: new SixbHost({
        id: "test-project",
        ontology: [Invoice],
        markings: [financial],
        datasets: [rawInvoices, invoices],
        pipelines: [definePipeline("invoices").then(normalize)],
        projections: [
          defineProjection("invoices", Invoice)
            .fromDataset(invoices)
            .properties({ id: "id", title: "title" }),
        ],
        broker: new InMemoryBroker(),
        storage: new InMemoryStorage(),
        lakeStorage,
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
      }),
      hostname: "127.0.0.1",
      port,
      quiet: true,
      browser: createTestBrowserPolicy({ apiOrigin: baseUrl, appOrigin: baseUrl }),
    })

    await expect(server.start()).rejects.toThrow(
      "[Sixb] Projection 'invoices': property 'Invoice.title' is projected from column 'invoices.title', which carries [financial] from 'raw_invoices.amount' through step 'invoices/normalize-invoices'. Add markings: [financial] to the property."
    )
    await expect(fetch(`${baseUrl}/api/project`)).rejects.toThrow()
    await server.stop()
  })

  // Reproduce: drop `isStopping` from `registerStatusRoutes`; `/ready` keeps answering 200 while
  // the server drains.
  test("reports unready on /ready as soon as shutdown is marked", async () => {
    const server = new SixbServer({
      host: new SixbHost({
        id: "test-project",
        ontology: [],
        broker: new InMemoryBroker(),
        storage: new InMemoryStorage(),
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
      }),
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      browser: createTestBrowserPolicy(),
    })

    await server.start()
    try {
      const baseUrl = `http://127.0.0.1:${server.getPort()}`
      expect((await fetch(`${baseUrl}/ready`)).status).toBe(200)

      server.markStopping()
      const response = await fetch(`${baseUrl}/ready`)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({
        status: "unready",
        storage: { reachable: false, schemaValid: false },
        reason: "Server is shutting down.",
      })
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200)
    } finally {
      await server.stop()
    }
  })

  // Reproduce: revert `drainBunServer` in `SixbServer.stop()` to `bunServer.stop(true)`; the
  // in-flight `/api/project` request rejects instead of answering 200.
  test("drains an in-flight HTTP request and closes open WebSockets on stop", async () => {
    const storage = new InMemoryStorage()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const host = new SixbHost({
      id: "test-project",
      ontology: [],
      broker: new InMemoryBroker(),
      storage,
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
    })
    const originalStatus = host.getOntologyOperationalStatus.bind(host)
    spyOn(host, "getOntologyOperationalStatus").mockImplementation(async () => {
      started.resolve()
      await release.promise
      return originalStatus()
    })

    const server = new SixbServer({
      host,
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      browser: createTestBrowserPolicy(),
    })
    await server.start()

    const baseUrl = `http://127.0.0.1:${server.getPort()}`
    const ws = new WebSocket(`ws://127.0.0.1:${server.getPort()}/ws/events`)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true })
      ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true })
    })
    const wsClosed = new Promise<number>((resolve) => {
      ws.addEventListener("close", (event) => resolve(event.code), { once: true })
    })

    const inFlight = fetch(`${baseUrl}/api/status`)
    await started.promise

    const stopping = server.stop({ timeoutMs: 5_000 })
    expect(await wsClosed).toBe(1012)

    release.resolve()
    const response = await inFlight
    expect(response.status).toBe(200)
    await stopping
  })

  // Reproduce: make a second `stop()` start its own stop instead of joining `inProgressStop`; it
  // finds nothing left to close, and the first stop keeps waiting for the request until the
  // 60-second deadline, past this test's timeout.
  test("a stop with no timeout cuts short a drain already in progress", async () => {
    const started = Promise.withResolvers<void>()
    const host = new SixbHost({
      id: "test-project",
      ontology: [],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
    })
    spyOn(host, "getOntologyOperationalStatus").mockImplementation(async () => {
      started.resolve()
      return new Promise(() => {})
    })

    const server = new SixbServer({
      host,
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      browser: createTestBrowserPolicy(),
    })
    await server.start()

    const stuck = fetch(`http://127.0.0.1:${server.getPort()}/api/status`).catch((error) => error)
    await started.promise

    const draining = server.stop({ timeoutMs: 60_000 })
    const interrupting = server.stop({ timeoutMs: 0 })

    await Promise.all([draining, interrupting])
    expect(await stuck).toBeInstanceOf(Error)
  })
})
