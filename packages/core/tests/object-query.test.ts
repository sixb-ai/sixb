import { describe, expect, test } from "bun:test"
import {
  decimal,
  defineObjectType,
  InMemoryStorage,
  link,
  type ObjectExpansion,
  type ObjectQuery,
  ObjectQueryExecutionError,
  ObjectQueryPlanningError,
  ObjectQueryValidationError,
  OntologyRegistry,
  prop,
  stringEnum,
} from "../src"
import {
  collectObjectQueryValidationIssues,
  countObjects,
  executeObjectQuery,
  executeObjectQueryLinks,
  existsObjects,
  explainObjectQuery,
  facetObjects,
  formatObjectQueryExplanation,
  normalizeObjectQuery,
  planObjectQuery,
  validateObjectQuery,
} from "../src/objects/query"
import type {
  CountObjectsInput,
  CountObjectsResult,
  ExistsObjectsInput,
  ExistsObjectsResult,
  FacetObjectsInput,
  FacetObjectsResult,
  ObjectQueryCapabilities,
  ObjectStorage,
  QueryObjectsInput,
  QueryObjectsResult,
} from "../src/storage"
import { MAX_OBJECT_READ_FACETS } from "../src/storage"
import { createMaterializerTestFixture, type MaterializerTestFixture } from "../src/testing"

const Order = defineObjectType({
  id: "Order",
  name: "Order",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("createdAt", "timestamp", {
      query: { searchable: true, filterable: true, sortable: true },
    }),
    prop("total", "double", {
      query: { searchable: true, filterable: true, sortable: true },
    }),
  ],
})

const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", {
      required: true,
      query: { searchable: true, text: true, exact: true, sortable: true, weight: 5 },
    }),
    prop("email", "string", {
      query: { searchable: true, text: true, exact: true },
    }),
    prop("status", stringEnum(["active", "paused"]), {
      query: { searchable: true, filterable: true, exact: true, facet: true },
    }),
    prop(
      "embedding",
      { type: "array", items: "double" },
      {
        query: { searchable: true },
      }
    ),
  ],
  links: [link("orders", Order)],
  search: {
    title: "name",
    defaultText: ["name", "email"],
    exact: ["id", "email"],
    vectors: {
      content: {
        source: ["name", "email"],
        model: {
          providerId: "test",
          modelId: "embedding",
          definition: {
            kind: "embedding",
            providerId: "test",
            modelId: "embedding",
            dimensions: 3,
          },
        },
      },
    },
  },
})

const WildcardSource = defineObjectType({
  id: "WildcardSource",
  name: "Wildcard Source",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [link.any("anything")],
})

const SearchProfileCustomer = defineObjectType({
  id: "SearchProfileCustomer",
  name: "Search Profile Customer",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", {
      query: { searchable: true, text: true, filterable: true, exact: true },
    }),
    prop("notes", "string", {
      query: { searchable: true, text: true },
    }),
    prop("embedding", { type: "array", items: "double" }, { query: { searchable: true } }),
    prop("altEmbedding", { type: "array", items: "double" }, { query: { searchable: true } }),
  ],
  search: {
    defaultText: ["name", "notes"],
    vectors: {
      content: {
        source: ["name"],
        model: {
          providerId: "test",
          modelId: "embedding",
          definition: {
            kind: "embedding",
            providerId: "test",
            modelId: "embedding",
            dimensions: 3,
          },
        },
      },
    },
  },
})

const TextNoDefault = defineObjectType({
  id: "TextNoDefault",
  name: "Text No Default",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { query: { searchable: true, text: true } }),
  ],
})

const Balance = defineObjectType({
  id: "Balance",
  name: "Balance",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("amount", "decimal", {
      required: true,
      query: { searchable: true, filterable: true, sortable: true },
    }),
  ],
})

const CollisionLeft = defineObjectType({
  id: "A",
  name: "Collision Left",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})

const CollisionRight = defineObjectType({
  id: "A:B",
  name: "Collision Right",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})

const CollisionSource = defineObjectType({
  id: "CollisionSource",
  name: "Collision Source",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [link.ref("related", [CollisionLeft.id, CollisionRight.id], { cardinality: "many" })],
})

const ontology = new OntologyRegistry({
  sources: [
    Customer,
    Order,
    WildcardSource,
    SearchProfileCustomer,
    TextNoDefault,
    Balance,
    CollisionLeft,
    CollisionRight,
    CollisionSource,
  ],
})

interface QueryCallCounts {
  queryObjects: number
  countObjects: number
  existsObjects: number
  facetObjects: number
}

function createTestStorage(testOntology: OntologyRegistry = ontology) {
  const provider = new InMemoryStorage()
  return {
    provider,
    objects: provider.objects,
    fixture: createMaterializerTestFixture({
      projectId: "p1",
      ontology: testOntology,
      storage: provider,
    }),
  }
}

function countQueryCalls(storage: ObjectStorage): {
  readonly storage: ObjectStorage
  readonly calls: QueryCallCounts
} {
  const calls: QueryCallCounts = {
    queryObjects: 0,
    countObjects: 0,
    existsObjects: 0,
    facetObjects: 0,
  }
  const methods = {
    queryObjects: async (params: QueryObjectsInput): Promise<QueryObjectsResult> => {
      calls.queryObjects += 1
      return storage.queryObjects!(params)
    },
    countObjects: async (params: CountObjectsInput): Promise<CountObjectsResult> => {
      calls.countObjects += 1
      return storage.countObjects!(params)
    },
    existsObjects: async (params: ExistsObjectsInput): Promise<ExistsObjectsResult> => {
      calls.existsObjects += 1
      return storage.existsObjects!(params)
    },
    facetObjects: async (params: FacetObjectsInput): Promise<FacetObjectsResult> => {
      calls.facetObjects += 1
      return storage.facetObjects!(params)
    },
  }
  return {
    storage: new Proxy(storage, {
      get(target, property) {
        if (property in methods) return methods[property as keyof typeof methods]
        return Reflect.get(target, property, target)
      },
    }),
    calls,
  }
}

