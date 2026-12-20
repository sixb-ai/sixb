import { describe, expect, test } from "bun:test"
import { currentDraft } from "../src/events/legacy"
import { NO_RULE_PROPERTIES, type RuleProperties } from "../src/events/rule-properties"
import { eventAttribution, materializationEvent } from "../src/materialization/event-envelopes"
import type {
  OntologyMaterializationEventCommit,
  OntologyMaterializationEventDraft,
} from "../src/materialization/events"
import type { EffectiveLinkSnapshot, EffectiveObjectSnapshot } from "../src/materialization/model"
import {
  buildLinkMaterializationEventDraft,
  buildObjectMaterializationEventDraft,
  buildTelemetryMaterializationEventDraft,
} from "../src/materializer/effective/build-events"

const committedAt = "2026-01-02T03:04:05.000Z"
const commit: OntologyMaterializationEventCommit = {
  projectId: "project",
  id: "commit-1",
  committedAt,
}

/** Every event of `commit` carries this, whatever changed. */
const context = {
  id: "event-1",
  schemaVersion: 1,
  projectId: "project",
  occurredAt: committedAt,
  correlationId: "correlation-1",
  commitId: "commit-1",
} as const

const device = { objectTypeId: "Device", primaryId: "d-1" }
const owner = { objectTypeId: "User", primaryId: "u-1" }
const objectIdentity = { objectTypeId: "Device", primaryId: "d-1" } as const
const linkIdentity = {
  sourceTypeId: "Device",
  sourceId: "d-1",
  linkId: "owner",
  targetTypeId: "User",
  targetId: "u-1",
} as const

/** Rules read a Device's status and owner, and the role of its owner link. */
const rules: RuleProperties = {
  object: (objectTypeId) => (objectTypeId === "Device" ? ["owner", "status"] : undefined),
  link: (sourceTypeId, linkId) =>
    sourceTypeId === "Device" && linkId === "owner" ? ["role"] : undefined,
}

function object(properties: Record<string, unknown>): EffectiveObjectSnapshot {
  return {
    ref: device,
    properties: properties as EffectiveObjectSnapshot["properties"],
    version: 1,
    createdAt: committedAt,
    updatedAt: committedAt,
    lastCommitId: "commit-1",
  }
}

function link(properties?: Record<string, unknown>): EffectiveLinkSnapshot {
  return {
    ref: { source: device, linkId: "owner", target: owner },
    ...(properties === undefined
      ? {}
      : { properties: properties as NonNullable<EffectiveLinkSnapshot["properties"]> }),
    createdAt: committedAt,
    updatedAt: committedAt,
    lastCommitId: "commit-1",
  }
}

function event(draft: OntologyMaterializationEventDraft) {
  return materializationEvent(draft, "event-1", commit, "correlation-1")
}

const body = "x".repeat(50_000)

// Removal proof: write `change.after.properties` into the draft, or drop `ruleValues`; the
// matching case no longer equals its event.
describe("object and link events", () => {
  test("name what changed and store only the values rules read", () => {
    const cases = [
      {
        draft: buildObjectMaterializationEventDraft(
          {
            kind: "created",
            ref: device,
            before: null,
            after: object({ status: "on", body }),
            propertyChanges: {
              body: { operation: "created", after: body },
              status: { operation: "created", after: "on" },
            },
          },
          rules
        ),
        event: {
          type: "object.created",
          topic: "objects",
          partitionKey: "Device:d-1",
          payload: {
            ...objectIdentity,
            changes: { body: "created", status: "created" },
            // A rule property the object does not set is stored unset.
            values: { owner: null, status: "on" },
          },
        },
      },
      {
        // An update that changes no rule property still stores their values: a rule compares
        // them before and after.
        draft: buildObjectMaterializationEventDraft(
          {
            kind: "updated",
            ref: device,
            before: object({ status: "on", owner: "u-1", body: "old" }),
            after: object({ status: "on", owner: "u-1", body }),
            propertyChanges: { body: { operation: "updated", before: "old", after: body } },
          },
          rules
        ),
        event: {
          type: "object.updated",
          topic: "objects",
          partitionKey: "Device:d-1",
          payload: {
            ...objectIdentity,
            changes: { body: "updated" },
            values: { owner: "u-1", status: "on" },
          },
        },
      },
      {
        draft: buildObjectMaterializationEventDraft(
          {
            kind: "updated",
            ref: device,
            before: object({ status: "on", owner: "u-1" }),
            after: object({ status: "off" }),
            propertyChanges: {
              owner: { operation: "cleared", before: "u-1", after: null },
              status: { operation: "updated", before: "on", after: "off" },
            },
          },
          rules
        ),
        event: {
          type: "object.updated",
          topic: "objects",
          partitionKey: "Device:d-1",
          payload: {
            ...objectIdentity,
            changes: { owner: "cleared", status: "updated" },
            values: { owner: null, status: "off" },
            previous: { owner: "u-1", status: "on" },
          },
        },
      },
      {
        draft: buildObjectMaterializationEventDraft(
          {
            kind: "deleted",
            ref: device,
            before: object({ status: "off", body }),
            after: null,
            propertyChanges: {
              body: { operation: "cleared", before: body, after: null },
              status: { operation: "cleared", before: "off", after: null },
            },
          },
          rules
        ),
        event: {
          type: "object.deleted",
          topic: "objects",
          partitionKey: "Device:d-1",
          payload: {
            ...objectIdentity,
            changes: { body: "cleared", status: "cleared" },
            // What the object held, for a rule to decide its deletion on.
            values: { owner: null, status: "off" },
          },
        },
      },
      {
        draft: buildLinkMaterializationEventDraft(
          {
            kind: "updated",
            ref: link().ref,
            before: link({ role: "admin" }),
            after: link({ role: "viewer" }),
            propertyChanges: { role: { operation: "updated", before: "admin", after: "viewer" } },
          },
          rules
        ),
        event: {
          type: "link.updated",
          topic: "links",
          partitionKey: "Device:d-1:owner",
          payload: {
            ...linkIdentity,
            changes: { role: "updated" },
            values: { role: "viewer" },
            previous: { role: "admin" },
          },
        },
      },
      {
        draft: buildLinkMaterializationEventDraft(
          {
            kind: "created",
            ref: link().ref,
            before: null,
            after: link(),
            propertyChanges: {},
          },
          NO_RULE_PROPERTIES
        ),
        event: {
          type: "link.created",
          topic: "links",
          partitionKey: "Device:d-1:owner",
          payload: { ...linkIdentity, changes: {} },
        },
      },
      {
        draft: buildTelemetryMaterializationEventDraft({
          count: 3,
          from: "2026-10-01T07:00:00.000Z",
          latest: {
            series: { object: device, propertyId: "temperature" },
            value: 21.5,
            at: committedAt,
            unit: "celsius",
          },
        }),
        event: {
          type: "telemetry.appended",
          topic: "telemetry",
          partitionKey: "Device:d-1:temperature",
          payload: {
            objectTypeId: "Device",
            objectId: "d-1",
            propertyId: "temperature",
            count: 3,
            from: "2026-10-01T07:00:00.000Z",
            to: committedAt,
            latest: { value: 21.5, at: committedAt, unit: "celsius" },
          },
        },
      },
    ] as const

    for (const { draft, event: expected } of cases) {
      const built = event(draft.draft)
      expect(built).toStrictEqual({ ...context, ...expected })
      // However large a value, the event does not carry it.
      expect(JSON.stringify(built).length).toBeLessThan(1_000)
    }
  })

  test("a type no rule reads stores no values", () => {
    const { draft } = buildObjectMaterializationEventDraft(
      {
        kind: "updated",
        ref: device,
        before: object({ status: "on" }),
        after: object({ status: "off" }),
        propertyChanges: { status: { operation: "updated", before: "on", after: "off" } },
      },
      NO_RULE_PROPERTIES
    )

    expect(event(draft).payload).toStrictEqual({
      ...objectIdentity,
      changes: { status: "updated" },
    })
  })
})

