import { describe, expect, spyOn, test } from "bun:test"
import { InMemoryStorage } from "../src"
import { startTestWebhookRun } from "../src/testing/webhook-execution"
import { LOST_WEBHOOK_RUN_AFTER_MS } from "../src/webhooks/lost-runs"
import { admitWebhookRun } from "../src/webhooks/run-admission"
import { endLostRuns } from "../src/workers/lost-runs"

const projectId = "lost-webhook-runs"
const startedAt = new Date("2026-11-01T00:00:00.000Z")
const leaseEnd = new Date("2026-11-01T00:01:00.000Z")
const now = new Date(leaseEnd.getTime() + LOST_WEBHOOK_RUN_AFTER_MS)

const delivery = {
  projectId,
  connectorId: "github",
  webhookId: "events",
  method: "POST",
  route: "/api/webhooks/github/events",
  requestBodyBytes: 12,
  requestBodySha256: "0".repeat(64),
}

function createFixture() {
  const storage = new InMemoryStorage()

  return {
    storage,
    start: (id: string, leaseExpiresAt = leaseEnd) =>
      startTestWebhookRun(storage, {
        ...delivery,
        id,
        idempotencyKey: `key-of-${id}`,
        startedAt,
        execution: { token: "first", leaseExpiresAt },
      }),
    pass: (at = now) => endLostRuns({ projectId, storage, now: at }),
    read: (id: string) => storage.webhookRuns.getById({ projectId, id }),
  }
}

describe("endLostRuns, webhook deliveries", () => {
  // Reproduce: take `endWebhookRuns` out of `endLostRuns`; the delivery stays `running`.
  test("fails a delivery whose server stopped, as of when it was last heard from", async () => {
    const fixture = createFixture()
    await fixture.start("dead")

    await expect(fixture.pass()).resolves.toEqual({ ended: 1 })
    await expect(fixture.read("dead")).resolves.toMatchObject({
      status: "failed",
      finishedAt: leaseEnd,
      error: {
        code: "webhook.delivery_failed",
        message:
          "Webhook delivery failed. The server stopped before it finished handling this delivery.",
        retryable: true,
        at: leaseEnd.toISOString(),
        details: {
          connectorId: "github",
          webhookId: "events",
          runId: "dead",
          idempotencyKey: "key-of-dead",
        },
      },
    })

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })
  })

  // Reproduce: pass `now` as `lapsedBy`; the delivery that may still be renewed fails.
  test("leaves a live delivery, and one whose lease only just ended", async () => {
    const fixture = createFixture()
    await fixture.start("live", new Date(now.getTime() + 60_000))
    await fixture.start("just-lapsed", new Date(leaseEnd.getTime() + 1))

    await expect(fixture.pass()).resolves.toEqual({ ended: 0 })
    await expect(fixture.read("live")).resolves.toMatchObject({ status: "running" })
    await expect(fixture.read("just-lapsed")).resolves.toMatchObject({ status: "running" })
  })

  test("runs the handler again when the provider sends the delivery later", async () => {
    const fixture = createFixture()
    await fixture.start("dead")
    await fixture.pass()

    await expect(
      admitWebhookRun({
        ...delivery,
        storage: fixture.storage,
        runId: "retry",
        idempotencyKey: "key-of-dead",
      })
    ).resolves.toMatchObject({ status: "admitted", retried: true, run: { id: "dead" } })
  })

  test("ends the others when one cannot be ended, and reports it", async () => {
    const fixture = createFixture()
    await fixture.start("broken")
    await fixture.start("dead")

    const failLost = fixture.storage.webhookRuns.failLost.bind(fixture.storage.webhookRuns)
    spyOn(fixture.storage.webhookRuns, "failLost").mockImplementation(async (input) => {
      if (input.id === "broken") throw new Error("storage is down")
      return failLost(input)
    })

    await expect(fixture.pass()).rejects.toThrow("Could not end every lost Webhook run")
    await expect(fixture.read("dead")).resolves.toMatchObject({ status: "failed" })
  })
})