function disableQueryObjects(storage: ObjectStorage): ObjectStorage {
  return new Proxy(storage, {
    get(target, property) {
      if (property === "queryCapabilities") return () => ({ queryObjects: false })
      if (property === "queryObjects") return undefined
      return Reflect.get(target, property, target)
    },
  })
}

function disableRefsPushdown(storage: ObjectStorage): ObjectStorage {
  return new Proxy(storage, {
    get(target, property) {
      if (property === "queryCapabilities") {
        return () => {
          const capabilities = storage.queryCapabilities()
          return {
            ...capabilities,
            nodes: { ...capabilities.nodes, refs: false },
          }
        }
      }
      return Reflect.get(target, property, target)
    },
  })
}

async function seedCustomers(fixture: MaterializerTestFixture): Promise<void> {
  await fixture.seed({
    objects: [
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-1" },
        properties: {
          id: "cust-1",
          name: "Beta Co",
          email: "beta@example.com",
          status: "active",
          embedding: [1, 0],
        },
      },
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-2" },
        properties: {
          id: "cust-2",
          name: "Paused Co",
          email: "paused@example.com",
          status: "paused",
          embedding: [0, 1],
        },
      },
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-3" },
        properties: {
          id: "cust-3",
          name: "Acme Co",
          email: "acme@example.com",
          status: "active",
          embedding: [0.9, 0.1],
        },
      },
    ],
  })
}

async function seedCustomerOrders(fixture: MaterializerTestFixture): Promise<void> {
  await fixture.seed({
    objects: [
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-1" },
        properties: {
          id: "cust-1",
          name: "Beta Co",
          email: "beta@example.com",
          status: "active",
          embedding: [1, 0],
        },
      },
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-2" },
        properties: {
          id: "cust-2",
          name: "Paused Co",
          email: "paused@example.com",
          status: "paused",
          embedding: [0, 1],
        },
      },
      {
        ref: { objectTypeId: "Customer", primaryId: "cust-3" },
        properties: {
          id: "cust-3",
          name: "Acme Co",
          email: "acme@example.com",
          status: "active",
          embedding: [0.9, 0.1],
        },
      },
      ...[100, 200, 300].map((total, index) => ({
        ref: { objectTypeId: "Order", primaryId: `order-${index + 1}` },
        properties: {
          id: `order-${index + 1}`,
          total,
          createdAt: `2026-01-0${index + 1}T00:00:00Z`,
        },
      })),
    ],
    links: [1, 2, 3].map((ordinal) => ({
      ref: {
        source: { objectTypeId: "Customer", primaryId: `cust-${ordinal}` },
        linkId: "orders",
        target: { objectTypeId: "Order", primaryId: `order-${ordinal}` },
      },
    })),
  })
}

const boundedCustomerQuery: ObjectQuery = {
  kind: "project",
  properties: ["id", "name"],
  input: {
    kind: "limit",
    limit: 2,
    input: {
      kind: "sort",
      fields: [{ kind: "property", propertyId: "name", direction: "asc" }],
      input: {
        kind: "filter",
        predicate: { op: "eq", propertyId: "status", value: "active" },
        input: { kind: "start", objectTypeId: "Customer" },
      },
    },
  },
}

describe("object query IR normalization", () => {
  test("deduplicates explicit refs into canonical identity order", () => {
    expect(
      normalizeObjectQuery({
        kind: "refs",
        refs: [
          { objectTypeId: "Order", primaryId: "order-1" },
          { objectTypeId: "Customer", primaryId: "cust-2" },
          { objectTypeId: "Customer", primaryId: "cust-1" },
          { objectTypeId: "Customer", primaryId: "cust-2" },
        ],
      })
    ).toEqual({
      kind: "refs",
      refs: [
        { objectTypeId: "Customer", primaryId: "cust-1" },
        { objectTypeId: "Customer", primaryId: "cust-2" },
        { objectTypeId: "Order", primaryId: "order-1" },
      ],
    })
  })

  test("merges adjacent filters and limits and deduplicates fields", () => {
    const query: ObjectQuery = {
      kind: "limit",
      limit: 25,
      input: {
        kind: "limit",
        limit: 10,
        input: {
          kind: "filter",
          predicate: { op: "eq", propertyId: "status", value: "active" },
          input: {
            kind: "filter",
            predicate: { op: "eq", propertyId: "id", value: "cust-1" },
            input: {
              kind: "text",
              query: "acme",
              fields: ["name", "email", "name"],
              input: { kind: "start", objectTypeId: "Customer" },
            },
          },
        },
      },
    }

    const normalized = normalizeObjectQuery(query)

    expect(normalized.kind).toBe("limit")
    if (normalized.kind !== "limit") return
    expect(normalized.limit).toBe(10)
    expect(normalized.input.kind).toBe("filter")
    if (normalized.input.kind !== "filter") return
    expect(normalized.input.predicate.op).toBe("and")
    if (normalized.input.predicate.op !== "and") return
    expect(normalized.input.predicate.items).toHaveLength(2)
    expect(normalized.input.input.kind).toBe("text")
    if (normalized.input.input.kind !== "text") return
    expect(normalized.input.input.fields).toEqual(["name", "email"])
  })

  test("flattens predicate and set groups while preserving the last adjacent sort", () => {
    const query: ObjectQuery = {
      kind: "project",
      properties: ["id", "name", "id"],
      input: {
        kind: "filter",
        predicate: {
          op: "or",
          items: [
            {
              op: "or",
              items: [
                { op: "eq", propertyId: "status", value: "active" },
                { op: "eq", propertyId: "status", value: "paused" },
              ],
            },
          ],
        },
        input: {
          kind: "sort",
          fields: [{ kind: "property", propertyId: "name", direction: "asc" }],
          input: {
            kind: "sort",
            fields: [{ kind: "property", propertyId: "status", direction: "desc" }],
            input: {
              kind: "set",
              op: "union",
              inputs: [
                { kind: "start", objectTypeId: "Customer" },
                {
                  kind: "set",
                  op: "union",
                  inputs: [
                    { kind: "start", objectTypeId: "Customer" },
                    { kind: "start", objectTypeId: "Customer" },
                  ],
                },
              ],
            },
          },
        },
      },
    }

    const normalized = normalizeObjectQuery(query)

    expect(normalized.kind).toBe("project")
    if (normalized.kind !== "project") return
    expect(normalized.properties).toEqual(["id", "name"])
    expect(normalized.input.kind).toBe("filter")
    if (normalized.input.kind !== "filter") return
    expect(normalized.input.predicate).toEqual({
      op: "or",
      items: [
        { op: "eq", propertyId: "status", value: "active" },
        { op: "eq", propertyId: "status", value: "paused" },
      ],
    })
    expect(normalized.input.input.kind).toBe("sort")
    if (normalized.input.input.kind !== "sort") return
    expect(normalized.input.input.fields).toEqual([
      { kind: "property", propertyId: "name", direction: "asc" },
    ])
    expect(normalized.input.input.input.kind).toBe("set")
    if (normalized.input.input.input.kind !== "set") return
    expect(normalized.input.input.input.inputs).toHaveLength(3)
  })
})

