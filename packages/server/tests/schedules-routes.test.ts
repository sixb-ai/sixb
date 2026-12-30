import { describe, expect, setSystemTime, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineSchedule,
  defineSync,
  events,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { emptyGrantIndex, type GrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import { Elysia } from "elysia"
import { registerScheduleRoutes } from "../src/routes/schedules"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
const nightly = defineSchedule("nightly").cron("0 2 * * *")
const never = defineSchedule("never").cron("0 0 30 2 *", { timezone: "Europe/Paris" })
const invoicesUpdated = defineSchedule("invoices-updated").on(events.dataset(rawInvoices).updated())
const importInvoices = defineSync("import-invoices")
  .when(nightly)
  .from(erp)
  .read(() => [])
  .intoDataset(rawInvoices)

const afterUpdate = defineSync("after-update")
  .when(invoicesUpdated)
  .from(erp)
  .read(() => [])
  .intoDataset(defineDataset("raw.copies", { schema: [col("id", "string")] }))

async function createApp(input: { readonly afterUpdate?: boolean } = {}) {
  const options = {
    id: "test-project",
    ontology: [],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    connectors: [erp],
    datasets: [rawInvoices, ...(input.afterUpdate ? [afterUpdate.target.dataset] : [])],
    syncs: [importInvoices, ...(input.afterUpdate ? [afterUpdate] : [])],
    schedules: [nightly, never, invoicesUpdated],
    timeZone: "America/New_York",
  }
  const host = new SixbHost(options)
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  return { host, app }
}

function runSchedule(app: Awaited<ReturnType<typeof createApp>>["app"], scheduleId: string) {
  return app.fetch(
    new Request(`http://localhost/api/schedules/${scheduleId}/runs`, { method: "POST" })
  )
}

describe("schedule routes", () => {
  test("list each schedule with what sets it off, what it starts and when it next runs", async () => {
    setSystemTime(new Date("2026-03-02T12:00:00.000Z"))
    const { app } = await createApp()

    const response = await app.fetch(new Request("http://localhost/api/schedules"))
    setSystemTime()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([
      {
        id: "nightly",
        // The schedule names no time zone, so it follows the project's.
        trigger: { type: "cron", expression: "0 2 * * *", timeZone: "America/New_York" },
        starts: [{ kind: "sync", id: "import-invoices" }],
        nextAt: "2026-03-03T07:00:00.000Z",
        canRun: true,
      },
      {
        id: "never",
        // February 30 never comes.
        trigger: { type: "cron", expression: "0 0 30 2 *", timeZone: "Europe/Paris" },
        starts: [],
        canRun: false,
      },
      {
        id: "invoices-updated",
        trigger: {
          type: "event",
          topic: "datasets",
          eventTypes: ["dataset.version.committed"],
          datasetId: "raw.invoices",
          conditional: false,
        },
        starts: [],
        canRun: false,
      },
    ])
  })

  test("name what an event is about only to whoever may view it", async () => {
    const { host } = await createApp({ afterUpdate: true })
    const triggerFor = async (grants: Partial<GrantIndex>) => {
      const app = new Elysia()
      app.derive(({ request }) => ({
        sixb: bindRequestExecution(host, {
          request,
          authorization: {
            type: "principal",
            context: {
              principal: { type: "user", id: "ada" },
              groupIds: [],
              roleIds: [],
              grants: { ...emptyGrantIndex(), "run:sync": new Set(["after-update"]), ...grants },
            },
          },
        }),
      }))
      registerScheduleRoutes(app, host)
      const response = await app.handle(new Request("http://localhost/api/schedules"))
      const [schedule] = (await response.json()) as { trigger: object }[]
      return schedule?.trigger
    }
    const updated = {
      type: "event",
      topic: "datasets",
      eventTypes: ["dataset.version.committed"],
      conditional: false,
    }

    expect(await triggerFor({})).toEqual(updated)
    expect(await triggerFor({ "view:dataset": new Set([rawInvoices.id]) })).toEqual({
      ...updated,
      datasetId: rawInvoices.id,
    })
  })

  test("run a cron schedule now, as its next occurrence would", async () => {
    const { host, app } = await createApp()

    const response = await runSchedule(app, "nightly")

    expect(response.status).toBe(202)
    const run = (await response.json()) as { occurrenceKey: string; triggeredAt: string }
    expect(run).toMatchObject({ scheduleId: "nightly" })

    const triggered = (await host.events.read({ limit: 10 })).filter(
      (event) => event.type === "schedule.triggered"
    )
    expect(triggered.map((event) => event.payload)).toEqual([
      {
        scheduleId: "nightly",
        occurrenceAt: run.triggeredAt,
        triggeredAt: run.triggeredAt,
        occurrenceKey: run.occurrenceKey,
      },
    ])
  })

  test("answer 404 for a schedule that does not exist", async () => {
    const { app } = await createApp()

    expect((await runSchedule(app, "missing")).status).toBe(404)
  })
})
