import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  AuthorizationError,
  can,
  computed,
  defineGroup,
  defineMarking,
  defineObjectType,
  defineRole,
  link,
  type ObjectQuery,
  prop,
  resolveAuthorizationContext,
  SixbHost,
} from "../src"
import { createAuthorizedObjectReader } from "../src/execution/authorized-object-reader"
import { createDelegatedRequestScope, createTestingScope } from "../src/execution/scopes"
import { redactDomainEvent } from "../src/objects/clearance-redaction"
import { resolvePropertyClearance } from "../src/objects/property-clearance"
import { OntologyRegistry } from "../src/ontology"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const projectId = "markings"

const financial = defineMarking("financial", { label: "Financial" })
const pii = defineMarking("pii")

const Customer = defineObjectType({
  id: "customer",
  name: "Customer",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string"),
    prop("taxId", "string", { markings: [pii] }),
  ],
})

const Invoice = defineObjectType({
  id: "invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("title", "string", { query: { searchable: true, text: true } }),
    prop("labels", { type: "array", items: "string" }),
    prop("notes", "string", { query: { searchable: true, text: true }, markings: [financial] }),
    prop("amount", "double", {
      required: true,
      query: { searchable: true, filterable: true, sortable: true, facet: true },
      markings: [financial],
    }),
  ],
  links: [link("customer", Customer, { cardinality: "one" })],
  search: { title: "title", defaultText: ["title", "notes"] },
})

const DisputedInvoice = defineObjectType({
  id: "disputed-invoice",
  name: "Disputed Invoice",
  extends: Invoice,
  properties: [prop("reason", "string")],
})

const sales = defineGroup("sales")
const finance = defineGroup("finance")

const invoiceReader = defineRole("invoice-reader", {
  grantedTo: [sales, finance],
  grants: [can.view([Invoice, Customer]), can.edit(Invoice)],
})

// A role may carry only clearances: reading still needs a view grant from another role.
const financeClearance = defineRole("finance-clearance", {
  grantedTo: [finance],
  clearances: [financial],
})

function createHost() {
  return new SixbHost({
    id: projectId,
    ontology: [Customer, Invoice, DisputedInvoice],
    markings: [financial, pii],
    groups: [sales, finance],
    roles: [invoiceReader, financeClearance],
    ...createTestRuntimeDeps(),
  })
}

function contextFor(host: SixbHost, groupIds: readonly string[]): AuthorizationContext {
  return resolveAuthorizationContext({
    principal: { type: "user", id: `user-${groupIds.join("-")}` },
    groupIds,
    roles: host.definitions.security.listResolvedRoles(),
  })
}

async function seed(host: SixbHost) {
  const trusted = createTestSixb(host)
  await trusted.objects(Customer).upsert({ properties: { id: "c1", name: "Acme", taxId: "FR-1" } })
  await trusted.objects(Invoice).upsert({
    properties: { id: "inv-1", title: "Alpha", notes: "bonus-word", amount: 120 },
  })
  await trusted
    .objects(DisputedInvoice)
    .upsert({ properties: { id: "inv-2", title: "Beta", amount: 80, reason: "late" } })
  await trusted.objects.upsertLink(Invoice.id, "inv-1", "customer", {
    targetTypeId: Customer.id,
    targetId: "c1",
  })
  return {
    trusted,
    salesReader: createTestSixb(host, { authorization: contextFor(host, ["sales"]) }),
    financeReader: createTestSixb(host, { authorization: contextFor(host, ["finance"]) }),
  }
}

const invoices: ObjectQuery = { kind: "start", objectTypeId: Invoice.id }

