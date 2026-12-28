import { describe, expect, test } from "bun:test"
import {
  filterHasValue,
  getOperatorsForProperty,
  getQuickFilterValues,
  isFacetProperty,
  isFilterableProperty,
  isSortableProperty,
  parseValueForSchema,
  type QueryProperty,
} from "../src/pages/console/ontology/lib/object-query"

function property(
  schema: unknown,
  capabilities: Partial<QueryProperty["capabilities"]>
): QueryProperty {
  return {
    id: "value",
    name: "Value",
    schema,
    capabilities: { operators: [], sortable: false, facet: false, text: false, ...capabilities },
  }
}

describe("object query properties", () => {
  // The schema plays no part: a value type's operators come from its capabilities too.
  test.each([
    [
      "string",
      ["eq", "neq", "lt", "lte", "gt", "gte", "in", "contains", "exists"],
      ["eq", "neq", "lt", "lte", "gt", "gte", "contains", "exists", "missing"],
    ],
    ["boolean", ["eq", "neq", "in", "exists"], ["eq", "neq", "exists", "missing"]],
    [{ type: "array", items: "string" }, ["contains"], ["contains"]],
    [
      { type: "valueTypeRef", valueTypeId: "reading" },
      ["eq", "neq", "lt", "lte", "gt", "gte", "in", "exists"],
      ["eq", "neq", "lt", "lte", "gt", "gte", "exists", "missing"],
    ],
  ] as const)(
    "of schema %o offer the resolved operators, in display order",
    (schema, operators, expected) => {
      expect(getOperatorsForProperty(property(schema, { operators: [...operators] }))).toEqual([
        ...expected,
      ])
    }
  )

  test("filter, sort and facet as the server reports, and hide what it reports no capability for", () => {
    const reading = property(
      { type: "valueTypeRef", valueTypeId: "reading" },
      { operators: ["eq"], sortable: true, facet: true }
    )
    expect(isFilterableProperty(reading)).toBe(true)
    expect(isSortableProperty(reading)).toBe(true)
    expect(isFacetProperty(reading)).toBe(true)

    const document = property("fileRef", {})
    expect(getOperatorsForProperty(document)).toEqual([])
    expect(isFilterableProperty(document)).toBe(false)
    expect(isSortableProperty(document)).toBe(false)
    expect(isFacetProperty(document)).toBe(false)
  })
})

describe("filters on groups", () => {
  // As SQLite's facets return a reference: its fields in another order than one built here.
  const support = { id: "support", type: "group" }
  const team = property("groupRef", { operators: ["eq", "neq"], facet: true })
  const groups = [{ id: "field" }, { id: "support", label: "Customer support" }]

  test("offer every group by its label, with the objects each has", () => {
    const facets = [{ propertyId: team.id, buckets: [{ value: support, count: 2 }] }]

    expect(getQuickFilterValues(team, team.schema, facets, groups)).toEqual([
      { value: { type: "group", id: "field" }, label: "field", count: undefined },
      { value: { type: "group", id: "support" }, label: "Customer support", count: 2 },
    ])
  })

  test("offer a group the code removed too, while objects still name it", () => {
    const retired = { value: { type: "group", id: "retired" }, count: 1 }
    const facets = [{ propertyId: team.id, buckets: [{ value: support, count: 2 }, retired] }]

    expect(getQuickFilterValues(team, team.schema, facets, groups).at(-1)).toEqual({
      ...retired,
      label: "retired",
    })
  })

  // Reproduce: compare with `Object.is` alone in sameValue; an applied filter is suggested again.
  test("know the one already applied, and read a typed id as a reference", () => {
    const value = { type: "group", id: "support" }
    const applied = [{ id: "f1", propertyId: team.id, operator: "eq", value }] as const

    expect(filterHasValue(applied, team.id, support)).toBe(true)
    expect(filterHasValue(applied, team.id, { id: "field", type: "group" })).toBe(false)
    expect(parseValueForSchema("groupRef", " support ")).toEqual({ ok: true, value })
  })
})
