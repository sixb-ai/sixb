import { describe, expect, test } from "bun:test"
import {
  defineObjectType,
  defineSchedule,
  events,
  InMemoryBroker,
  link,
  OntologyRegistry,
  prop,
  ScheduleValidationError,
} from "../src"
import { DomainEventService } from "../src/events"
import type { OntologyMaterializationEvent } from "../src/materialization/events"
import { evaluateEventSchedule, validateSchedulesAtStartup } from "../src/schedules"

const Outlook = { kind: "connector", id: "outlook" } as const

const Payment = defineObjectType({
  id: "Payment",
  name: "Payment",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true }), prop("amount", "double")],
  links: [
    link("payments", Payment, {
      cardinality: "many",
      properties: [prop("amount", "double"), prop("currency", "string")],
    }),
  ],
})

describe("evaluateEventSchedule", () => {
  // Removal proof: evaluate the condition on the event's `changes` instead of its stored values;
  // no case fires.
  test("fires on a false-to-true edge of the values the event stores, with ids", async () => {
    const schedule = defineSchedule("invoice.high-value")
      .on(events.object(Invoice).updated())
      .where((event) => event.object.p.amount.gt(500))
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const [crossed, remainedTrue, unchanged, beforeTheRule] = await runtime.publishEnvelopes([
      objectUpdatedFact("event-crossed", {
        objectTypeId: Invoice.id,
        primaryId: "inv-1",
        changes: { amount: "updated" },
        values: { amount: 700 },
        previous: { amount: 400 },
      }),
      objectUpdatedFact("event-remained", {
        objectTypeId: Invoice.id,
        primaryId: "inv-1",
        changes: { amount: "updated" },
        values: { amount: 800 },
        previous: { amount: 700 },
      }),
      // Another property changed: the amount was already above 500.
      objectUpdatedFact("event-unchanged", {
        objectTypeId: Invoice.id,
        primaryId: "inv-1",
        changes: { id: "updated" },
        values: { amount: 800 },
      }),
      // Stored before the rule read the amount.
      objectUpdatedFact("event-before-rule", {
        objectTypeId: Invoice.id,
        primaryId: "inv-1",
        changes: { amount: "updated" },
      }),
    ])

    expect(evaluateEventSchedule(schedule, crossed!)).toMatchObject({
      event: { object: { objectTypeId: Invoice.id, primaryId: "inv-1" } },
    })
    expect(evaluateEventSchedule(schedule, crossed!)?.event).toEqual({
      object: { objectTypeId: Invoice.id, primaryId: "inv-1" },
    })
    expect(evaluateEventSchedule(schedule, remainedTrue!)).toBeNull()
    expect(evaluateEventSchedule(schedule, unchanged!)).toBeNull()
    expect(evaluateEventSchedule(schedule, beforeTheRule!)).toBeNull()
  })

  // Removal proof: drop the `holdsEvery` check from evaluateEventSchedule; the old creation fires.
  test("an event stored before its rule read a property fires nothing", async () => {
    const schedule = defineSchedule("invoice.unpriced")
      .on(events.object(Invoice).created())
      .where((event) => event.object.p.amount.isMissing())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const [unpriced, beforeTheRule] = await runtime.publishEnvelopes([
      objectUpdatedFact(
        "event-unpriced",
        {
          objectTypeId: Invoice.id,
          primaryId: "inv-1",
          changes: { id: "created" },
          values: { amount: null },
        },
        "object.created"
      ),
      objectUpdatedFact(
        "event-old",
        { objectTypeId: Invoice.id, primaryId: "inv-2", changes: { id: "created" } },
        "object.created"
      ),
    ])

    expect(evaluateEventSchedule(schedule, unpriced!)).not.toBeNull()
    expect(evaluateEventSchedule(schedule, beforeTheRule!)).toBeNull()
  })

  // Removal proof: return the values as they are from ruleValues in events/legacy.ts; the old
  // creation, whose whole object has no amount, holds no amount and fires nothing.
  test("an event retained from before events named their changes is decided on its object", async () => {
    const schedule = defineSchedule("invoice.unpriced")
      .on(events.object(Invoice).created())
      .where((event) => event.object.p.amount.isMissing())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const wholeObject = (primaryId: string, properties: Record<string, unknown>) =>
      objectUpdatedFact(
        `event-${primaryId}`,
        { objectTypeId: Invoice.id, primaryId, properties } as never,
        "object.created"
      )
    await runtime.publishEnvelopes([
      wholeObject("inv-1", { id: "inv-1" }),
      wholeObject("inv-2", { id: "inv-2", amount: 120 }),
    ])
    const [unpriced, priced] = await runtime.read()

    expect(evaluateEventSchedule(schedule, unpriced!)).not.toBeNull()
    expect(evaluateEventSchedule(schedule, priced!)).toBeNull()
  })

  test("a property an update sets was unset before it", async () => {
    const schedule = defineSchedule("invoice.priced")
      .on(events.object(Invoice).updated())
      .where((event) => event.object.p.amount.isPresent())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const [priced] = await runtime.publishEnvelopes([
      objectUpdatedFact("event-priced", {
        objectTypeId: Invoice.id,
        primaryId: "inv-1",
        changes: { amount: "created" },
        values: { amount: 120 },
      }),
    ])

    expect(evaluateEventSchedule(schedule, priced!)).not.toBeNull()
  })

  test("builds dataset occurrence context from the selected event", async () => {
    const invoices = { kind: "dataset", id: "raw.invoices" } as const
    const schedule = defineSchedule("invoices-updated").on(events.dataset(invoices).updated())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const [event] = await runtime.append({
      events: [
        {
          type: "dataset.version.committed",
          payload: {
            datasetId: invoices.id,
            versionId: "version-1",
            createdAt: "2026-01-01T00:00:00.000Z",
            producer: { kind: "sync", id: "sync-invoices", runId: "run-1" },
            rowsChanged: true,
            lineageChanged: true,
          },
        },
      ],
    })

    expect(evaluateEventSchedule(schedule, event!)?.event).toEqual({
      datasetId: invoices.id,
      versionId: "version-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      producer: { kind: "sync", id: "sync-invoices", runId: "run-1" },
      rowsChanged: true,
      lineageChanged: true,
    })
  })

  test("builds a member's occurrence context from the selected event", async () => {
    const schedule = defineSchedule("member-joined").on(events.users().joined())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const user = { id: "usr_ava", email: "ava@acme.com", status: "active" } as const
    const [joined, suspended] = await runtime.append({
      events: [
        { type: "user.joined", payload: { user, invitationId: "inv_ava" } },
        {
          type: "user.suspended",
          payload: { user, requestedBy: { type: "user", id: "usr_admin" } },
        },
      ],
    })

    expect(evaluateEventSchedule(schedule, joined!)?.event).toEqual({
      user,
      invitationId: "inv_ava",
    })
    expect(evaluateEventSchedule(schedule, suspended!)).toBeNull()
  })

  test("builds a connection's occurrence context, for its own connector only", async () => {
    const schedule = defineSchedule("outlook-connected").on(events.connector(Outlook).connected())
    const runtime = new DomainEventService({ projectId: "test", broker: new InMemoryBroker() })
    const connection = (connectorId: string) => ({
      id: `ccn_${connectorId}`,
      connectorId,
      owner: { type: "user", id: "usr_ada" } as const,
      slot: "default",
      account: { id: "account-a", label: "ada@example.com" },
    })
    const [connected, otherConnector, disconnected] = await runtime.append({
      events: [
        {
          type: "connector.connection.connected",
          payload: {
            connectorId: "outlook",
            connection: connection("outlook"),
            reason: "connected",
          },
        },
        {
          type: "connector.connection.connected",
          payload: { connectorId: "gmail", connection: connection("gmail"), reason: "connected" },
        },
        {
          type: "connector.connection.disconnected",
          payload: {
            connectorId: "outlook",
            connection: connection("outlook"),
            reason: "disconnected",
          },
        },
      ],
    })

    expect(evaluateEventSchedule(schedule, connected!)?.event).toEqual({
      connectorId: "outlook",
      connection: connection("outlook"),
      reason: "connected",
    })
    expect(evaluateEventSchedule(schedule, otherConnector!)).toBeNull()
    expect(evaluateEventSchedule(schedule, disconnected!)).toBeNull()
  })
})

