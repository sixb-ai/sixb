import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWebhookRunStorageContractSuite, startTestWebhookRun } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { migrateSqliteStorage, sqliteStoragePath } from "../src/migrations"

runWebhookRunStorageContractSuite("SqliteStorage Webhook runs", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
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

// Reproduce: compare `execution_lease_expires_at` alone in `LOST_SQL`; the run is never listed.
test("a run an older API started, with no lease, is lost from 60 seconds after its start", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sixb-sqlite-webhook-runs-"))
  await migrateSqliteStorage(directory)
  const storage = new SqliteStorage({ path: directory })
  try {
    const run = await startTestWebhookRun(storage, leaselessRun)
    const db = new Database(sqliteStoragePath(directory))
    db.run("UPDATE webhook_runs SET execution_token = NULL, execution_lease_expires_at = NULL")
    db.close()

    const lost = async (lapsedBy: string) => {
      const input = { projectId: run.projectId, lapsedBy: new Date(lapsedBy) }
      return (await storage.webhookRuns.listLost({ ...input, limit: 10 })).map(({ id }) => id)
    }
    await expect(lost("2026-06-01T12:00:59.999Z")).resolves.toEqual([])
    await expect(lost("2026-06-01T12:01:00.000Z")).resolves.toEqual([run.id])
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