describe("object query validation", () => {
  test("validates heterogeneous refs as an intrinsically bounded source", () => {
    const validated = validateObjectQuery(
      {
        kind: "refs",
        refs: [
          { objectTypeId: "Customer", primaryId: "cust-1" },
          { objectTypeId: "Order", primaryId: "order-1" },
        ],
      },
      { ontology }
    )

    expect(validated.result.objectTypeIds).toEqual(["Customer", "Order"])
    expect(validated.touchedObjectTypeIds).toEqual(["Customer", "Order"])

    const issues = collectObjectQueryValidationIssues(
      {
        kind: "refs",
        refs: [{ objectTypeId: "Missing", primaryId: "" }],
      },
      { ontology }
    )
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "$.refs[0].objectTypeId",
          code: "unknown_object_type",
        }),
        expect.objectContaining({ path: "$.refs[0].primaryId", code: "missing_primary_id" }),
      ])
    )

    expect(
      collectObjectQueryValidationIssues(
        {
          kind: "refs",
          refs: [
            { objectTypeId: "Customer", primaryId: "cust-1" },
            { objectTypeId: "Order", primaryId: "order-1" },
          ],
        },
        { ontology, maxRefs: 1 }
      )
    ).toContainEqual(expect.objectContaining({ path: "$.refs", code: "too_many_refs" }))
  })

  test("resolves scalar kinds from the ontology, canonicalizing exact decimals", () => {
    const validated = validateObjectQuery(
      {
        kind: "sort",
        fields: [{ kind: "property", propertyId: "amount", direction: "asc" }],
        input: {
          kind: "filter",
          predicate: { op: "gte", propertyId: "amount", value: "+009007199254740993.0100" },
          input: { kind: "start", objectTypeId: "Balance" },
        },
      },
      { ontology }
    )

    expect(validated.query).toMatchObject({
      fields: [{ propertyId: "amount", scalarKind: "decimal" }],
      input: {
        predicate: {
          propertyId: "amount",
          value: "9007199254740993.01",
          scalarKind: "decimal",
        },
      },
    })

    // Caller-authored scalar kinds are ignored.
    const authored = validateObjectQuery(
      {
        kind: "sort",
        fields: [{ kind: "property", propertyId: "name", scalarKind: "decimal" }],
        input: {
          kind: "filter",
          predicate: {
            op: "eq",
            propertyId: "status",
            value: "active",
            scalarKind: "decimal",
          },
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      { ontology }
    )

    expect(authored.query).toMatchObject({
      fields: [{ propertyId: "name", scalarKind: "string" }],
      input: { predicate: { propertyId: "status", scalarKind: "string" } },
    })
  })

  test("constrains incoming traversal to a declared source object type", () => {
    const Reseller = defineObjectType({
      id: "Reseller",
      name: "Reseller",
      properties: [prop("id", "string", { required: true, primary: true })],
      links: [link("orders", Order)],
    })
    const sharedLinkOntology = new OntologyRegistry({ sources: [Customer, Reseller, Order] })

    const unconstrained = validateObjectQuery(
      {
        kind: "traverse",
        direction: "incoming",
        linkId: "orders",
        input: { kind: "start", objectTypeId: "Order" },
      },
      { ontology: sharedLinkOntology }
    )
    expect([...unconstrained.result.objectTypeIds].sort()).toEqual(["Customer", "Reseller"])

    const constrained = validateObjectQuery(
      {
        kind: "traverse",
        direction: "incoming",
        linkId: "orders",
        sourceObjectTypeId: "Reseller",
        input: { kind: "start", objectTypeId: "Order" },
      },
      { ontology: sharedLinkOntology }
    )
    expect(constrained.result.objectTypeIds).toEqual(["Reseller"])
  })

  test.each<[string, ObjectQuery, Record<string, number> | undefined, readonly string[]]>([
    [
      "an unknown traverse source",
      {
        kind: "traverse",
        direction: "incoming",
        linkId: "orders",
        sourceObjectTypeId: "Nope",
        input: { kind: "start", objectTypeId: "Order" },
      },
      undefined,
      ["unknown_traverse_source"],
    ],
    [
      "a source type on an outgoing traverse",
      {
        kind: "traverse",
        direction: "outgoing",
        linkId: "orders",
        sourceObjectTypeId: "Customer",
        input: { kind: "start", objectTypeId: "Customer" },
      },
      undefined,
      ["traverse_source_not_applicable"],
    ],
    [
      "invalid predicates and text fields",
      {
        kind: "filter",
        predicate: {
          op: "and",
          items: [
            { op: "eq", propertyId: "email", value: "ops@example.com" },
            { op: "eq", propertyId: "missing", value: "x" },
          ],
        },
        input: {
          kind: "text",
          query: "ops",
          fields: ["status"],
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      undefined,
      ["query_field_not_enabled", "property_not_filterable", "unknown_property"],
    ],
    [
      "structural failures",
      {
        kind: "project",
        properties: [],
        input: {
          kind: "page",
          pageSize: 0,
          pageToken: "",
          input: {
            kind: "limit",
            limit: 20,
            input: {
              kind: "sort",
              fields: [
                { kind: "property", propertyId: "name", direction: "asc" },
                { kind: "property", propertyId: "name", direction: "desc" },
              ],
              input: {
                kind: "filter",
                predicate: { op: "and", items: [] },
                input: { kind: "start", objectTypeId: "Customer" },
              },
            },
          },
        },
      },
      { maxLimit: 10 },
      [
        "empty_projection",
        "invalid_page_size",
        "empty_page_token",
        "limit_too_large",
        "duplicate_sort_field",
        "empty_predicate_group",
      ],
    ],
    [
      "set inputs of different object types",
      {
        kind: "set",
        op: "union",
        inputs: [
          { kind: "start", objectTypeId: "Customer" },
          { kind: "start", objectTypeId: "Order" },
        ],
      },
      undefined,
      ["incompatible_set_input"],
    ],
    [
      "an outgoing wildcard traversal, whose target type is ambiguous",
      {
        kind: "traverse",
        direction: "outgoing",
        linkId: "anything",
        input: { kind: "start", objectTypeId: "WildcardSource" },
      },
      undefined,
      ["wildcard_traverse_target"],
    ],
  ])("reports %s with stable issue codes", (_, query, bounds, codes) => {
    const issues = collectObjectQueryValidationIssues(query, { ontology, ...bounds })
    expect(issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([...codes]))
  })

  // Whoever wrote the query cannot change a property's flags, so the issue says what works. What a
  // reader discovers of the type is owned by query-unknown-property.test.ts.
  test("says what a type accepts when a predicate names a property it cannot filter", () => {
    const messages = (propertyId: string) =>
      collectObjectQueryValidationIssues(
        {
          kind: "filter",
          input: { kind: "start", objectTypeId: "Customer" },
          predicate: { op: "eq", propertyId, value: "x" },
        },
        { ontology, discovery: ontology }
      )
        .filter((issue) => issue.code === "property_not_filterable")
        .map((issue) => issue.message)

    expect(messages("email")).toEqual([
      `Property 'email' on 'Customer' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true). A text query matches it: {"kind":"text","input":...,"query":"<text>","fields":["email"]}. Filterable on 'Customer': 'status' and the primary key.`,
    ])
    expect(messages("embedding")).toEqual([
      "Property 'embedding' on 'Customer' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true). Filterable on 'Customer': 'status' and the primary key.",
    ])
  })

  test("uses search profile defaults and reports missing or mismatched profiles", () => {
    const defaultText = validateObjectQuery(
      {
        kind: "text",
        query: "acme",
        input: { kind: "start", objectTypeId: "SearchProfileCustomer" },
      },
      { ontology }
    )
    const explicitText = validateObjectQuery(
      {
        kind: "text",
        query: "acme",
        fields: ["name"],
        input: { kind: "start", objectTypeId: "TextNoDefault" },
      },
      { ontology }
    )
    const declaredVector = validateObjectQuery(
      {
        kind: "vector",
        vector: [0.1, 0.2, 0.3],
        profile: "content",
        k: 5,
        input: { kind: "start", objectTypeId: "Customer" },
      },
      { ontology }
    )
    const missingDefaultIssues = collectObjectQueryValidationIssues(
      {
        kind: "text",
        query: "acme",
        input: { kind: "start", objectTypeId: "TextNoDefault" },
      },
      { ontology }
    )
    const vectorProfileIssues = collectObjectQueryValidationIssues(
      {
        kind: "vector",
        profile: "unknown",
        vector: [1, 0, 0],
        k: 2,
        input: { kind: "start", objectTypeId: "SearchProfileCustomer" },
      },
      { ontology }
    )

    expect(defaultText.result.objectTypeIds).toEqual(["SearchProfileCustomer"])
    expect(defaultText.query.kind).toBe("text")
    if (defaultText.query.kind === "text") {
      expect(defaultText.query.fields).toBeUndefined()
      expect(defaultText.query.fieldsByObjectType).toEqual({
        SearchProfileCustomer: ["name", "notes"],
      })
    }
    expect(explicitText.result.objectTypeIds).toEqual(["TextNoDefault"])
    expect(declaredVector.result.objectTypeIds).toEqual(["Customer"])
    expect(missingDefaultIssues.map((issue) => issue.code)).toContain("missing_text_fields")
    expect(vectorProfileIssues.map((issue) => issue.code)).toContain("unknown_vector_profile")
  })
})

describe("object query explain", () => {
  test("formats a valid normalized query tree", () => {
    const explanation = explainObjectQuery(
      {
        kind: "traverse",
        direction: "outgoing",
        linkId: "orders",
        input: {
          kind: "text",
          query: "acme",
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      { ontology }
    )

    const formatted = formatObjectQueryExplanation(explanation)

    expect(explanation.valid).toBe(true)
    expect(explanation.result?.objectTypeIds).toEqual(["Order"])
    expect(formatted).toContain("ObjectQuery valid result=Order")
    expect(formatted).toContain("traverse outgoing orders")
    expect(formatted).toContain('text "acme"')
  })

  // An agent guessed property names (contractNumber, updatedAt) and failed one query in six.
  // Removal proof: drop knownProperties from the unknown_property issue; the names go missing.
  test("names what the caller discovers of a type when a query reads a property it lacks", () => {
    const Ledger = defineObjectType({
      id: "Ledger",
      name: "Ledger",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("title", "string"),
        ...Array.from({ length: 30 }, (_, index) => prop(`field${index}`, "string")),
      ],
    })
    const ontology = new OntologyRegistry({ sources: [Ledger] })
    const issue = (discovery?: OntologyRegistry) =>
      explainObjectQuery(
        {
          kind: "project",
          properties: ["updatedAt"],
          input: { kind: "start", objectTypeId: "Ledger" },
        },
        { ontology, ...(discovery === undefined ? {} : { discovery }) }
      ).issues.find((found) => found.code === "unknown_property")?.message

    expect(issue(ontology)).toStartWith(
      "Property 'updatedAt' does not exist on object type 'Ledger'; its properties are id, title, field0,"
    )
    expect(issue(ontology)).toEndWith("field22, and 7 more")

    // The registry holds types a caller may not view: without its discovery, nothing is named.
    expect(issue()).toBe("Property 'updatedAt' does not exist on object type 'Ledger'")
  })

  test("formats validation issues, honoring the configured refs bound", () => {
    const explanation = explainObjectQuery(
      {
        kind: "filter",
        predicate: { op: "eq", propertyId: "missing", value: "x" },
        input: { kind: "start", objectTypeId: "Customer" },
      },
      { ontology }
    )

    const formatted = formatObjectQueryExplanation(explanation)

    expect(explanation.valid).toBe(false)
    expect(formatted).toContain("ObjectQuery invalid")
    expect(formatted).toContain("Issues:")
    expect(formatted).toContain("[unknown_property]")

    const tooManyRefs = explainObjectQuery(
      {
        kind: "refs",
        refs: [
          { objectTypeId: "Customer", primaryId: "cust-1" },
          { objectTypeId: "Order", primaryId: "order-1" },
        ],
      },
      { ontology, maxRefs: 1 }
    )

    expect(tooManyRefs.valid).toBe(false)
    expect(tooManyRefs.issues).toContainEqual(
      expect.objectContaining({ path: "$.refs", code: "too_many_refs" })
    )
  })
})

describe("object query planner and executor", () => {
  test("resolves explicit refs through the bounded core source", async () => {
    const testStorage = createTestStorage()
    const { storage, calls } = countQueryCalls(disableRefsPushdown(testStorage.objects))
    await seedCustomerOrders(testStorage.fixture)

    const result = await executeObjectQuery(
      {
        projectId: "p1",
        query: {
          kind: "refs",
          refs: [
            { objectTypeId: "Order", primaryId: "order-2" },
            { objectTypeId: "Customer", primaryId: "missing" },
            { objectTypeId: "Customer", primaryId: "cust-1" },
          ],
        },
      },
      { ontology, storage }
    )

    expect(result.plan.mode).toBe("fallback")
    expect(calls.queryObjects).toBe(0)
    expect(result.objects.map((row) => `${row.objectTypeId}:${row.primaryId}`)).toEqual([
      "Customer:cust-1",
      "Order:order-2",
    ])
    expect(result.total).toBe(2)
  })

  test("queries and paginates physical links incident to an object set", async () => {
    const { objects: storage, fixture } = createTestStorage()
    await seedCustomerOrders(fixture)
    const query: ObjectQuery = {
      kind: "refs",
      refs: [
        { objectTypeId: "Customer", primaryId: "cust-1" },
        { objectTypeId: "Order", primaryId: "order-2" },
      ],
    }

    const first = await executeObjectQueryLinks(
      {
        projectId: "p1",
        query,
        direction: "both",
        includeObjects: true,
        pageSize: 1,
      },
      { ontology, storage }
    )
    expect(first.links).toHaveLength(1)
    expect(first.hasMore).toBe(true)
    expect(first.nextPageToken).toBeDefined()
    expect(first.objects.map((row) => `${row.objectTypeId}:${row.primaryId}`)).toEqual([
      "Customer:cust-1",
      "Order:order-2",
      "Order:order-1",
    ])

    const second = await executeObjectQueryLinks(
      {
        projectId: "p1",
        query,
        direction: "both",
        pageSize: 1,
        pageToken: first.nextPageToken,
      },
      { ontology, storage }
    )
    expect(second.links).toHaveLength(1)
    expect(second.links[0].targetId).toBe("order-2")
    expect(second.hasMore).toBe(false)
    expect(second.objects).toEqual([])

    await expect(
      executeObjectQueryLinks(
        {
          projectId: "p1",
          query,
          direction: "incoming",
          pageSize: 1,
          pageToken: first.nextPageToken,
        },
        { ontology, storage }
      )
    ).rejects.toMatchObject({ code: "invalid_link_page_token", path: "$.pageToken" })

    await expect(
      executeObjectQueryLinks(
        {
          projectId: "p1",
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "Customer", primaryId: "cust-2" }],
          },
          direction: "both",
          pageSize: 1,
          pageToken: first.nextPageToken,
        },
        { ontology, storage }
      )
    ).rejects.toMatchObject({ code: "invalid_link_page_token", path: "$.pageToken" })

    const outgoing = await executeObjectQueryLinks(
      { projectId: "p1", query, direction: "outgoing" },
      { ontology, storage }
    )
    expect(outgoing.links.map((link) => link.targetId)).toEqual(["order-1"])

    const overflowingStorage = new Proxy(storage, {
      get(target, property) {
        if (property === "queryObjects") {
          return async () => ({
            objects: Array.from({ length: 1_001 }, (_, index) => ({
              projectId: "p1",
              objectTypeId: "Customer",
              primaryId: `overflow-${index}`,
              properties: { id: `overflow-${index}` },
              createdAt: new Date(0),
              updatedAt: new Date(0),
              version: 1,
              lastCommitId: "overflow",
            })),
            hasMore: false,
          })
        }
        return Reflect.get(target, property, target)
      },
    })
    await expect(
      executeObjectQueryLinks(
        {
          projectId: "p1",
          query: { kind: "start", objectTypeId: "Customer" },
        },
        { ontology, storage: overflowingStorage }
      )
    ).rejects.toMatchObject({ code: "link_query_object_limit_exceeded", path: "$.query" })
  })

  test("rejects output shaping and non-root object pages in link selectors", async () => {
    const { objects: storage } = createTestStorage()

    await expect(
      executeObjectQueryLinks(
        {
          projectId: "p1",
          query: {
            kind: "filter",
            predicate: { op: "eq", propertyId: "status", value: "active" },
            input: {
              kind: "project",
              properties: ["id"],
              input: { kind: "start", objectTypeId: "Customer" },
            },
          },
        },
        { ontology, storage }
      )
    ).rejects.toMatchObject({
      code: "link_selector_output_shape_not_supported",
      path: "$.query.input",
    })

    await expect(
      executeObjectQueryLinks(
        {
          projectId: "p1",
          query: {
            kind: "filter",
            predicate: { op: "eq", propertyId: "status", value: "active" },
            input: {
              kind: "page",
              pageSize: 1,
              input: { kind: "start", objectTypeId: "Customer" },
            },
          },
        },
        { ontology, storage }
      )
    ).rejects.toMatchObject({
      code: "link_selector_page_must_be_root",
      path: "$.query.input",
    })
  })

  test("validates physical-link terminal scalars before storage", async () => {
    const { objects: storage } = createTestStorage()
    const query = { kind: "start" as const, objectTypeId: "Customer" }

    await expect(
      executeObjectQueryLinks(
        { projectId: "p1", query, linkId: 42 as unknown as string },
        { ontology, storage }
      )
    ).rejects.toMatchObject({ code: "invalid_link_id", path: "$.linkId" })
    await expect(
      executeObjectQueryLinks(
        { projectId: "p1", query, includeObjects: "yes" as unknown as boolean },
        { ontology, storage }
      )
    ).rejects.toMatchObject({
      code: "invalid_link_include_objects",
      path: "$.includeObjects",
    })
    await expect(
      executeObjectQueryLinks(
        { projectId: "p1", query, pageToken: 42 as unknown as string },
        { ontology, storage }
      )
    ).rejects.toMatchObject({ code: "invalid_link_page_token", path: "$.pageToken" })
  })

  test("hydrates delimiter-bearing endpoint identities without collisions", async () => {
    const { objects: storage, fixture } = createTestStorage()
    await fixture.seed({
      objects: [
        {
          ref: { objectTypeId: CollisionSource.id, primaryId: "source" },
          properties: { id: "source" },
        },
        {
          ref: { objectTypeId: CollisionLeft.id, primaryId: "B:C" },
          properties: { id: "B:C", name: "Left" },
        },
        {
          ref: { objectTypeId: CollisionRight.id, primaryId: "C" },
          properties: { id: "C", name: "Right" },
        },
      ],
      links: [
        {
          ref: {
            source: { objectTypeId: CollisionSource.id, primaryId: "source" },
            linkId: "related",
            target: { objectTypeId: CollisionLeft.id, primaryId: "B:C" },
          },
        },
        {
          ref: {
            source: { objectTypeId: CollisionSource.id, primaryId: "source" },
            linkId: "related",
            target: { objectTypeId: CollisionRight.id, primaryId: "C" },
          },
        },
      ],
    })

    const result = await executeObjectQueryLinks(
      {
        projectId: "p1",
        query: {
          kind: "refs",
          refs: [{ objectTypeId: CollisionSource.id, primaryId: "source" }],
        },
        direction: "outgoing",
        includeObjects: true,
      },
      { ontology, storage }
    )

    expect(result.objects.map((row) => row.properties.name).filter(Boolean)).toEqual([
      "Left",
      "Right",
    ])
  })

  test("filters and sorts decimals exactly beyond JS number precision", async () => {
    const { objects, fixture } = createTestStorage()
    await fixture.seed({
      objects: [
        ["small", decimal("0.00000000000000000002")],
        ["large-a", decimal("9007199254740992")],
        ["large-b", decimal("9007199254740993")],
      ].map(([primaryId, amount]) => ({
        ref: { objectTypeId: "Balance", primaryId },
        properties: { id: primaryId, amount },
      })),
    })

    const query: ObjectQuery = {
      kind: "limit",
      limit: 10,
      input: {
        kind: "sort",
        fields: [{ kind: "property", propertyId: "amount", direction: "asc" }],
        input: {
          kind: "filter",
          predicate: { op: "gt", propertyId: "amount", value: "9007199254740992" },
          input: { kind: "start", objectTypeId: "Balance" },
        },
      },
    }
    const result = await executeObjectQuery(
      { projectId: "p1", query },
      { ontology, storage: objects }
    )

    expect(result.objects.map((row) => row.primaryId)).toEqual(["large-b"])
  })

  test("plans scalar operations by declared capability, decimal included", () => {
    const decimalQuery = validateObjectQuery(
      {
        kind: "limit",
        limit: 10,
        input: {
          kind: "sort",
          fields: [{ kind: "property", propertyId: "amount" }],
          input: {
            kind: "filter",
            predicate: { op: "gt", propertyId: "amount", value: "1" },
            input: { kind: "start", objectTypeId: "Balance" },
          },
        },
      },
      { ontology }
    )
    const decimalPlan = planObjectQuery(decimalQuery.query, {
      capabilities: {
        queryObjects: true,
        nodes: { start: true, filter: true, sort: true, limit: true },
        predicateOps: { gt: true },
        sortKinds: { property: true },
      },
      hasQueryObjects: true,
      maxFallbackRows: 10,
    })

    expect(decimalPlan.mode).toBe("fallback")
    expect(decimalPlan.providerIssues.map((issue) => issue.code)).toEqual([
      "scalar_operation_not_supported",
      "scalar_operation_not_supported",
    ])

    const validated = validateObjectQuery(
      {
        kind: "limit",
        limit: 10,
        input: {
          kind: "sort",
          fields: [{ kind: "property", propertyId: "total" }],
          input: { kind: "start", objectTypeId: "Order" },
        },
      },
      { ontology }
    )
    expect(validated.query).toHaveProperty("input.fields[0].scalarKind", "double")

    const capabilities: ObjectQueryCapabilities = {
      queryObjects: true,
      nodes: { start: true, sort: true, limit: true },
      sortKinds: { property: true },
      scalarOperations: { double: { equality: true } },
    }
    const fallback = planObjectQuery(validated.query, {
      capabilities,
      hasQueryObjects: true,
      maxFallbackRows: 10,
    })
    expect(fallback.mode).toBe("fallback")
    expect(fallback.providerIssues).toContainEqual(
      expect.objectContaining({
        code: "scalar_operation_not_supported",
        message: "Provider does not support ordering for 'double' values",
      })
    )

    const pushdown = planObjectQuery(validated.query, {
      capabilities: {
        ...capabilities,
        scalarOperations: { double: { equality: true, ordering: true } },
      },
      hasQueryObjects: true,
    })
    expect(pushdown.mode).toBe("pushdown")
  })

  test("executes the same bounded query through provider pushdown or the bounded fallback", async () => {
    const testStorage = createTestStorage()
    const { storage, calls } = countQueryCalls(testStorage.objects)
    await seedCustomers(testStorage.fixture)

    const pushdown = await executeObjectQuery(
      { projectId: "p1", query: boundedCustomerQuery },
      { ontology, storage }
    )
    expect(pushdown.plan.mode).toBe("pushdown")
    expect(calls.queryObjects).toBe(1)

    const fallback = await executeObjectQuery(
      { projectId: "p1", query: boundedCustomerQuery },
      { ontology, storage: disableQueryObjects(testStorage.objects), maxFallbackRows: 10 }
    )
    expect(fallback.plan.mode).toBe("fallback")
    expect(fallback.plan.providerIssues.map((issue) => issue.code)).toContain(
      "query_objects_not_enabled"
    )

    for (const result of [pushdown, fallback]) {
      expect(result.objects.map((row) => row.primaryId)).toEqual(["cust-3", "cust-1"])
      expect(result.objects[0].properties).toEqual({ id: "cust-3", name: "Acme Co" })
    }
  })

  test("plans expand pushdown only with the capability and a resolved cardinality at every level", () => {
    const capabilities: ObjectQueryCapabilities = {
      queryObjects: true,
      nodes: { start: true, limit: true, expand: true },
    }
    const expand = (expansions: ObjectExpansion[]): ObjectQuery => ({
      kind: "expand",
      input: { kind: "limit", limit: 10, input: { kind: "start", objectTypeId: "Customer" } },
      expansions,
    })
    const plan = (query: ObjectQuery, planned = capabilities) =>
      planObjectQuery(query, { capabilities: planned, hasQueryObjects: true, maxFallbackRows: 10 })
    const resolved = expand([{ linkId: "orders", direction: "outgoing", cardinality: "many" }])

    expect(plan(resolved).mode).toBe("pushdown")

    // An unresolved cardinality (e.g. a polymorphic parent whose branches disagree), at the top
    // or on a nested hop, keeps the query on the bounded fallback.
    for (const unresolved of [
      expand([{ linkId: "orders", direction: "outgoing" }]),
      expand([
        {
          linkId: "orders",
          direction: "outgoing",
          cardinality: "many",
          expand: [{ linkId: "items", direction: "outgoing" }],
        },
      ]),
    ]) {
      const fallback = plan(unresolved)
      expect(fallback.mode).toBe("fallback")
      expect(fallback.providerIssues.map((issue) => issue.code)).toContain(
        "expand_cardinality_unresolved"
      )
    }

    const withoutExpand = plan(resolved, {
      queryObjects: true,
      nodes: { start: true, limit: true },
    })
    expect(withoutExpand.mode).toBe("fallback")
    expect(withoutExpand.providerIssues.map((issue) => issue.code)).toContain(
      "query_node_not_supported"
    )
  })

  test("sends count, exists, and facets to their own provider terminal without materializing rows", async () => {
    const testStorage = createTestStorage()
    const { storage, calls } = countQueryCalls(testStorage.objects)
    await seedCustomers(testStorage.fixture)
    const activeCustomers = (limit: number): ObjectQuery => ({
      kind: "limit",
      limit,
      input: {
        kind: "filter",
        predicate: { op: "eq", propertyId: "status", value: "active" },
        input: { kind: "start", objectTypeId: "Customer" },
      },
    })

    const counted = await countObjects(
      { projectId: "p1", query: activeCustomers(1) },
      { ontology, storage }
    )
    expect(counted.plan.mode).toBe("pushdown")
    expect(counted.count).toBe(2)

    const exists = await existsObjects(
      { projectId: "p1", query: activeCustomers(0) },
      { ontology, storage }
    )
    expect(exists.plan.mode).toBe("pushdown")
    expect(exists.exists).toBe(true)

    const faceted = await facetObjects(
      {
        projectId: "p1",
        query: activeCustomers(0),
        facets: [{ propertyId: "status", limit: 10 }],
      },
      { ontology, storage }
    )
    expect(faceted.plan.mode).toBe("pushdown")
    expect(faceted.facets).toEqual([
      { propertyId: "status", buckets: [{ value: "active", count: 2 }] },
    ])

    expect(calls).toEqual({ queryObjects: 0, countObjects: 1, existsObjects: 1, facetObjects: 1 })
  })

  test("rejects facet requests for properties not marked facetable", async () => {
    const { objects: storage } = createTestStorage()

    const error = await facetObjects(
      {
        projectId: "p1",
        query: { kind: "start", objectTypeId: "Customer" },
        facets: [{ propertyId: "email", limit: 10 }],
      },
      { ontology, storage }
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ObjectQueryValidationError)
    expect((error as ObjectQueryValidationError).issues.map((issue) => issue.code)).toContain(
      "property_not_facetable"
    )
  })

  test("bounds facet fan-out before consulting storage", async () => {
    const testStorage = createTestStorage()
    const { storage, calls } = countQueryCalls(testStorage.objects)

    await expect(
      facetObjects(
        {
          projectId: "p1",
          query: { kind: "start", objectTypeId: "Customer" },
          facets: Array.from({ length: MAX_OBJECT_READ_FACETS + 1 }, () => ({
            propertyId: "status",
            limit: 1,
          })),
        },
        { ontology, storage }
      )
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: "too_many_facets", path: "$.facets" })],
    })
    expect(calls.facetObjects).toBe(0)
    expect(calls.queryObjects).toBe(0)
    expect(calls.countObjects).toBe(0)
    expect(calls.existsObjects).toBe(0)
  })

  test("falls back safely when provider capabilities or limits fall short", () => {
    const limitedCapabilities: ObjectQueryCapabilities = {
      queryObjects: true,
      nodes: {
        start: true,
        filter: true,
        limit: true,
      },
      predicateOps: {
        eq: true,
      },
    }

    const plan = planObjectQuery(boundedCustomerQuery, {
      capabilities: limitedCapabilities,
      hasQueryObjects: true,
      maxFallbackRows: 10,
    })

    expect(plan.mode).toBe("fallback")
    expect(plan.fallbackIssues).toHaveLength(0)
    expect(plan.providerIssues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["query_node_not_supported", "sort_kind_not_supported"])
    )

    const limitedSizes: ObjectQueryCapabilities = {
      queryObjects: true,
      nodes: {
        start: true,
        limit: true,
        page: true,
      },
      limits: {
        maxLimit: 1,
        maxPageSize: 1,
      },
    }

    const limitPlan = planObjectQuery(
      {
        kind: "limit",
        limit: 2,
        input: { kind: "start", objectTypeId: "Customer" },
      },
      { capabilities: limitedSizes, hasQueryObjects: true, maxFallbackRows: 10 }
    )
    const pagePlan = planObjectQuery(
      {
        kind: "page",
        pageSize: 2,
        input: { kind: "start", objectTypeId: "Customer" },
      },
      { capabilities: limitedSizes, hasQueryObjects: true, maxFallbackRows: 10 }
    )

    expect(limitPlan.mode).toBe("fallback")
    expect(limitPlan.providerIssues.map((issue) => issue.code)).toContain(
      "provider_limit_too_large"
    )
    expect(pagePlan.mode).toBe("fallback")
    expect(pagePlan.providerIssues.map((issue) => issue.code)).toContain(
      "provider_page_size_too_large"
    )
  })

  test("keeps includeSubtypes fallback for providers without query pushdown", async () => {
    const BaseAsset = defineObjectType({
      id: "FallbackBaseAsset",
      name: "Fallback Base Asset",
      properties: [prop("id", "string", { required: true, primary: true })],
    })
    const LaptopAsset = defineObjectType({
      id: "FallbackLaptopAsset",
      name: "Fallback Laptop Asset",
      extends: BaseAsset,
      properties: [],
    })
    const subtypeOntology = new OntologyRegistry({ sources: [BaseAsset, LaptopAsset] })
    const { objects: storage, fixture } = createTestStorage(subtypeOntology)
    await fixture.seed({
      objects: [
        {
          ref: { objectTypeId: "FallbackBaseAsset", primaryId: "asset-1" },
          properties: { id: "asset-1" },
        },
        {
          ref: { objectTypeId: "FallbackLaptopAsset", primaryId: "laptop-1" },
          properties: { id: "laptop-1" },
        },
      ],
    })

    const result = await executeObjectQuery(
      {
        projectId: "p1",
        query: {
          kind: "limit",
          limit: 10,
          input: { kind: "start", objectTypeId: "FallbackBaseAsset", includeSubtypes: true },
        },
      },
      { ontology: subtypeOntology, storage: disableQueryObjects(storage), maxFallbackRows: 10 }
    )

    expect(result.plan.mode).toBe("fallback")
    expect(new Set(result.objects.map((row) => row.primaryId))).toEqual(
      new Set(["asset-1", "laptop-1"])
    )
  })

  test("rejects fallback without an explicit result bound or past the bounded scan cap", async () => {
    const { objects, fixture } = createTestStorage()
    await seedCustomers(fixture)
    const storage = disableQueryObjects(objects)

    const unbounded = await executeObjectQuery(
      {
        projectId: "p1",
        query: {
          kind: "filter",
          predicate: { op: "eq", propertyId: "status", value: "active" },
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      { ontology, storage, maxFallbackRows: 10 }
    ).catch((caught: unknown) => caught)
    expect(unbounded).toBeInstanceOf(ObjectQueryPlanningError)
    expect((unbounded as ObjectQueryPlanningError).issues.map((issue) => issue.code)).toContain(
      "fallback_requires_bound"
    )

    const overScan = await executeObjectQuery(
      {
        projectId: "p1",
        query: { kind: "limit", limit: 1, input: { kind: "start", objectTypeId: "Customer" } },
      },
      { ontology, storage, maxFallbackRows: 2 }
    ).catch((caught: unknown) => caught)
    expect(overScan).toBeInstanceOf(ObjectQueryExecutionError)
    expect((overScan as ObjectQueryExecutionError).code).toBe("fallback_row_limit_exceeded")
  })

  test("rejects fallback when policy is disabled or relevance sorting is required", () => {
    const disabled = planObjectQuery(boundedCustomerQuery, {
      capabilities: { queryObjects: false },
      hasQueryObjects: false,
      allowFallback: false,
    })
    const relevance = planObjectQuery(
      {
        kind: "limit",
        limit: 5,
        input: {
          kind: "sort",
          fields: [{ kind: "relevance" }],
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      {
        capabilities: { queryObjects: false },
        hasQueryObjects: false,
        maxFallbackRows: 10,
      }
    )

    expect(disabled.mode).toBe("rejected")
    expect(disabled.fallbackIssues.map((issue) => issue.code)).toContain("fallback_disabled")
    expect(relevance.mode).toBe("rejected")
    expect(relevance.fallbackIssues.map((issue) => issue.code)).toContain(
      "fallback_sort_kind_not_supported"
    )
  })

  test("rejects fallback for search, traversal, and set nodes", async () => {
    const unsupportedQueries: readonly ObjectQuery[] = [
      {
        kind: "limit",
        limit: 5,
        input: {
          kind: "text",
          query: "acme",
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      {
        kind: "limit",
        limit: 5,
        input: {
          kind: "vector",
          profile: "content",
          vector: [1, 0, 0],
          k: 2,
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      {
        kind: "limit",
        limit: 5,
        input: {
          kind: "traverse",
          direction: "outgoing",
          linkId: "orders",
          input: { kind: "start", objectTypeId: "Customer" },
        },
      },
      {
        kind: "limit",
        limit: 5,
        input: {
          kind: "set",
          op: "union",
          inputs: [
            { kind: "start", objectTypeId: "Customer" },
            { kind: "start", objectTypeId: "Customer" },
          ],
        },
      },
    ]

    const storage = disableQueryObjects(createTestStorage().objects)
    for (const query of unsupportedQueries) {
      const error = await executeObjectQuery(
        { projectId: "p1", query },
        { ontology, storage, maxFallbackRows: 10 }
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ObjectQueryPlanningError)
      expect((error as ObjectQueryPlanningError).issues.map((issue) => issue.code)).toContain(
        "fallback_node_not_supported"
      )
    }
  })
})