function objectUpdatedFact(
  id: string,
  payload: (OntologyMaterializationEvent & { readonly type: "object.updated" })["payload"],
  type: "object.created" | "object.updated" = "object.updated"
): OntologyMaterializationEvent {
  return {
    id,
    schemaVersion: 1,
    projectId: "test",
    occurredAt: "2026-01-01T00:00:00.000Z",
    correlationId: `correlation-${id}`,
    commitId: `commit-${id}`,
    type,
    topic: "objects",
    partitionKey: `${payload.objectTypeId}:${payload.primaryId}`,
    payload,
  }
}

describe("event schedules", () => {
  test("builds an inert link event schedule with an edge condition", () => {
    const schedule = defineSchedule("invoice.high-value-payment")
      .on(events.object(Invoice).link(Invoice.l.payments).created())
      .where((event) => event.link.p.amount.gt(500))

    expect(schedule).toEqual({
      kind: "schedule",
      id: "invoice.high-value-payment",
      trigger: {
        type: "event",
        source: {
          objectTypeId: "Invoice",
          topic: "links",
          types: ["link.created"],
          linkId: "payments",
        },
        condition: {
          kind: "becomesTrue",
          scope: "event.link",
          predicate: {
            kind: "property",
            propertyId: "amount",
            op: "gt",
            value: 500,
          },
        },
      },
    })
  })

  test("supports basic source-only schedules", () => {
    const schedule = defineSchedule("invoice.created").on(events.object(Invoice).created())

    expect(schedule).toMatchObject({
      kind: "schedule",
      id: "invoice.created",
      trigger: {
        type: "event",
        source: {
          objectTypeId: "Invoice",
          topic: "objects",
          types: ["object.created"],
        },
      },
    })
    expect(typeof schedule.where).toBe("function")
  })

  test("supports grouped object predicates", () => {
    const schedule = defineSchedule("invoice.high-value-usd")
      .on(events.object(Invoice).link(Invoice.l.payments).updated())
      .where((event) =>
        event.link.all(event.link.p.amount.gt(500), event.link.p.currency.eq("USD"))
      )

    expect(schedule.trigger.condition).toEqual({
      kind: "becomesTrue",
      scope: "event.link",
      predicate: {
        kind: "all",
        predicates: [
          { kind: "property", propertyId: "amount", op: "gt", value: 500 },
          { kind: "property", propertyId: "currency", op: "eq", value: "USD" },
        ],
      },
    })
  })

  test("supports typed target identity predicates on links", () => {
    const schedule = defineSchedule("invoice.payment-target")
      .on(events.object(Invoice).link(Invoice.l.payments).created())
      .where((event) => event.link.all(event.target.is(Payment), event.target.id.eq("payment-1")))

    expect(schedule.trigger.condition).toEqual({
      kind: "becomesTrue",
      scope: "event.link",
      predicate: {
        kind: "all",
        predicates: [
          {
            kind: "field",
            field: "target.objectTypeId",
            op: "eq",
            value: "Payment",
          },
          {
            kind: "field",
            field: "target.primaryId",
            op: "eq",
            value: "payment-1",
          },
        ],
      },
    })
  })

  test("rejects non-terminal event selectors", () => {
    expect(() => defineSchedule("bad-source").on(events.object(Invoice))).toThrow(
      "Schedule event source must select an event operation"
    )
  })
})

