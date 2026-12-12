import { describe, expect, test } from "bun:test"
import type { ActionRunRecord } from "@sixb/core/storage"
import { serializeActionRunDetail } from "../src/actions/serialize"

const AT = new Date("2026-12-12T10:00:00.000Z")

/** A run as a branch records it: its writeback simulated, its effects skipped. */
const BRANCH_RUN: ActionRunRecord = {
  id: "act_1",
  projectId: "project",
  executionId: "exec_1",
  actionId: "sendInvoice",
  subject: { kind: "object", objectTypeId: "Invoice", primaryId: "inv-1" },
  params: {},
  status: "succeeded",
  phase: "commit",
  startedAt: AT,
  finishedAt: AT,
  idempotencyKey: "action:project:act_1",
  writeback: {
    status: "simulated",
    source: "declared",
    completedAt: AT,
    result: { externalId: "sim_inv_0123456789ab" },
  },
  effects: { status: "skipped", completedAt: AT },
}

describe("an action run's detail", () => {
  // Guard check: serialize every effects status other than `succeeded` as `failed`
  // (`serializeActionRunDetail`): the schema rejects a failure without an error, and this throws.
  test("keeps a branch run's simulated writeback and skipped effects", () => {
    expect(serializeActionRunDetail(BRANCH_RUN)).toMatchObject({
      writeback: {
        status: "simulated",
        source: "declared",
        completedAt: "2026-12-12T10:00:00.000Z",
        result: { externalId: "sim_inv_0123456789ab" },
      },
      effects: { status: "skipped", completedAt: "2026-12-12T10:00:00.000Z" },
    })
  })
})
