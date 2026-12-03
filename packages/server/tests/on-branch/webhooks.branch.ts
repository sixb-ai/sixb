import { describe, expect, test } from "bun:test"
import {
  defineConnector,
  defineWebhook,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createSixbApi, SixbServer } from "../../src/server"
import { createTestBrowserPolicy, onBranch } from "../helpers"

describe("webhooks on a branch", () => {
  // Guard check: remove the `host.branch` check in `registerWebhookRoutes`
  // (`routes/webhooks.ts`): the branch admits the delivery and runs the handler.
  test("are refused before a run is admitted or the handler runs", async () => {
    const handled: string[] = []
    const connector = defineConnector("github", {
      type: "test",
      webhooks: [
        defineWebhook("events")
          .post()
          .json({ parse: (value: unknown) => value })
          .handle(async () => {
            handled.push("events")
            return { status: 200, body: { ok: true } }
          }),
      ],
      connect: () => ({}),
    })
    const storage = new InMemoryStorage()
    const host = new SixbHost(
      await onBranch({
        id: "test-project",
        ontology: [],
        broker: new InMemoryBroker(),
        storage,
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
        connectors: [connector],
      })
    )
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )

    const response = await app.fetch(
      new Request("http://localhost/api/webhooks/github/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "opened" }),
      })
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error:
        `[Sixb] Branch "feature/invoices": webhook 'github/events' is not received on a branch: ` +
        "providers call production. Test it in production, once merged.",
    })
    expect(handled).toEqual([])

    const runs = await storage.webhookRuns.list({
      projectId: "test-project",
      connectorId: "github",
      webhookId: "events",
    })
    expect(runs.total).toBe(0)
  })
})