// Removal proof: return the draft as stored from `currentDraft`; each old draft keeps its
// properties and no event names its changes, and a telemetry draft keeps its one point.
describe("drafts stored before events named their changes", () => {
  test("are read as events written now", () => {
    const legacy = (draft: unknown) =>
      event(currentDraft(draft as OntologyMaterializationEventDraft)).payload

    expect(
      legacy({
        type: "object.created",
        payload: { ...objectIdentity, properties: { status: "on", body } },
      })
    ).toStrictEqual({
      ...objectIdentity,
      changes: { body: "created", status: "created" },
      values: { status: "on", body },
    })
    expect(
      legacy({
        type: "object.updated",
        payload: {
          ...objectIdentity,
          properties: { status: "off", owner: "u-2" },
          propertyChanges: {
            owner: { operation: "created", after: "u-2" },
            status: { operation: "updated", before: "on", after: "off" },
          },
        },
      })
    ).toStrictEqual({
      ...objectIdentity,
      changes: { owner: "created", status: "updated" },
      values: { status: "off", owner: "u-2" },
      previous: { status: "on" },
    })
    expect(
      legacy({
        type: "object.deleted",
        payload: {
          ...objectIdentity,
          propertyChanges: { status: { operation: "cleared", before: "off", after: null } },
        },
      })
    ).toStrictEqual({
      ...objectIdentity,
      changes: { status: "cleared" },
      values: { status: "off" },
    })
    expect(
      legacy({ type: "link.created", payload: { ...linkIdentity, properties: { role: "admin" } } })
    ).toStrictEqual({ ...linkIdentity, changes: { role: "created" }, values: { role: "admin" } })

    const series = { objectTypeId: "Device", objectId: "d-1", propertyId: "temperature" }
    const at = "2026-10-01T07:59:00.000Z"
    expect(
      legacy({ type: "telemetry.appended", payload: { ...series, value: 21.5, at, unit: "C" } })
    ).toStrictEqual({
      ...series,
      count: 1,
      from: at,
      to: at,
      latest: { value: 21.5, at, unit: "C" },
    })
  })
})

describe("eventAttribution", () => {
  const execution = {
    id: "execution-1",
    correlationId: "correlation-1",
    requestedBy: { type: "user", id: "user-1" },
    executor: { type: "primitive", kind: "action", runId: "run-1" },
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "action", id: "approve", runId: "run-1" },
    },
    source: { type: "http", requestId: "request-1" },
  } as const

  test("names a script by its path, which only its source records", () => {
    expect(
      eventAttribution({
        id: "execution-2",
        correlationId: "correlation-2",
        executor: { type: "script", runId: "script-1" },
        source: { type: "script", path: "scripts/fix.ts" },
        authorizationRef: { type: "script", runId: "script-1" },
      })
    ).toEqual({
      correlationId: "correlation-2",
      executor: { type: "script", runId: "script-1", path: "scripts/fix.ts" },
    })
  })

  test("refuses a primitive execution without that primitive's authority", () => {
    expect(() =>
      eventAttribution({
        ...execution,
        authorizationRef: {
          type: "trustedPrimitive",
          primitive: { kind: "action", id: "approve", runId: "another-run" },
        },
      })
    ).toThrow("runs a primitive without that primitive's authority")
  })
})
