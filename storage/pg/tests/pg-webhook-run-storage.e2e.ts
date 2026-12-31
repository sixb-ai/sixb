import { expect, test } from "bun:test"
import { runWebhookRunStorageContractSuite, startTestWebhookRun } from "@sixb/core/testing"
import { SQL } from "bun"
import { createTestStorage, disposeTestStorage } from "./helpers"

runWebhookRunStorageContractSuite("PostgresStorage Webhook runs", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})

const leaselessRun = {
  id: "delivery-leaseless",
  projectId: "webhook-leaseless",
  connectorId: "github",
  webhookId: "events",
  method: "POST",
  route: "/api/webhooks/github/events",
  requestBodyBytes: 12,
  requestBodySha256: "0".repeat(64),
  startedAt: new Date("2026-06-01T12:00:00.000Z"),
}

// Reproduce: compare `execution_lease_expires_at` alone in `listLost`; neither run is listed.
test("a run an older API started, with no lease, is lost from 60 seconds after its start", async () => {
  const { storage, connectionString, schemaName } = await createTestStorage()
  const sql = new SQL({ url: connectionString, max: 1 })
  try {
    const run = await startTestWebhookRun(storage, leaselessRun)
    await sql`
      UPDATE ${sql(schemaName)}.webhook_runs
      SET execution_token = NULL, execution_lease_expires_at = NULL
    `

    const lost = async (lapsedBy: string) => {
      const input = { projectId: run.projectId, lapsedBy: new Date(lapsedBy) }
      return (await storage.webhookRuns.listLost({ ...input, limit: 10 })).map(({ id }) => id)
    }
    await expect(lost("2026-06-01T12:00:59.999Z")).resolves.toEqual([])
    await expect(lost("2026-06-01T12:01:00.000Z")).resolves.toEqual([run.id])
  } finally {
    await sql.close()
    await disposeTestStorage(storage)
  }
})
