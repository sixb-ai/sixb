import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { StorageTransaction } from "@sixb/core"
import { StorageTransactionError } from "@sixb/core/storage"
import { recordTestActionRun, startTestSyncRun, startTestWebhookRun } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createTestStorage, disposeTestStorage } from "./helpers"

describe("PostgresStorage.transaction", () => {
  let storage: PostgresStorage

  beforeEach(async () => {
    ;({ storage } = await createTestStorage())
  })

  afterEach(async () => {
    await disposeTestStorage(storage)
  })

  test("commits writes atomically", async () => {
    await storage.transaction(async (tx) => {
      await recordTestActionRun(tx, actionRunInput("run_commit"))
    })

    expect(
      await storage.actionRuns.getById({ projectId: "my-app", id: "run_commit" })
    ).not.toBeNull()
  })

  test("rejects root storage calls inside a transaction callback", async () => {
    await expect(
      storage.transaction(async () => {
        await storage.objects.getByPrimaryId({
          projectId: "my-app",
          objectTypeId: "Room",
          primaryId: "room_1",
        })
      })
    ).rejects.toThrow("use the provided tx storage")
  })

  test("rolls back writes across every mutated table when the transaction fails", async () => {
    await expect(
      storage.transaction(async (tx) => {
        requireTransactionalRunStores(tx)
        await recordTestActionRun(tx, actionRunInput("run_rollback"))
        await startTestSyncRun(tx, syncRunInput("sync_rollback"))
        await startTestWebhookRun(tx, webhookRunInput("webhook_rollback"))

        throw new Error("boom")
      })
    ).rejects.toThrow("boom")

    expect(await storage.actionRuns.getById({ projectId: "my-app", id: "run_rollback" })).toBeNull()
    expect(await storage.syncRuns.getById({ projectId: "my-app", id: "sync_rollback" })).toBeNull()
    expect(
      await storage.webhookRuns.getById({ projectId: "my-app", id: "webhook_rollback" })
    ).toBeNull()
  })

  test("rejects nested transactions", async () => {
    await expect(storage.transaction((tx) => tx.transaction(() => undefined))).rejects.toThrow(
      StorageTransactionError
    )
  })

  test("rejects transaction storage usage after completion", async () => {
    let captured: StorageTransaction | undefined

    await storage.transaction((tx) => {
      captured = tx
    })

    const transactionStorage = captured
    if (!transactionStorage) {
      throw new Error("Expected transaction storage to be captured.")
    }

    expect(() => transactionStorage.objects.queryCapabilities()).toThrow(StorageTransactionError)
  })
})

function actionRunInput(id: string) {
  return {
    projectId: "my-app",
    id,
    actionId: "paint",
    subject: { kind: "none" as const },
    params: {},
    idempotencyKey: `action:my-app:${id}`,
  }
}

function requireTransactionalRunStores(tx: StorageTransaction): void {
  if (!tx.actionRuns || !tx.syncRuns || !tx.webhookRuns) {
    throw new Error("[test] expected transaction storage to expose all run stores")
  }
}

function syncRunInput(id: string) {
  return {
    id,
    projectId: "my-app",
    syncId: `sync_${id}`,
    datasetId: "orders",
    mode: "append" as const,
    startedAt: new Date("2026-06-17T10:00:00.000Z"),
  }
}

function webhookRunInput(id: string) {
  return {
    id,
    projectId: "my-app",
    connectorId: "stripe",
    webhookId: "payments",
    method: "POST",
    route: "/webhooks/stripe/payments",
    requestBodyBytes: 2,
    requestBodySha256: "0".repeat(64),
    startedAt: new Date("2026-06-17T10:00:00.000Z"),
  }
}