describe("markings on object reads", () => {
  test("a reader without clearance receives marked properties omitted and listed", async () => {
    const host = createHost()
    const { salesReader } = await seed(host)

    const invoice = await salesReader.objects.get(Invoice.id, "inv-1")
    expect(invoice?.properties).toEqual({ id: "inv-1", title: "Alpha" })
    // Every hidden property is listed, even one without a value, so redactions reveal nothing.
    expect(invoice?.redactions).toEqual({
      notes: { reason: "missing_clearance" },
      amount: { reason: "missing_clearance" },
    })

    const disputed = await salesReader.objects.get(DisputedInvoice.id, "inv-2")
    expect(disputed?.properties).toEqual({ id: "inv-2", title: "Beta", reason: "late" })

    const listed = await salesReader.objects.list({ objectTypeIds: [Invoice.id] })
    expect(listed.objects.map((row) => row.properties.amount)).toEqual([undefined])
  })

  test("a cleared reader receives the values it is cleared for, and trusted code every value", async () => {
    const host = createHost()
    const { trusted, financeReader } = await seed(host)

    const invoice = await financeReader.objects.get(Invoice.id, "inv-1")
    expect(invoice?.properties).toEqual({
      id: "inv-1",
      title: "Alpha",
      notes: "bonus-word",
      amount: 120,
    })
    expect(invoice?.redactions).toBeUndefined()

    // Clearance is per marking: finance is not cleared for pii.
    const customer = await financeReader.objects.get(Customer.id, "c1")
    expect(customer?.properties).toEqual({ id: "c1", name: "Acme" })
    expect(customer?.redactions).toEqual({ taxId: { reason: "missing_clearance" } })

    const unrestricted = await trusted.objects.get(Customer.id, "c1")
    expect(unrestricted?.properties.taxId).toBe("FR-1")
    expect(unrestricted?.redactions).toBeUndefined()
  })

  test("query results, subtypes, and expanded objects are redacted", async () => {
    const host = createHost()
    const { salesReader } = await seed(host)

    const result = await salesReader.objects.executeQuery({
      query: {
        kind: "expand",
        input: {
          kind: "limit",
          limit: 10,
          input: { kind: "start", objectTypeId: Invoice.id, includeSubtypes: true },
        },
        expansions: [{ linkId: "customer", direction: "outgoing" }],
      },
    })
    const rows = [...result.objects].sort((a, b) => a.primaryId.localeCompare(b.primaryId))
    expect(rows.map((row) => row.properties.amount)).toEqual([undefined, undefined])
    expect(rows.map((row) => Object.keys(row.redactions ?? {}).sort())).toEqual([
      ["amount", "notes"],
      ["amount", "notes"],
    ])
    expect(rows[0]?.links?.customer).toMatchObject({
      properties: { id: "c1", name: "Acme" },
      redactions: { taxId: { reason: "missing_clearance" } },
    })
  })

  test("redacted rows are detached copies that share one frozen redactions record", async () => {
    const host = createHost()
    const { trusted, salesReader } = await seed(host)
    await trusted.objects(Invoice).upsert({
      properties: { id: "inv-3", title: "Gamma", labels: ["urgent"], amount: 10 },
    })

    const first = await salesReader.objects.get(Invoice.id, "inv-3")
    const second = await salesReader.objects.get(Invoice.id, "inv-3")
    if (!first || !second) throw new Error("expected the seeded invoice")

    expect(first.redactions).toBe(second.redactions)
    expect(Object.isFrozen(first.redactions)).toBe(true)
    expect(Object.isFrozen(first.redactions?.amount)).toBe(true)
    expect(() => {
      Object.assign(first.redactions ?? {}, { title: { reason: "missing_clearance" } })
    }).toThrow(TypeError)

    // Each read is still the caller's own deep copy, detached from storage and from other reads.
    // Reproduce: return `result` instead of its structuredClone in the reader's #detachRows.
    ;(first.properties.labels as string[]).push("leaked")
    expect(second.properties.labels).toEqual(["urgent"])
    expect((await salesReader.objects.get(Invoice.id, "inv-3"))?.properties.labels).toEqual([
      "urgent",
    ])
    expect((await trusted.objects.get(Invoice.id, "inv-3"))?.properties.labels).toEqual(["urgent"])
  })

  test("projecting a marked property returns it redacted instead of failing", async () => {
    const host = createHost()
    const { salesReader } = await seed(host)

    const result = await salesReader.objects.executeQuery({
      query: { kind: "project", input: invoices, properties: ["title", "amount"] },
    })
    expect(result.objects[0]?.properties).toEqual({ title: "Alpha" })
    expect(result.objects[0]?.redactions).toMatchObject({ amount: { reason: "missing_clearance" } })
  })
})

