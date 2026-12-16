import { describe, expect, test } from "bun:test"
import { EventSchema } from "../src/schemas/events"

const storedEventBase = {
  id: "event-1",
  cursor: "cursor-1",
  schemaVersion: 1,
  projectId: "project-1",
  occurredAt: "2026-07-26T10:00:00.000Z",
  partitionKey: "device:device-1",
} as const

const materializedObject = {
  ...storedEventBase,
  type: "object.updated",
  topic: "objects",
  correlationId: "correlation-1",
  commitId: "commit-1",
  payload: { objectTypeId: "device", primaryId: "device-1", changes: { name: "cleared" } },
} as const

const { commitId: _commitId, ...withoutCommit } = materializedObject

describe("EventSchema", () => {
  test.each([
    ["accepts an exact materialized ontology event", materializedObject, true],
    ["requires commit identity for ontology events", withoutCommit, false],
    [
      "names each change by its operation",
      {
        ...materializedObject,
        payload: { ...materializedObject.payload, changes: { name: "renamed" } },
      },
      false,
    ],
    [
      "keeps authorable events outside the materialization contract",
      {
        ...storedEventBase,
        type: "sync.run.finished",
        topic: "syncs",
        payload: { syncId: "import-devices", runId: "run-1", status: "succeeded" },
      },
      true,
    ],
  ] as const)("%s", (_case, event, success) => {
    expect(EventSchema.safeParse(event).success).toBe(success)
  })
})
