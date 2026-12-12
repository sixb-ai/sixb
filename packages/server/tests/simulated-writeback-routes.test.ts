import { describe, expect, test } from "bun:test"
import {
  defineAction,
  defineObjectType,
  defineWorkflow,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// What the routes answer a request that decides a writeback, in production. A branch runs it:
// core's and the workflow worker's `on-branch/simulated-writebacks.branch.ts`, and core's
// `on-branch/real-writebacks.branch.ts` for a writeback run for real.

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { primary: true, required: true })],
})

const sendInvoice = defineAction("sendInvoice")
  .on(Invoice)
  .params({})
  .writeback(async () => ({ externalId: "qb_1" as string }))

const billInvoice = defineWorkflow("bill-invoice")
  .input({ invoice: ref(Invoice) })
  .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))

function createApp() {
  const host = new SixbHost({
    id: "billing",
    ontology: [Invoice],
    actions: [sendInvoice],
    workflows: [billInvoice],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
  })

  return createSixbApi(new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() }))
}

function post(app: ReturnType<typeof createApp>, path: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

const invoice = { objectTypeId: "Invoice", primaryId: "inv-1" }
const subject = { kind: "object", ...invoice }

describe("a request that decides a writeback", () => {
  // Guard check: drop the `action.simulated_in_production` status in `utils/http.ts`: the
  // refusal answers 500.
  test.each([
    ["/api/actions/sendInvoice", { subject, params: {}, simulate: { fail: "No" } }],
    [
      "/api/workflows/bill-invoice/runs",
      { input: { invoice }, simulate: { sendInvoice: { writeback: { externalId: "qb_9" } } } },
    ],
  ])("is refused in production by %s with 409", async (path, body) => {
    const response = await post(createApp(), path, body)

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "action.simulated_in_production" })
  })

  // Guard check: drop `z.literal(false)` from `ActionRunSimulationSchema` (`schemas/actions.ts`):
  // both answer 422.
  test.each([
    ["/api/actions/sendInvoice", { subject, params: {}, simulate: false }],
    ["/api/workflows/bill-invoice/runs", { input: { invoice }, simulate: { sendInvoice: false } }],
  ])("to run for real is what production does, so %s runs it", async (path, body) => {
    const response = await post(createApp(), path, body)

    expect(response.status).toBeLessThan(300)
    expect("simulate" in (await response.json())).toBe(false)
  })

  test.each([
    ["/api/actions/sendInvoice", { subject, params: {}, simulate: { reply: {} } }],
    ["/api/workflows/bill-invoice/runs", { input: { invoice }, simulate: { sendInvoice: "No" } }],
  ])("in a shape no decision has is refused by %s with 422", async (path, body) => {
    const response = await post(createApp(), path, body)

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ on: "body" })
  })
})