describe("markings on queries", () => {
  const amountAbove100: ObjectQuery = {
    kind: "filter",
    input: invoices,
    predicate: { op: "gt", propertyId: "amount", value: 100 },
  }

  test("filtering, sorting, faceting, or searching by a marked property needs its clearance", async () => {
    const host = createHost()
    const { salesReader, financeReader } = await seed(host)

    const rejected = [
      () => salesReader.objects.executeQuery({ query: amountAbove100 }),
      () => salesReader.objects.count({ query: amountAbove100 }),
      () => salesReader.objects.exists({ query: amountAbove100 }),
      () =>
        salesReader.objects.executeQuery({
          query: {
            kind: "sort",
            input: invoices,
            fields: [{ kind: "property", propertyId: "amount" }],
          },
        }),
      () =>
        salesReader.objects.facet({
          query: invoices,
          facets: [{ propertyId: "amount", limit: 5 }],
        }),
      () =>
        salesReader.objects.executeQuery({
          query: { kind: "text", input: invoices, query: "bonus-word", fields: ["notes"] },
        }),
    ]
    for (const request of rejected) {
      await expect(request()).rejects.toBeInstanceOf(AuthorizationError)
    }
    await expect(salesReader.objects.executeQuery({ query: amountAbove100 })).rejects.toThrow(
      "[Sixb] Cannot filter by 'invoice.amount' at '$.predicate': it requires clearance for marking 'financial'."
    )

    const cleared = await financeReader.objects.executeQuery({ query: amountAbove100 })
    expect(cleared.objects.map((row) => row.primaryId)).toEqual(["inv-1"])
  })

  test("default text search skips the fields a reader cannot read", async () => {
    const host = createHost()
    const { salesReader, financeReader } = await seed(host)
    const search = (text: string): ObjectQuery => ({ kind: "text", input: invoices, query: text })

    const hidden = await salesReader.objects.executeQuery({ query: search("bonus-word") })
    expect(hidden.objects).toEqual([])
    const visible = await salesReader.objects.executeQuery({ query: search("Alpha") })
    expect(visible.objects.map((row) => row.primaryId)).toEqual(["inv-1"])

    const cleared = await financeReader.objects.executeQuery({ query: search("bonus-word") })
    expect(cleared.objects.map((row) => row.primaryId)).toEqual(["inv-1"])
  })
})

describe("markings on writes and events", () => {
  test("an upsert returns the merged row redacted", async () => {
    const host = createHost()
    const { salesReader } = await seed(host)
    // Writes record their requester, so it must exist.
    await host.storage.auth?.users.create({
      projectId,
      id: "user-sales",
      email: "sales@example.com",
    })

    const written = await salesReader.objects.upsert(Invoice.id, { id: "inv-1", title: "Gamma" })
    expect(written.properties).toEqual({ id: "inv-1", title: "Gamma" })
    expect(written.redactions).toMatchObject({ amount: { reason: "missing_clearance" } })

    const [batched] = await salesReader.objects.upsertBatch(Invoice.id, [
      { properties: { id: "inv-1", title: "Delta" } },
    ])
    expect(batched).toMatchObject({
      ok: true,
      value: { properties: { id: "inv-1", title: "Delta" } },
    })
    expect(batched?.ok && batched.value.properties.amount).toBeUndefined()
  })

  test("object events name only the changed properties a reader may read", async () => {
    const host = createHost()
    const { salesReader, financeReader } = await seed(host)
    const created = async (reader: typeof salesReader) =>
      (await reader.events.read()).find(
        (event) => event.type === "object.created" && event.payload.primaryId === "inv-1"
      )

    const sales = await created(salesReader)
    expect(sales?.topic === "objects" && sales.payload.changes).toEqual({
      id: "created",
      title: "created",
    })
    // Events carry no values, marked or not.
    expect(sales?.payload).not.toHaveProperty("properties")

    const finance = await created(financeReader)
    expect(finance?.topic === "objects" && finance.payload.changes).toEqual({
      amount: "created",
      id: "created",
      notes: "created",
      title: "created",
    })
  })

  test("a redacted event copies only own keys", async () => {
    const host = createHost()
    const { trusted } = await seed(host)
    // Invoice declares `__proto__` here, as an id may: only a declared key is kept.
    const InvoiceWithPrototypeKey = defineObjectType({
      id: Invoice.id,
      name: "Invoice",
      properties: [
        ...Invoice.properties,
        prop("__proto__", { type: "map", keySchema: "string", valueSchema: "double" }),
      ],
      links: Invoice.links,
    })
    const ontology = new OntologyRegistry({ sources: [Customer, InvoiceWithPrototypeKey] })
    const clearance = resolvePropertyClearance(ontology, new Set())
    const stored = (await trusted.events.read()).find(
      (event) => event.type === "object.created" && event.payload.primaryId === "inv-1"
    )
    if (!clearance || stored?.topic !== "objects") {
      throw new Error("expected a clearance and the created invoice event")
    }

    // A parsed `__proto__` key is an own property: it must stay one through the copy that leaves
    // out the marked `amount`, not become the copy's prototype.
    const changes: typeof stored.payload.changes = JSON.parse(
      '{"id":"created","__proto__":"created","amount":"created"}'
    )
    const redacted = redactDomainEvent(
      { ...stored, payload: { ...stored.payload, changes } },
      clearance
    )
    if (redacted.topic !== "objects") throw new Error("expected an object event")

    expect(JSON.stringify(redacted.payload.changes)).toBe('{"id":"created","__proto__":"created"}')
    expect(Object.getPrototypeOf(redacted.payload.changes)).toBe(Object.prototype)
    expect(changes.amount).toBe("created")
  })
})

