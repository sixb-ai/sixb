import { describe, expect, test } from "bun:test"
import type { ListObjectsResponse, ListObjectTypesResponse } from "../src/generated/types.gen"
import { toObjectSummary } from "../src/models"

type ObjectListItem = ListObjectsResponse["objects"][number]
type ObjectTypeDefinition = ListObjectTypesResponse[number]

const object: ObjectListItem = {
  primaryId: "quote-1",
  objectTypeId: "Quote",
  properties: { name: "Quote 1" },
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
}

const objectType: ObjectTypeDefinition = {
  id: "Quote",
  name: "Quote",
  properties: [],
  links: [],
  actions: [
    {
      id: "updateCategory",
      name: "updateCategory",
      params: [
        {
          id: "category",
          name: "category",
          schema: { type: "enum", valueType: "string", values: ["general_services"] },
          required: false,
          nullable: true,
        },
        {
          id: "amount",
          name: "amount",
          schema: "decimal",
          required: true,
          nullable: false,
        },
        {
          id: "owner",
          name: "owner",
          schema: "userRef",
          required: false,
          nullable: false,
        },
        {
          id: "team",
          name: "team",
          schema: "groupRef",
          required: false,
          nullable: false,
        },
        {
          id: "sharedWith",
          name: "sharedWith",
          schema: { type: "array", items: "groupRef" },
          required: false,
          nullable: false,
        },
        {
          id: "kickoffDoc",
          name: "kickoffDoc",
          schema: "artifactRef",
          required: false,
          nullable: false,
        },
      ],
    },
  ],
}

describe("client object models", () => {
  test("maps action parameter types and preserves nullable metadata", () => {
    const params = toObjectSummary(object, objectType).actions.updateCategory?.params

    expect(params?.category).toMatchObject({ required: false, nullable: true })
    expect(params?.amount).toMatchObject({ type: "string", required: true })
    // User, group and artifact references stay distinct from strings.
    expect(params?.owner?.type).toBe("userRef")
    expect(params?.team?.type).toBe("groupRef")
    expect(params?.sharedWith?.type).toBe("groupRefs")
    expect(params?.kickoffDoc?.type).toBe("artifactRef")
  })

  // Regression proof: drop the title property from toObjectSummary and the deal reads as its id.
  test("names an object by its type's title property, then `name`, then its primary id", () => {
    const deal = { ...object, primaryId: "D-1", properties: { title: "Staff kitchens", name: "x" } }
    const titled = { ...objectType, search: { title: "title" } }
    expect(toObjectSummary(deal, titled).name).toBe("Staff kitchens")
    expect(toObjectSummary(deal, objectType).name).toBe("x")
    expect(toObjectSummary({ ...deal, properties: {} }, titled).name).toBe("D-1")
  })
})