describe("validateSchedulesAtStartup", () => {
  test("accepts link property and target identity predicates the ontology declares", () => {
    const schedules = [
      defineSchedule("invoice.high-value-payment")
        .on(events.object(Invoice).link(Invoice.l.payments).created())
        .where((event) => event.link.p.amount.gt(500)),
      defineSchedule("invoice.payment-target")
        .on(events.object(Invoice).link(Invoice.l.payments).created())
        .where((event) => event.target.is(Payment)),
    ]

    expect(() =>
      validateSchedulesAtStartup(schedules, new OntologyRegistry({ sources: [Invoice, Payment] }))
    ).not.toThrow()
  })

  test("rejects link target types outside the selected link", () => {
    const schedule = {
      kind: "schedule",
      id: "invoice.invalid-payment-target",
      trigger: {
        type: "event",
        source: events.object(Invoice).link(Invoice.l.payments).created(),
        condition: {
          kind: "becomesTrue",
          scope: "event.link",
          predicate: {
            kind: "field",
            field: "target.objectTypeId",
            op: "eq",
            value: "Invoice",
          },
        },
      },
    } as const

    expect(() =>
      validateSchedulesAtStartup([schedule], new OntologyRegistry({ sources: [Invoice, Payment] }))
    ).toThrow('object type "Invoice" is not a target of link "payments"')
  })

  test("rejects duplicate schedule ids", () => {
    const first = defineSchedule("duplicate").on(events.object(Invoice).created())
    const second = defineSchedule("duplicate").on(events.object(Invoice).updated())

    expect(() =>
      validateSchedulesAtStartup(
        [first, second],
        new OntologyRegistry({ sources: [Invoice, Payment] })
      )
    ).toThrow("Duplicate schedule id: duplicate")
  })

  test("rejects condition properties unknown to the selected link", () => {
    const schedule = {
      kind: "schedule",
      id: "bad-link-property",
      trigger: {
        type: "event",
        source: {
          objectTypeId: "Invoice",
          topic: "links",
          types: ["link.created"],
          linkId: "payments",
        },
        condition: {
          kind: "becomesTrue",
          scope: "event.link",
          predicate: {
            kind: "property",
            propertyId: "missing",
            op: "eq",
            value: "x",
          },
        },
      },
    } as const

    expect(() =>
      validateSchedulesAtStartup([schedule], new OntologyRegistry({ sources: [Invoice, Payment] }))
    ).toThrow('Schedule "bad-link-property": unknown property "missing" on link "payments"')
  })

  test("rejects unknown dataset sources", () => {
    const ontology = new OntologyRegistry({ sources: [Invoice, Payment] })
    const dataset = { kind: "dataset", id: "raw.invoices" } as const

    expect(() =>
      validateSchedulesAtStartup(
        [defineSchedule("invoices-updated").on(events.dataset(dataset).updated())],
        ontology
      )
    ).toThrow('unknown dataset "raw.invoices"')
  })

  test("accepts registered dataset, sync, and pipeline event sources", () => {
    const dataset = { kind: "dataset", id: "raw.invoices" } as const
    const sync = { kind: "sync", id: "import-invoices" } as const
    const pipeline = { kind: "pipeline", id: "normalize-invoices" } as const
    const schedules = [
      defineSchedule("invoices-updated").on(events.dataset(dataset).updated()),
      defineSchedule("import-succeeded").on(events.sync(sync).succeeded()),
      defineSchedule("normalization-failed").on(events.pipeline(pipeline).failed()),
    ]

    expect(() =>
      validateSchedulesAtStartup(schedules, new OntologyRegistry({ sources: [Invoice, Payment] }), {
        registeredDatasetIds: new Set([dataset.id]),
        registeredSyncIds: new Set([sync.id]),
        registeredPipelineIds: new Set([pipeline.id]),
      })
    ).not.toThrow()
  })

  test("validates member event sources", () => {
    const ontology = new OntologyRegistry({ sources: [Invoice, Payment] })

    expect(() =>
      validateSchedulesAtStartup(
        [defineSchedule("member-joined").on(events.users().joined())],
        ontology
      )
    ).not.toThrow()
    expect(() => defineSchedule("any-member-event").on(events.users())).toThrow(
      ScheduleValidationError
    )
    expect(() =>
      validateSchedulesAtStartup(
        [
          {
            kind: "schedule",
            id: "member-objects",
            trigger: { type: "event", source: { topic: "users", types: ["object.created"] } },
          },
        ],
        ontology
      )
    ).toThrow('unsupported member event type "object.created"')
  })

  // A static connector has no connections, so nothing would ever start such a schedule.
  test("validates connection event sources against the project's OAuth connectors", () => {
    const ontology = new OntologyRegistry({ sources: [Invoice, Payment] })
    const validate = (connectorId: string) =>
      validateSchedulesAtStartup(
        [
          defineSchedule("connected").on(
            events.connector({ kind: "connector", id: connectorId }).connected()
          ),
        ],
        ontology,
        { registeredOAuthConnectorIds: new Set(["outlook"]) }
      )

    expect(() => validate("outlook")).not.toThrow()
    expect(() => validate("erp")).toThrow('unknown OAuth connector "erp"')
    expect(() => defineSchedule("any-connection-event").on(events.connector(Outlook))).toThrow(
      ScheduleValidationError
    )
  })
})