describe("markings on other read paths", () => {
  test("property readability reflects clearances", async () => {
    const host = createHost()
    const reader = createAuthorizedObjectReader({
      scope: createTestingScope({ projectId, context: contextFor(host, ["sales"]) }),
      ontology: host.definitions.ontology as OntologyRegistry,
      objectStorage: host.storage.objects,
    })
    const item = { objectTypeId: Invoice.id, primaryId: "inv-1" }

    expect(await reader.canReadObjectProperty({ ...item, propertyId: "title" })).toBe(true)
    expect(await reader.canReadObjectProperty({ ...item, propertyId: "amount" })).toBe(false)
    expect(
      await reader.canReadObjectPropertiesBatch({
        items: [
          { ...item, propertyId: "amount" },
          { ...item, propertyId: "title" },
        ],
      })
    ).toEqual([false, true])

    // A property the type does not declare is no one's to read, with or without clearance.
    // Reproduce: check only the reader's markings in `canReadObjectProperty`, and both read it.
    const trusted = createAuthorizedObjectReader({
      scope: createTestingScope({ projectId }),
      ontology: host.definitions.ontology as OntologyRegistry,
      objectStorage: host.storage.objects,
    })
    for (const any of [reader, trusted]) {
      expect(await any.canReadObjectProperty({ ...item, propertyId: "gate" })).toBe(false)
      expect(
        await any.canReadObjectPropertiesBatch({ items: [{ ...item, propertyId: "gate" }] })
      ).toEqual([false])
    }
  })

  test("shared access carries no clearance", async () => {
    const host = createHost()
    await seed(host)
    const shared = host.withScope(
      createDelegatedRequestScope({
        projectId,
        requestId: "shared-request",
        correlationId: "shared-correlation",
        objectRead: {
          selection: {
            kind: "selected",
            roots: [
              {
                anchor: { objectTypeId: Invoice.id, primaryId: "inv-1" },
                node: {
                  objects: [
                    { objectTypeId: Invoice.id, propertyIds: ["id", "title", "notes", "amount"] },
                  ],
                  links: [],
                },
              },
            ],
          },
          limits: { maxTraversalFacts: 10, maxOutputJsonBytes: 10_000 },
        },
      })
    )

    const invoice = await shared.objects.get(Invoice.id, "inv-1")
    expect(invoice?.properties).toEqual({ id: "inv-1", title: "Alpha" })
    expect(invoice?.redactions).toMatchObject({ amount: { reason: "missing_clearance" } })
    await expect(
      shared.objects.executeQuery({
        query: { kind: "text", input: invoices, query: "bonus-word" },
      })
    ).resolves.toMatchObject({ objects: [] })
  })
})

describe("markings at startup", () => {
  const Plain = (properties: Parameters<typeof defineObjectType>[0]["properties"]) =>
    defineObjectType({ id: "plain", name: "Plain", properties })
  const start = (input: Partial<ConstructorParameters<typeof SixbHost>[0]>) => () =>
    new SixbHost({
      id: projectId,
      ontology: [],
      markings: [financial],
      ...createTestRuntimeDeps(),
      ...input,
    })

  test("a property may only reference registered markings", () => {
    expect(
      start({
        ontology: [
          Plain([
            prop("id", "string", { required: true, primary: true }),
            prop("x", "string", { markings: [pii] }),
          ]),
        ],
      })
    ).toThrow(
      "[Sixb] Property 'plain.x' references unknown marking 'pii'. Add it to 'security/markings/' or pass it to createSixb({ markings })."
    )
  })

  test("primary, telemetry, and link properties cannot be marked", () => {
    expect(
      start({
        ontology: [
          Plain([prop("id", "string", { required: true, primary: true, markings: [financial] })]),
        ],
      })
    ).toThrow("[Sixb] Primary property 'plain.id' cannot carry markings: it identifies the object.")
    expect(
      start({
        ontology: [
          Plain([
            prop("id", "string", { required: true, primary: true }),
            prop("t", "double", { mode: "telemetry", markings: [financial] }),
          ]),
        ],
      })
    ).toThrow("[Sixb] Telemetry property 'plain.t' cannot carry markings yet.")
    const Target = defineObjectType({
      id: "target",
      name: "Target",
      properties: [prop("id", "string", { required: true, primary: true })],
    })
    const Source = defineObjectType({
      id: "source",
      name: "Source",
      properties: [prop("id", "string", { required: true, primary: true })],
      links: [
        link("target", Target, { properties: [prop("note", "string", { markings: [financial] })] }),
      ],
    })
    expect(start({ ontology: [Target, Source] })).toThrow(
      "[Sixb] Link property 'source.target.note' cannot carry markings. Mark object properties instead."
    )
  })

  test("a subtype cannot drop a marking by redefining the property", () => {
    const Parent = defineObjectType({
      id: "parent",
      name: "Parent",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("amount", "double", { markings: [financial] }),
      ],
    })
    const Child = defineObjectType({
      id: "child",
      name: "Child",
      extends: Parent,
      properties: [prop("amount", "double")],
    })
    expect(start({ ontology: [Parent, Child] })).toThrow(
      "[Sixb] Property 'child.amount' must keep the markings of 'parent.amount': add 'financial'."
    )
  })

  // Removal proof: drop `assertComputedKeepsMarkings`, and `doubled` tells any reader the amount.
  test("a computed property declares the markings of what its formula reads", () => {
    const declare = (options: { readonly markings?: readonly [typeof financial] }) =>
      defineObjectType({
        id: "computed",
        name: "Computed",
        properties: [
          prop("id", "string", { required: true, primary: true }),
          prop("amount", "double", { markings: [financial] }),
        ],
        computed: ({ p }) => [computed("doubled", p.amount.times(2), options)],
      })

    expect(start({ ontology: [declare({})] })).toThrow(
      "[Sixb] Computed property 'computed.doubled' reads 'amount', which carries 'financial'. " +
        "Add markings: [financial] to the computed property."
    )
    expect(start({ ontology: [declare({ markings: [financial] })] })).not.toThrow()
  })

  // Removal proof: drop `assertKeepsMarkings`, and `bonus` gives away the rate `margin` protects.
  test("a formula built on a marked property's declares its markings", () => {
    const line = (options: { readonly markings?: readonly [typeof financial] }) =>
      defineObjectType({
        id: "line",
        name: "Line",
        properties: [
          prop("id", "string", { required: true, primary: true }),
          prop("price", "double", { required: true }),
        ],
        computed: ({ p }) => {
          const margin = p.price.times(0.35)
          return [
            computed("margin", margin, { markings: [financial] }),
            computed("bonus", margin.times(0.1), options),
            // Another reading of the price says nothing of the margin.
            computed("doubled", p.price.times(2)),
          ]
        },
      })
    const message = "uses the formula of 'margin', which carries 'financial'. Add markings:"
    expect(() => line({})).toThrow(`[Sixb] Computed properties of 'line': 'bonus' ${message}`)

    const Line = line({ markings: [financial] })
    const special = (options: { readonly markings?: readonly [typeof financial] }) =>
      defineObjectType({
        id: "special",
        name: "Special line",
        extends: Line,
        properties: [],
        computed: ({ p }) => [computed("gift", p.margin.times(0.2), options)],
      })
    expect(() => special({})).toThrow(
      `[Sixb] Computed properties of 'special': 'gift' ${message} [financial] to 'gift'.`
    )
    expect(start({ ontology: [Line, special({ markings: [financial] })] })).not.toThrow()
  })

  test("roles may only clear registered markings", () => {
    const team = defineGroup("team")
    const role = defineRole("auditor", { grantedTo: [team], clearances: [pii] })
    expect(start({ groups: [team], roles: [role] })).toThrow(
      "[Sixb] Role 'auditor' clearances reference unknown marking 'pii'. Add it to 'security/markings/' or pass it to createSixb({ markings })."
    )
    expect(() => defineRole("empty", { grantedTo: [team] })).toThrow(
      "[Sixb] Role 'empty' must declare at least one grant or clearance."
    )
  })

  test("marking ids are unique", () => {
    expect(start({ markings: [financial, defineMarking("financial")] })).toThrow(
      "[Sixb] Duplicate marking id: financial"
    )
  })
})
