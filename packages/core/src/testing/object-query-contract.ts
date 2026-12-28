import { describe, expect, test } from "bun:test"
import type { JsonValue } from "../json"
import {
  countObjects,
  executeObjectQuery,
  executeObjectQueryLinks,
  existsObjects,
  facetObjects,
  type ObjectQuery,
  ObjectQueryPlanningError,
  type ObjectQueryPredicate,
  planObjectQuery,
  validateObjectQuery,
} from "../objects/query"
import { defineObjectType, link, OntologyRegistry, prop, ref, stringEnum } from "../ontology"
import { type GroupRef, groupRef } from "../ontology/group-ref"
import { defineGroup, SecurityRegistry } from "../security"
import type { ObjectStorage, QueryObjectsResult } from "../storage/objects"
import type { Storage } from "../storage/types"
import {
  createMaterializerTestFixture,
  type MaterializerFixtureLink,
  type MaterializerFixtureObject,
  type MaterializerTestFixture,
} from "./materializer-fixture"
import { createStoredArtifact } from "./stored-artifacts"

export interface ObjectQueryProviderContractSuiteOptions<TStorage extends Storage> {
  /** Factory that produces a fresh complete storage instance for each test case. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  /** Optional cleanup invoked after every test case. */
  readonly teardown?: (storage: TStorage) => void | Promise<void>
}

const projectId = "object-query-contract"

const Device = defineObjectType({
  id: "ContractDevice",
  name: "Contract Device",
  properties: [
    prop("id", "string", {
      required: true,
      primary: true,
      query: { searchable: true, filterable: true, exact: true, sortable: true },
    }),
    prop("name", "string", {
      query: { searchable: true, text: true, filterable: true, exact: true, sortable: true },
    }),
  ],
  search: { defaultText: ["name"] },
})

const Room = defineObjectType({
  id: "ContractRoom",
  name: "Contract Room",
  properties: [
    prop("id", "string", {
      required: true,
      primary: true,
      query: { searchable: true, filterable: true, exact: true, sortable: true },
    }),
    prop("name", "string", {
      query: { searchable: true, text: true, filterable: true, exact: true, sortable: true },
    }),
    prop("description", "string", {
      query: { searchable: true, text: true },
    }),
    prop("floor", "string", {
      nullable: true,
      query: { searchable: true, filterable: true, exact: true, sortable: true },
    }),
    prop("capacity", "double", {
      query: { searchable: true, filterable: true, sortable: true },
    }),
    prop("occupied", "boolean", {
      query: { searchable: true, filterable: true, exact: true, facet: true },
    }),
    prop("status", stringEnum(["active", "paused"]), {
      query: { searchable: true, filterable: true, exact: true, facet: true },
    }),
    prop(
      "tags",
      { type: "array", items: "string" },
      { query: { searchable: true, filterable: true } }
    ),
    prop(
      "metadata",
      { type: "map", keySchema: "string", valueSchema: "string" },
      { query: { searchable: true, filterable: true } }
    ),
    prop("embedding", { type: "array", items: "double" }, { query: { searchable: true } }),
  ],
  links: [link("hasDevice", Device)],
  search: {
    defaultText: ["name", "description"],
  },
})

const Zone = defineObjectType({
  id: "ContractZone",
  name: "Contract Zone",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [link("hasDevice", Device)],
})

const Asset = defineObjectType({
  id: "ContractAsset",
  name: "Contract Asset",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const LaptopAsset = defineObjectType({
  id: "ContractLaptopAsset",
  name: "Contract Laptop Asset",
  extends: Asset,
  properties: [],
})

const DefaultTextBase = defineObjectType({
  id: "ContractDefaultTextBase",
  name: "Contract Default Text Base",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { query: { searchable: true, text: true } }),
    prop("alias", "string"),
  ],
  search: { defaultText: ["name"] },
})

const DefaultTextChild = defineObjectType({
  id: "ContractDefaultTextChild",
  name: "Contract Default Text Child",
  extends: DefaultTextBase,
  properties: [prop("alias", "string", { query: { searchable: true, text: true } })],
  search: { defaultText: ["alias"] },
})

const Task = defineObjectType({
  id: "ContractTask",
  name: "Contract Task",
  properties: [
    prop("id", "string", {
      required: true,
      primary: true,
      query: { searchable: true, sortable: true },
    }),
    prop("assignee", ref.user(), {
      nullable: true,
      query: { searchable: true, filterable: true, facet: true },
    }),
    prop(
      "reviewers",
      { type: "array", items: ref.user() },
      { query: { searchable: true, filterable: true } }
    ),
    prop("team", ref.group(), {
      nullable: true,
      query: { searchable: true, filterable: true, facet: true },
    }),
    prop(
      "sharedWith",
      { type: "array", items: ref.group() },
      { query: { searchable: true, filterable: true } }
    ),
  ],
})

const Meeting = defineObjectType({
  id: "ContractMeeting",
  name: "Contract Meeting",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("startsAt", "timestamp", { query: { searchable: true, filterable: true } }),
    prop("day", "date", { query: { searchable: true, filterable: true } }),
    prop(
      "reminders",
      { type: "array", items: "timestamp" },
      { query: { searchable: true, filterable: true } }
    ),
  ],
})

const Label = defineObjectType({
  id: "ContractLabel",
  name: "Contract Label",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("code", "string", {
      nullable: true,
      query: { searchable: true, filterable: true, exact: true, sortable: true },
    }),
  ],
})

const Briefing = defineObjectType({
  id: "ContractBriefing",
  name: "Contract Briefing",
  properties: [
    prop("id", "string", {
      required: true,
      primary: true,
      query: { searchable: true, sortable: true },
    }),
    prop("brief", ref.artifact(), {
      nullable: true,
      query: { searchable: true, filterable: true },
    }),
    prop(
      "attachments",
      { type: "array", items: ref.artifact() },
      { query: { searchable: true, filterable: true } }
    ),
  ],
})

export const objectQueryContractOntology = new OntologyRegistry({
  sources: [
    Room,
    Device,
    Zone,
    Asset,
    LaptopAsset,
    DefaultTextBase,
    DefaultTextChild,
    Task,
    Meeting,
    Label,
    Briefing,
  ],
})

// Ascending code-point order: what SQLite's BINARY and PostgreSQL's "C" collation compare.
// Any linguistic collation reorders case and accents; UTF-16 code units put the emoji
// (a surrogate pair) before the fullwidth letter.
const codePointOrder = ["", "B", "a", "b", "z", "Á", "á", "é", "Ａ", "😀"]

/**
 * Runs the shared object-query provider contract against any ObjectStorage.
 *
 * The contract defines the portable V1 query surface: capability declarations,
 * validation/normalization handoff, provider pushdown, bounded fallback,
 * canonical reference sets, traversal, set operations, pagination, search profile defaults, and stable
 * structured rejections for features outside a provider's capability map.
 */
export function runObjectQueryProviderContractSuite<TStorage extends Storage>(
  label: string,
  options: ObjectQueryProviderContractSuiteOptions<TStorage>
): void {
  const withStorage = async (
    body: (context: {
      readonly storage: TStorage
      readonly objects: TStorage["objects"]
      readonly fixture: MaterializerTestFixture
    }) => Promise<void>
  ): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body({
        storage,
        objects: storage.objects,
        fixture: createMaterializerTestFixture({
          projectId,
          ontology: objectQueryContractOntology,
          storage,
          groups: new SecurityRegistry({
            groups: ["support", "field"].map((id) => defineGroup(id)),
          }),
        }),
      })
    } finally {
      await options.teardown?.(storage)
    }
  }

  describe(label, () => {
    test("declares the portable V1 query capability surface", async () => {
      await withStorage(async ({ objects: storage }) => {
        const capabilities = storage.queryCapabilities()

        expect(capabilities.queryObjects).toBe(true)
        expect(capabilities.countObjects).toBe(true)
        expect(capabilities.existsObjects).toBe(true)
        expect(capabilities.facetObjects).toBe(true)
        for (const node of [
          "start",
          "filter",
          "text",
          "sort",
          "limit",
          "page",
          "traverse",
          "set",
          "project",
        ] as const) {
          expect(capabilities.nodes?.[node]).toBe(true)
        }
        for (const op of [
          "and",
          "or",
          "not",
          "eq",
          "neq",
          "lt",
          "lte",
          "gt",
          "gte",
          "in",
          "exists",
          "contains",
          "constant",
        ] as const) {
          expect(capabilities.predicateOps?.[op]).toBe(true)
        }
        expect(capabilities.sortKinds?.property).toBe(true)
        expect(capabilities.traversalDirections?.outgoing).toBe(true)
        expect(capabilities.traversalDirections?.incoming).toBe(true)
        expect(capabilities.setOps?.union).toBe(true)
        expect(capabilities.setOps?.intersect).toBe(true)
        expect(capabilities.setOps?.subtract).toBe(true)
      })
    })

    test("pushes down scalar predicates, boolean groups, sorting, limits, and projections", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "project",
              properties: ["id", "name", "capacity"],
              input: {
                kind: "limit",
                limit: 2,
                input: {
                  kind: "sort",
                  fields: [{ kind: "property", propertyId: "capacity", direction: "desc" }],
                  input: {
                    kind: "filter",
                    predicate: {
                      op: "and",
                      items: [
                        { op: "eq", propertyId: "status", value: "active" },
                        { op: "neq", propertyId: "name", value: "Gamma Huddle" },
                        { op: "gte", propertyId: "capacity", value: 10 },
                        { op: "lte", propertyId: "capacity", value: 30 },
                        { op: "in", propertyId: "floor", values: ["2"] },
                        { op: "contains", propertyId: "tags", value: "lab" },
                        {
                          op: "or",
                          items: [
                            { op: "contains", propertyId: "name", value: "Alpha" },
                            { op: "contains", propertyId: "metadata", value: "wing" },
                          ],
                        },
                        { op: "not", item: { op: "eq", propertyId: "id", value: "missing" } },
                      ],
                    },
                    input: { kind: "start", objectTypeId: Room.id },
                  },
                },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(result.plan.mode).toBe("pushdown")
        expect(ids(result)).toEqual(["room-beta", "room-alpha"])
        expect(result.objects[0]?.properties).toEqual({
          id: "room-beta",
          name: "Beta Lab",
          capacity: 30,
        })
        expect(result.total).toBe(2)
        expect(result.hasMore).toBe(false)
      })
    })

    test("queries opaque ids through canonical exact refs", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        const issue297 = "github:issue:sixb-ai/sixb#297"
        const issue298 = "github:issue:sixb-ai/sixb#298"
        await fixture.seed({
          objects: [
            objectSeed(Asset.id, issue297, { id: issue297 }),
            objectSeed(Asset.id, issue298, { id: issue298 }),
          ],
        })

        const refs = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "refs",
              refs: [
                { objectTypeId: Asset.id, primaryId: issue298 },
                { objectTypeId: Asset.id, primaryId: issue297 },
              ],
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        // The JSON query body preserves URL-reserved characters without encoding.
        expect(refs.plan.mode).toBe(
          storage.queryCapabilities().nodes?.refs === true ? "pushdown" : "fallback"
        )
        expect(ids(refs)).toEqual([issue297, issue298])
      })
    })

    test("executes canonical heterogeneous refs with pagination and projection", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const refs: Extract<ObjectQuery, { kind: "refs" }>["refs"] = [
          { objectTypeId: Device.id, primaryId: "device-sensor" },
          { objectTypeId: Room.id, primaryId: "room-gamma" },
          { objectTypeId: Room.id, primaryId: "missing" },
          { objectTypeId: Room.id, primaryId: "room-alpha" },
        ]
        const first = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "project",
              properties: ["id"],
              input: { kind: "page", pageSize: 2, input: { kind: "refs", refs } },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const second = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "project",
              properties: ["id"],
              input: {
                kind: "page",
                pageSize: 2,
                pageToken: first.nextPageToken,
                input: { kind: "refs", refs },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const count = await countObjects(
          { projectId, query: { kind: "refs", refs } },
          { ontology: objectQueryContractOntology, storage }
        )

        const expectedMode =
          storage.queryCapabilities().nodes?.refs === true ? "pushdown" : "fallback"
        expect(first.plan.mode).toBe(expectedMode)
        expect(ids(first)).toEqual(["device-sensor", "room-alpha"])
        expect(first.objects.map((row) => row.properties)).toEqual([
          { id: "device-sensor" },
          { id: "room-alpha" },
        ])
        expect(first.total).toBe(3)
        expect(first.hasMore).toBe(true)
        expect(first.nextPageToken).toBeTruthy()
        expect(second.plan.mode).toBe(expectedMode)
        expect(ids(second)).toEqual(["room-gamma"])
        expect(second.hasMore).toBe(false)
        expect(count.plan.mode).toBe(expectedMode)
        expect(count.count).toBe(3)
      })
    })

    test("composes refs with traversal in provider pushdown", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        if (storage.queryCapabilities().nodes?.refs !== true) return
        await seedObjectQueryContractData(fixture)

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "traverse",
              direction: "outgoing",
              linkId: "hasDevice",
              input: {
                kind: "refs",
                refs: [{ objectTypeId: Room.id, primaryId: "room-alpha" }],
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(result.plan.mode).toBe("pushdown")
        expect(ids(result)).toEqual(["device-projector"])
      })
    })

    test("queries and paginates incident links over a provider-backed object set", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)
        const query: ObjectQuery = {
          kind: "refs",
          refs: [{ objectTypeId: Device.id, primaryId: "device-projector" }],
        }

        const first = await executeObjectQueryLinks(
          {
            projectId,
            query,
            direction: "incoming",
            includeObjects: true,
            pageSize: 1,
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const second = await executeObjectQueryLinks(
          {
            projectId,
            query,
            direction: "incoming",
            includeObjects: true,
            pageSize: 1,
            pageToken: first.nextPageToken,
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(first.links).toEqual([
          expect.objectContaining({
            sourceTypeId: Room.id,
            sourceId: "room-alpha",
            linkId: "hasDevice",
            targetTypeId: Device.id,
            targetId: "device-projector",
          }),
        ])
        expect(first.objects.map((row) => row.primaryId)).toEqual([
          "device-projector",
          "room-alpha",
        ])
        expect(first.hasMore).toBe(true)
        expect(first.nextPageToken).toBeTruthy()
        expect(second.links).toEqual([
          expect.objectContaining({
            sourceTypeId: Zone.id,
            sourceId: "zone-one",
            linkId: "hasDevice",
            targetTypeId: Device.id,
            targetId: "device-projector",
          }),
        ])
        expect(second.objects.map((row) => row.primaryId)).toEqual(["device-projector", "zone-one"])
        expect(second.hasMore).toBe(false)
      })
    })

    test("does not admit a provider page probe into the link selector", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const result = await executeObjectQueryLinks(
          {
            projectId,
            query: {
              kind: "page",
              pageSize: 1,
              input: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id", direction: "asc" }],
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
            direction: "outgoing",
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(result.links).toEqual([
          expect.objectContaining({ sourceId: "room-alpha", targetId: "device-projector" }),
        ])
      })
    })

    test("matches null, missing, neq, in, and not predicate semantics", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const nullable = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "id", direction: "asc" }],
              input: {
                kind: "filter",
                predicate: {
                  op: "or",
                  items: [
                    { op: "eq", propertyId: "floor", value: null },
                    { op: "exists", propertyId: "floor", value: false },
                  ],
                },
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const notTwoOrNull = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "id", direction: "asc" }],
              input: {
                kind: "filter",
                predicate: {
                  op: "and",
                  items: [
                    { op: "neq", propertyId: "floor", value: "2" },
                    { op: "in", propertyId: "floor", values: ["1", null] },
                  ],
                },
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const notNullFloor = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "id", direction: "asc" }],
              input: {
                kind: "filter",
                predicate: { op: "neq", propertyId: "floor", value: null },
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const notFloorTwo = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "id", direction: "asc" }],
              input: {
                kind: "filter",
                predicate: { op: "not", item: { op: "eq", propertyId: "floor", value: "2" } },
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(ids(nullable)).toEqual(["room-missing-floor", "room-null-floor"])
        expect(ids(notTwoOrNull)).toEqual(["room-gamma", "room-null-floor"])
        expect(ids(notNullFloor)).toEqual([
          "room-alpha",
          "room-beta",
          "room-gamma",
          "room-missing-floor",
        ])
        expect(ids(notFloorTwo)).toEqual(["room-gamma", "room-missing-floor", "room-null-floor"])
      })
    })

    test("orders and compares strings by code point, whatever the database collation", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedLabels(fixture)

        const run = (query: ObjectQuery) =>
          executeObjectQuery(
            { projectId, query },
            { ontology: objectQueryContractOntology, storage }
          )
        const start: ObjectQuery = { kind: "start", objectTypeId: Label.id }
        const byCode = (direction: "asc" | "desc", input: ObjectQuery = start): ObjectQuery => ({
          kind: "sort",
          fields: [{ kind: "property", propertyId: "code", direction }],
          input,
        })
        const where = (predicate: ObjectQueryPredicate) =>
          run(byCode("asc", { kind: "filter", predicate, input: start }))

        const ascending = await run(byCode("asc"))
        const descending = await run(byCode("desc"))

        expect(ascending.plan.mode).toBe("pushdown")
        expect(codes(ascending)).toEqual([...codePointOrder, null])
        expect(codes(descending)).toEqual([...[...codePointOrder].reverse(), null])

        // A page token resumes in the order that produced it.
        const paged: unknown[] = []
        let pageToken: string | undefined
        do {
          const page = await run({ kind: "page", pageSize: 3, pageToken, input: byCode("asc") })
          paged.push(...codes(page))
          pageToken = page.nextPageToken
        } while (pageToken)

        expect(paged).toEqual([...codePointOrder, null])

        const range = await where({
          op: "and",
          items: [
            { op: "gte", propertyId: "code", value: "a" },
            { op: "lt", propertyId: "code", value: "é" },
          ],
        })

        expect(codes(range)).toEqual(["a", "b", "z", "Á", "á"])
        expect(codes(await where({ op: "gt", propertyId: "code", value: "" }))).toEqual(
          codePointOrder.slice(1)
        )
        expect(codes(await where({ op: "lte", propertyId: "code", value: "B" }))).toEqual(["", "B"])
        expect(codes(await where({ op: "gt", propertyId: "code", value: "Ａ" }))).toEqual(["😀"])
      })
    })

    // A guard on the tie order: break ties in identity order whatever the direction, and each
    // descending list below stops being the ascending one backwards.
    test("lists a descending sort as the ascending one backwards, ties included", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        const labelCodes = ["b", null, "a", "b", "a", null, "b"]
        const deviceNames = ["dimmer", "sensor", "dimmer", "sensor"]
        await fixture.seed({
          objects: [
            ...labelCodes.map((code, index) =>
              objectSeed(Label.id, `tie-${index}`, { id: `tie-${index}`, code })
            ),
            objectSeed(Room.id, "room-ties", { id: "room-ties" }),
            ...deviceNames.map((name, index) =>
              objectSeed(Device.id, `device-tie-${index}`, { id: `device-tie-${index}`, name })
            ),
          ],
          links: deviceNames.map((_, index) =>
            linkSeed(Room.id, "room-ties", "hasDevice", Device.id, `device-tie-${index}`)
          ),
        })

        const run = (query: ObjectQuery) =>
          executeObjectQuery(
            { projectId, query },
            { ontology: objectQueryContractOntology, storage }
          )
        const byCode = (direction: "asc" | "desc"): ObjectQuery => ({
          kind: "sort",
          fields: [{ kind: "property", propertyId: "code", direction }],
          input: { kind: "start", objectTypeId: Label.id },
        })

        const ascending = ids(await run(byCode("asc")))
        const descending = ids(await run(byCode("desc")))

        // Null values sort last in both directions, so each part is reversed on its own.
        const valued = ascending.slice(0, 5)
        const nulls = ascending.slice(5)
        expect(descending).toEqual([...valued.reverse(), ...nulls.reverse()])

        const paged: string[] = []
        let pageToken: string | undefined
        do {
          const page = await run({ kind: "page", pageSize: 2, pageToken, input: byCode("desc") })
          paged.push(...ids(page))
          pageToken = page.nextPageToken
        } while (pageToken)

        expect(paged).toEqual(descending)

        // A parent's linked objects tie the same way.
        const devices = async (direction: "asc" | "desc") => {
          const result = await run({
            kind: "expand",
            expansions: [
              {
                linkId: "hasDevice",
                direction: "outgoing",
                limit: deviceNames.length,
                orderBy: [{ kind: "property", propertyId: "name", direction }],
              },
            ],
            input: { kind: "limit", limit: 10, input: { kind: "start", objectTypeId: Room.id } },
          })
          const room = result.objects.find((row) => row.primaryId === "room-ties")
          const linked = room?.links?.hasDevice
          return Array.isArray(linked) ? linked.map((row) => row.primaryId) : []
        }

        const ascendingDevices = await devices("asc")
        expect(ascendingDevices).toHaveLength(deviceNames.length)
        expect(await devices("desc")).toEqual([...ascendingDevices].reverse())
      })
    })

    test("keeps page tokens stable when projection hides sorted cursor fields", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const input: ObjectQuery = {
          kind: "sort",
          fields: [{ kind: "property", propertyId: "capacity", direction: "desc" }],
          input: {
            kind: "filter",
            predicate: { op: "exists", propertyId: "capacity", value: true },
            input: { kind: "start", objectTypeId: Room.id },
          },
        }
        const page1 = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "project",
              properties: ["id"],
              input: { kind: "page", pageSize: 2, input },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const page2 = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "project",
              properties: ["id"],
              input: { kind: "page", pageSize: 2, pageToken: page1.nextPageToken, input },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(page1.plan.mode).toBe("pushdown")
        expect(ids(page1)).toEqual(["room-beta", "room-gamma"])
        expect(page1.objects.map((row) => row.properties)).toEqual([
          { id: "room-beta" },
          { id: "room-gamma" },
        ])
        expect(page1.hasMore).toBe(true)
        expect(page1.nextPageToken).toBeTruthy()
        expect(ids(page2)).toEqual(["room-alpha"])
      })
    })

    test("omits totals when requested without losing hasMore", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const limited = await executeObjectQuery(
          {
            projectId,
            includeTotal: false,
            query: { kind: "limit", limit: 2, input: { kind: "start", objectTypeId: Room.id } },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const page = await executeObjectQuery(
          {
            projectId,
            includeTotal: false,
            query: { kind: "page", pageSize: 2, input: { kind: "start", objectTypeId: Room.id } },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const sortedLimited = await executeObjectQuery(
          {
            projectId,
            includeTotal: false,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "capacity", direction: "desc" }],
              input: { kind: "limit", limit: 2, input: { kind: "start", objectTypeId: Room.id } },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(limited.plan.mode).toBe("pushdown")
        expect(ids(limited)).toEqual(["room-alpha", "room-beta"])
        expect(limited.total).toBeUndefined()
        expect(limited.hasMore).toBe(true)
        expect(ids(page)).toEqual(["room-alpha", "room-beta"])
        expect(page.total).toBeUndefined()
        expect(page.hasMore).toBe(true)
        expect(page.nextPageToken).toBeTruthy()
        expect(ids(sortedLimited)).toEqual(["room-beta", "room-alpha"])
        expect(sortedLimited.total).toBeUndefined()
        expect(sortedLimited.hasMore).toBe(true)
      })
    })

    test("counts and checks existence without returning rows or applying outer row shaping", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)
        const context = { ontology: objectQueryContractOntology, storage }
        const active: ObjectQuery = {
          kind: "filter",
          predicate: { op: "eq", propertyId: "status", value: "active" },
          input: { kind: "start", objectTypeId: Room.id },
        }
        const missing: ObjectQuery = {
          kind: "filter",
          predicate: { op: "eq", propertyId: "name", value: "No Such Room" },
          input: { kind: "start", objectTypeId: Room.id },
        }
        const relevance: ObjectQuery = {
          kind: "sort",
          fields: [{ kind: "relevance" }],
          input: {
            kind: "text",
            query: "alpha",
            input: { kind: "start", objectTypeId: Room.id },
          },
        }

        const activeCount = await countObjects({ projectId, query: active }, context)
        expect(activeCount.plan.mode).toBe("pushdown")
        expect(activeCount.count).toBe(2)
        const activeExists = await existsObjects({ projectId, query: active }, context)
        expect(activeExists.plan.mode).toBe("pushdown")
        expect(activeExists.exists).toBe(true)
        expect((await existsObjects({ projectId, query: missing }, context)).exists).toBe(false)

        // Limits and relevance sorts shape rows; aggregate terminals ignore them.
        const limited = (limit: number): ObjectQuery => ({
          kind: "limit",
          limit,
          input: { kind: "start", objectTypeId: Room.id },
        })
        expect((await countObjects({ projectId, query: limited(2) }, context)).count).toBe(5)
        expect((await existsObjects({ projectId, query: limited(0) }, context)).exists).toBe(true)
        const relevanceCount = await countObjects({ projectId, query: relevance }, context)
        const relevanceExists = await existsObjects({ projectId, query: relevance }, context)
        expect(relevanceCount.plan.mode).toBe("pushdown")
        if (relevanceCount.plan.mode !== "pushdown") return
        expect(relevanceCount.plan.query.kind).toBe("text")
        expect(relevanceCount.count).toBe(1)
        expect(relevanceExists.plan.mode).toBe("pushdown")
        if (relevanceExists.plan.mode !== "pushdown") return
        expect(relevanceExists.plan.query.kind).toBe("text")
        expect(relevanceExists.exists).toBe(true)
      })
    })

    test("matches user references on type and id, and groups facets by user", async () => {
      await withStorage(async ({ storage: complete, objects: storage, fixture }) => {
        const auth = complete.auth
        if (!auth) throw new Error("The object query contract requires auth storage.")
        for (const id of ["usr_alice", "usr_bob", "usr_carol"]) {
          await auth.users.create({ projectId, id, email: `${id}@example.com` })
        }
        const alice = { type: "user", id: "usr_alice" }
        const bob = { type: "user", id: "usr_bob" }
        const carol = { type: "user", id: "usr_carol" }
        await fixture.seed({
          objects: [
            objectSeed(Task.id, "t1", { assignee: alice, reviewers: [bob] }),
            objectSeed(Task.id, "t2", { assignee: alice, reviewers: [bob, carol] }),
            objectSeed(Task.id, "t3", { assignee: alice, reviewers: [] }),
            objectSeed(Task.id, "t4", { assignee: bob, reviewers: [alice] }),
            objectSeed(Task.id, "t5", { assignee: bob, reviewers: [carol] }),
            objectSeed(Task.id, "t6", { assignee: null, reviewers: [] }),
            objectSeed(Task.id, "t7", { reviewers: [] }),
          ],
        })

        const ids = async (predicate: ObjectQueryPredicate) => {
          const result = await executeObjectQuery(
            {
              projectId,
              query: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id" }],
                input: {
                  kind: "filter",
                  predicate,
                  input: { kind: "start", objectTypeId: Task.id },
                },
              },
            },
            { ontology: objectQueryContractOntology, storage }
          )
          expect(result.plan.mode).toBe("pushdown")
          return result.objects.map((object) => object.primaryId)
        }

        expect(await ids({ op: "eq", propertyId: "assignee", value: alice })).toEqual([
          "t1",
          "t2",
          "t3",
        ])
        // Field order is not part of the value.
        expect(
          await ids({ op: "eq", propertyId: "assignee", value: { id: "usr_alice", type: "user" } })
        ).toEqual(["t1", "t2", "t3"])
        expect(await ids({ op: "neq", propertyId: "assignee", value: alice })).toEqual([
          "t4",
          "t5",
          "t6",
          "t7",
        ])
        expect(await ids({ op: "in", propertyId: "assignee", values: [bob, null] })).toEqual([
          "t4",
          "t5",
          "t6",
        ])
        expect(await ids({ op: "exists", propertyId: "assignee", value: false })).toEqual(["t7"])
        expect(await ids({ op: "contains", propertyId: "reviewers", value: bob })).toEqual([
          "t1",
          "t2",
        ])
        expect(await ids({ op: "contains", propertyId: "reviewers", value: carol })).toEqual([
          "t2",
          "t5",
        ])
        expect(await ids({ op: "contains", propertyId: "reviewers", value: alice })).toEqual(["t4"])

        const facets = await facetObjects(
          {
            projectId,
            query: { kind: "start", objectTypeId: Task.id },
            facets: [{ propertyId: "assignee", limit: 10 }],
          },
          { ontology: objectQueryContractOntology, storage }
        )
        expect(facets.plan.mode).toBe("pushdown")
        expect(facets.facets).toEqual([
          {
            propertyId: "assignee",
            buckets: [
              { value: alice, count: 3 },
              { value: bob, count: 2 },
              { value: null, count: 1 },
            ],
          },
        ])
      })
    })

    test("matches artifact references on type and id", async () => {
      await withStorage(async ({ storage: complete, objects: storage, fixture }) => {
        const [kickoff, agenda, notes] = ["art_kkkkkkkkkk", "art_aaaaaaaaaa", "art_nnnnnnnnnn"]
        for (const id of [kickoff, agenda, notes]) {
          await createStoredArtifact(complete, { projectId, id })
        }

        const artifact = (id: string) => ({ type: "artifact", id })
        await fixture.seed({
          objects: [
            objectSeed(Briefing.id, "b1", {
              brief: artifact(kickoff),
              attachments: [artifact(agenda)],
            }),
            objectSeed(Briefing.id, "b2", {
              brief: artifact(kickoff),
              attachments: [artifact(agenda), artifact(notes)],
            }),
            objectSeed(Briefing.id, "b3", { brief: artifact(agenda), attachments: [] }),
            objectSeed(Briefing.id, "b4", { brief: null, attachments: [] }),
            objectSeed(Briefing.id, "b5", { attachments: [artifact(kickoff)] }),
          ],
        })

        const ids = async (predicate: ObjectQueryPredicate) => {
          const result = await executeObjectQuery(
            {
              projectId,
              query: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id" }],
                input: {
                  kind: "filter",
                  predicate,
                  input: { kind: "start", objectTypeId: Briefing.id },
                },
              },
            },
            { ontology: objectQueryContractOntology, storage }
          )
          expect(result.plan.mode).toBe("pushdown")
          return result.objects.map((object) => object.primaryId)
        }

        expect(await ids({ op: "eq", propertyId: "brief", value: artifact(kickoff) })).toEqual([
          "b1",
          "b2",
        ])
        // Field order is not part of the value.
        expect(
          await ids({ op: "eq", propertyId: "brief", value: { id: kickoff, type: "artifact" } })
        ).toEqual(["b1", "b2"])
        expect(await ids({ op: "neq", propertyId: "brief", value: artifact(kickoff) })).toEqual([
          "b3",
          "b4",
          "b5",
        ])
        expect(
          await ids({ op: "in", propertyId: "brief", values: [artifact(agenda), null] })
        ).toEqual(["b3", "b4"])
        expect(await ids({ op: "exists", propertyId: "brief", value: false })).toEqual(["b5"])
        expect(
          await ids({ op: "contains", propertyId: "attachments", value: artifact(agenda) })
        ).toEqual(["b1", "b2"])
        expect(
          await ids({ op: "contains", propertyId: "attachments", value: artifact(notes) })
        ).toEqual(["b2"])
      })
    })

    // Guard: the `bindReader` call in the executor's `validateExecutableQuery`. Without it,
    // the provider receives the placeholder and these assertions fail.
    test("binds currentUser() to the reading user before the provider sees the query", async () => {
      await withStorage(async ({ storage: complete, objects: storage, fixture }) => {
        const auth = complete.auth
        if (!auth) throw new Error("The object query contract requires auth storage.")
        for (const id of ["usr_alice", "usr_bob"]) {
          await auth.users.create({ projectId, id, email: `${id}@example.com` })
        }
        const alice = { type: "user" as const, id: "usr_alice" }
        const bob = { type: "user" as const, id: "usr_bob" }
        await fixture.seed({
          objects: [
            objectSeed(Task.id, "t1", { assignee: alice, reviewers: [bob] }),
            objectSeed(Task.id, "t2", { assignee: bob, reviewers: [alice] }),
            objectSeed(Task.id, "t3", { assignee: null }),
            objectSeed(Task.id, "t4", { reviewers: [alice, bob] }),
          ],
        })

        const received: string[] = []
        const spy = recordingCalls(storage, received)
        const ids = async (predicate: ObjectQueryPredicate, user?: typeof alice) => {
          const result = await executeObjectQuery(
            {
              projectId,
              query: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id" }],
                input: {
                  kind: "filter",
                  predicate,
                  input: { kind: "start", objectTypeId: Task.id },
                },
              },
            },
            { ontology: objectQueryContractOntology, storage: spy, requestingUser: user }
          )
          expect(result.plan.mode).toBe("pushdown")
          return result.objects.map((object) => object.primaryId)
        }

        const me = { type: "currentUser" }
        const eq: ObjectQueryPredicate = { op: "eq", propertyId: "assignee", value: me }
        const neq: ObjectQueryPredicate = { op: "neq", propertyId: "assignee", value: me }
        const inMeOrBob: ObjectQueryPredicate = {
          op: "in",
          propertyId: "assignee",
          values: [me, bob],
        }
        const inMe: ObjectQueryPredicate = { op: "in", propertyId: "assignee", values: [me] }
        const reviewing: ObjectQueryPredicate = {
          op: "contains",
          propertyId: "reviewers",
          value: me,
        }
        const notMine: ObjectQueryPredicate = { op: "not", item: eq }
        const notReviewing: ObjectQueryPredicate = { op: "not", item: reviewing }

        expect(await ids(eq, alice)).toEqual(["t1"])
        expect(await ids(neq, alice)).toEqual(["t2", "t3", "t4"])
        expect(await ids(inMeOrBob, alice)).toEqual(["t1", "t2"])
        expect(await ids(inMe, alice)).toEqual(["t1"])
        expect(await ids(reviewing, alice)).toEqual(["t2", "t4"])
        expect(await ids(notMine, alice)).toEqual(["t2", "t3", "t4"])
        expect(await ids(notReviewing, alice)).toEqual(["t1", "t3"])

        // A reader that is not a user matches no one, and `neq` stays the complement of `eq`.
        expect(await ids(eq)).toEqual([])
        expect(await ids(neq)).toEqual(["t1", "t2", "t3", "t4"])
        expect(await ids(inMeOrBob)).toEqual(["t2"])
        expect(await ids(inMe)).toEqual([])
        expect(await ids(reviewing)).toEqual([])
        expect(await ids(notMine)).toEqual(["t1", "t2", "t3", "t4"])
        expect(await ids(notReviewing)).toEqual(["t1", "t2", "t3", "t4"])

        expect(received.length).toBeGreaterThan(0)
        expect(received.filter((call) => call.includes('"currentUser"'))).toEqual([])
      })
    })

    // Guard: `requestingGroups` in the executor's `validateExecutableQuery`. Without it, every
    // reader is in no group and these assertions fail.
    test("matches group references, and binds currentGroups() to the reader's groups", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        const support = groupRef("support")
        const field = groupRef("field")
        await fixture.seed({
          objects: [
            objectSeed(Task.id, "t1", { team: support, sharedWith: [field] }),
            objectSeed(Task.id, "t2", { team: field, sharedWith: [support, field] }),
            objectSeed(Task.id, "t3", { team: null, sharedWith: [] }),
            objectSeed(Task.id, "t4", { team: support }),
          ],
        })

        const received: string[] = []
        const options = {
          ontology: objectQueryContractOntology,
          storage: recordingCalls(storage, received),
        }
        const ids = async (
          predicate: ObjectQueryPredicate,
          requestingGroups?: () => Promise<readonly GroupRef[]>
        ) => {
          const result = await executeObjectQuery(
            {
              projectId,
              query: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id" }],
                input: {
                  kind: "filter",
                  predicate,
                  input: { kind: "start", objectTypeId: Task.id },
                },
              },
            },
            { ...options, requestingGroups }
          )
          expect(result.plan.mode).toBe("pushdown")
          return result.objects.map((object) => object.primaryId)
        }

        const team = { propertyId: "team" }
        const sharedWith = { propertyId: "sharedWith" }
        expect(await ids({ op: "eq", ...team, value: support })).toEqual(["t1", "t4"])
        expect(await ids({ op: "neq", ...team, value: support })).toEqual(["t2", "t3"])
        expect(await ids({ op: "in", ...team, values: [field, null] })).toEqual(["t2", "t3"])
        expect(await ids({ op: "contains", ...sharedWith, value: support })).toEqual(["t2"])

        const facets = await facetObjects(
          {
            projectId,
            query: { kind: "start", objectTypeId: Task.id },
            facets: [{ ...team, limit: 10 }],
          },
          options
        )
        const buckets = facets.facets[0]?.buckets ?? []
        expect(buckets).toHaveLength(3)
        expect(buckets[0]).toEqual({ value: support, count: 2 })
        expect(buckets).toContainEqual({ value: field, count: 1 })

        const mine = { type: "currentGroups" }
        const inMine: ObjectQueryPredicate = { op: "in", ...team, values: [mine] }
        const sharedWithMine: ObjectQueryPredicate = { op: "contains", ...sharedWith, value: mine }
        const inSupport = async () => [support]
        const inBoth = async () => [support, field]
        const inNone = async () => []

        expect(await ids(inMine, inSupport)).toEqual(["t1", "t4"])
        expect(await ids(inMine, inBoth)).toEqual(["t1", "t2", "t4"])
        expect(await ids({ op: "in", ...team, values: [mine, field] }, inSupport)).toEqual([
          "t1",
          "t2",
          "t4",
        ])
        expect(await ids({ op: "not", item: inMine }, inSupport)).toEqual(["t2", "t3"])
        expect(await ids(sharedWithMine, inSupport)).toEqual(["t2"])
        expect(await ids(sharedWithMine, inBoth)).toEqual(["t1", "t2"])
        expect(await ids({ op: "not", item: sharedWithMine }, inBoth)).toEqual(["t3", "t4"])

        // A reader in no group, or whom the project does not know, matches nothing.
        for (const groups of [inNone, undefined]) {
          expect(await ids(inMine, groups)).toEqual([])
          expect(await ids(sharedWithMine, groups)).toEqual([])
          expect(await ids({ op: "not", item: inMine }, groups)).toEqual(["t1", "t2", "t3", "t4"])
        }

        expect(received.length).toBeGreaterThan(0)
        expect(received.filter((call) => call.includes('"currentGroups"'))).toEqual([])
      })
    })

    test("matches every object on a constant true and none on a constant false", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await fixture.seed({
          objects: [
            objectSeed(Device.id, "d1", { id: "d1", name: "Lamp" }),
            objectSeed(Device.id, "d2", { id: "d2", name: "Fan" }),
          ],
        })

        const context = { ontology: objectQueryContractOntology, storage }
        const matching = async (predicate: ObjectQueryPredicate) => {
          const query: ObjectQuery = {
            kind: "filter",
            predicate,
            input: { kind: "start", objectTypeId: Device.id },
          }

          const listed = await executeObjectQuery(
            {
              projectId,
              query: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "id" }],
                input: query,
              },
            },
            context
          )
          const counted = await countObjects({ projectId, query }, context)
          const exists = await existsObjects({ projectId, query }, context)

          expect([listed.plan.mode, counted.plan.mode, exists.plan.mode]).toEqual([
            "pushdown",
            "pushdown",
            "pushdown",
          ])
          expect(counted.count).toBe(listed.objects.length)
          expect(exists.exists).toBe(listed.objects.length > 0)

          return listed.objects.map((object) => object.primaryId)
        }

        const all: ObjectQueryPredicate = { op: "constant", value: true }
        const none: ObjectQueryPredicate = { op: "constant", value: false }
        const lamp: ObjectQueryPredicate = { op: "eq", propertyId: "name", value: "Lamp" }

        expect(await matching(all)).toEqual(["d1", "d2"])
        expect(await matching(none)).toEqual([])

        expect(await matching({ op: "and", items: [all, lamp] })).toEqual(["d1"])
        expect(await matching({ op: "and", items: [none, lamp] })).toEqual([])
        expect(await matching({ op: "or", items: [none, lamp] })).toEqual(["d1"])
        expect(await matching({ op: "or", items: [all, lamp] })).toEqual(["d1", "d2"])

        expect(await matching({ op: "not", item: none })).toEqual(["d1", "d2"])
        expect(await matching({ op: "not", item: all })).toEqual([])
      })
    })

    test("compares dates and timestamps as instants, whatever offset or precision", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await fixture.seed({
          objects: [
            objectSeed(Meeting.id, "m1", {
              id: "m1",
              startsAt: "2026-01-01T00:00:00.000Z",
              day: "2026-01-01",
              reminders: ["2025-12-31T23:00:00.000Z"],
            }),
            objectSeed(Meeting.id, "m2", {
              id: "m2",
              startsAt: "2026-01-01T01:00:00.000Z",
              day: "2026-01-02",
              reminders: [],
            }),
            objectSeed(Meeting.id, "m3", {
              id: "m3",
              startsAt: "2026-01-01T02:00:00.000Z",
              day: "2026-01-03",
              reminders: [],
            }),
          ],
        })

        const context = { ontology: objectQueryContractOntology, storage }
        const matching = async (predicate: ObjectQueryPredicate) => {
          const query: ObjectQuery = {
            kind: "filter",
            predicate,
            input: { kind: "start", objectTypeId: Meeting.id },
          }

          const listed = await executeObjectQuery({ projectId, query }, context)
          expect(listed.plan.mode).toBe("pushdown")

          return listed.objects.map((object) => object.primaryId).sort()
        }

        // Each value names a stored instant in another offset, or without milliseconds.
        const startsAt = (op: "eq" | "neq" | "lt" | "lte" | "gt" | "gte", value: string) =>
          matching({ op, propertyId: "startsAt", value })

        expect(await startsAt("eq", "2026-01-01T01:00:00Z")).toEqual(["m2"])
        expect(await startsAt("neq", "2026-01-01T00:00:00Z")).toEqual(["m2", "m3"])
        expect(await startsAt("lt", "2026-01-01T02:00:00+02:00")).toEqual([])
        expect(await startsAt("lte", "2026-01-01T02:00:00+02:00")).toEqual(["m1"])
        expect(await startsAt("gt", "2026-01-01T02:30:00+01:30")).toEqual(["m3"])
        expect(await startsAt("gte", "2026-01-01T02:30:00+01:30")).toEqual(["m2", "m3"])
        expect(
          await matching({
            op: "in",
            propertyId: "startsAt",
            values: ["2026-01-01T03:00:00+01:00", "2026-01-01T00:00:00Z"],
          })
        ).toEqual(["m1", "m3"])
        expect(
          await matching({
            op: "contains",
            propertyId: "reminders",
            value: "2026-01-01T00:00:00+01:00",
          })
        ).toEqual(["m1"])

        // A date is the calendar day of its instant in UTC, as storage writes it.
        expect(
          await matching({ op: "lt", propertyId: "day", value: "2026-01-02T00:00:00+05:00" })
        ).toEqual([])
        expect(
          await matching({ op: "eq", propertyId: "day", value: "2026-01-02T12:00:00Z" })
        ).toEqual(["m2"])
      })
    })

    test("counts matching objects by facetable properties without returning rows", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const status = await facetObjects(
          {
            projectId,
            query: { kind: "start", objectTypeId: Room.id },
            facets: [
              { propertyId: "status", limit: 10 },
              { propertyId: "occupied", limit: 10 },
            ],
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const limited = await facetObjects(
          {
            projectId,
            query: { kind: "limit", limit: 0, input: { kind: "start", objectTypeId: Room.id } },
            facets: [
              { propertyId: "status", limit: 10 },
              { propertyId: "occupied", limit: 10 },
            ],
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(status.plan.mode).toBe("pushdown")
        expect(status.facets).toEqual([
          {
            propertyId: "status",
            buckets: [
              { value: "paused", count: 3 },
              { value: "active", count: 2 },
            ],
          },
          {
            propertyId: "occupied",
            buckets: [
              { value: false, count: 3 },
              { value: true, count: 2 },
            ],
          },
        ])
        expect(limited.facets).toEqual(status.facets)
      })
    })

    test("reads a link as the ontology declares it, without deleting older edges", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)
        const Elsewhere = defineObjectType({
          id: "ContractElsewhere",
          name: "Contract Elsewhere",
          properties: [prop("id", "string", { required: true, primary: true })],
        })
        const narrowedRoom = defineObjectType({
          id: Room.id,
          name: Room.name,
          properties: Room.properties,
          links: [link("hasDevice", Elsewhere)],
        })
        const narrowed = new OntologyRegistry({ sources: [narrowedRoom, Device, Elsewhere] })
        const follow: ObjectQuery = {
          kind: "traverse",
          direction: "outgoing",
          linkId: "hasDevice",
          input: { kind: "start", objectTypeId: Room.id },
        }
        const expand: ObjectQuery = {
          kind: "expand",
          input: { kind: "limit", limit: 1, input: { kind: "start", objectTypeId: Room.id } },
          expansions: [{ linkId: "hasDevice", direction: "outgoing" }],
        }
        const links = (result: Awaited<ReturnType<typeof executeObjectQuery>>) =>
          result.objects.flatMap((row) => row.links?.hasDevice ?? [])

        const before = { ontology: objectQueryContractOntology, storage }
        const after = { ontology: narrowed, storage }
        expect(
          (await executeObjectQuery({ projectId, query: follow }, before)).objects.length
        ).toBeGreaterThan(0)
        expect(
          links(await executeObjectQuery({ projectId, query: expand }, before)).length
        ).toBeGreaterThan(0)

        expect((await executeObjectQuery({ projectId, query: follow }, after)).objects).toEqual([])
        expect(links(await executeObjectQuery({ projectId, query: expand }, after))).toEqual([])

        // Allowing the type again brings the edges back: nothing was deleted.
        expect(
          (await executeObjectQuery({ projectId, query: follow }, before)).objects.length
        ).toBeGreaterThan(0)
      })
    })

    test("pushes down traversal and set operations", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const outgoing = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "traverse",
              direction: "outgoing",
              linkId: "hasDevice",
              input: {
                kind: "filter",
                predicate: { op: "eq", propertyId: "status", value: "active" },
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const incoming = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "traverse",
              direction: "incoming",
              linkId: "hasDevice",
              input: { kind: "start", objectTypeId: Device.id },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const incomingRooms = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "traverse",
              direction: "incoming",
              linkId: "hasDevice",
              sourceObjectTypeId: Room.id,
              input: { kind: "start", objectTypeId: Device.id },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const incomingZones = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "traverse",
              direction: "incoming",
              linkId: "hasDevice",
              sourceObjectTypeId: Zone.id,
              input: { kind: "start", objectTypeId: Device.id },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const intersect = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "set",
              op: "intersect",
              inputs: [
                {
                  kind: "filter",
                  predicate: { op: "eq", propertyId: "status", value: "active" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
                {
                  kind: "filter",
                  predicate: { op: "contains", propertyId: "tags", value: "lab" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
              ],
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )
        const subtract = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "set",
              op: "subtract",
              inputs: [
                {
                  kind: "filter",
                  predicate: { op: "eq", propertyId: "status", value: "active" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
                {
                  kind: "filter",
                  predicate: { op: "contains", propertyId: "name", value: "Alpha" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
              ],
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(outgoing.plan.mode).toBe("pushdown")
        expect(incoming.plan.mode).toBe("pushdown")
        expect(sortedIds(outgoing)).toEqual(["device-projector", "device-sensor"])
        expect(sortedIds(incoming)).toEqual(["room-alpha", "room-beta", "zone-one"])
        expect(incomingRooms.plan.mode).toBe("pushdown")
        expect(sortedIds(incomingRooms)).toEqual(["room-alpha", "room-beta"])
        expect(sortedIds(incomingZones)).toEqual(["zone-one"])
        expect(sortedIds(intersect)).toEqual(["room-alpha", "room-beta"])
        expect(ids(subtract)).toEqual(["room-beta"])
      })
    })

    test("hydrates expand links identically via pushdown or bounded fallback", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const outgoing = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "expand",
              expansions: [{ linkId: "hasDevice", direction: "outgoing" }],
              input: {
                kind: "limit",
                limit: 10,
                input: {
                  kind: "filter",
                  predicate: { op: "eq", propertyId: "status", value: "active" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        // A provider that declares expand pushdown hydrates links in-database;
        // otherwise the same links come back through the bounded fallback. Either
        // path must produce identical results.
        const expandMode = storage.queryCapabilities().nodes?.expand ? "pushdown" : "fallback"
        expect(outgoing.plan.mode).toBe(expandMode)
        expect(expandedIds(outgoing, "room-alpha", "hasDevice")).toEqual(["device-projector"])
        expect(expandedIds(outgoing, "room-beta", "hasDevice")).toEqual(["device-sensor"])

        const incoming = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "expand",
              expansions: [{ linkId: "hasDevice", direction: "incoming" }],
              input: {
                kind: "limit",
                limit: 10,
                input: { kind: "start", objectTypeId: Device.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        // device-projector is linked from both a Room and a Zone.
        expect(incoming.plan.mode).toBe(expandMode)
        expect(expandedIds(incoming, "device-projector", "hasDevice")).toEqual([
          "room-alpha",
          "zone-one",
        ])
        expect(expandedIds(incoming, "device-sensor", "hasDevice")).toEqual(["room-beta"])
      })
    })

    test("expands includeSubtypes outside storage when the expanded query can push down", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "limit",
              limit: 10,
              input: { kind: "start", objectTypeId: Asset.id, includeSubtypes: true },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(result.plan.mode).toBe("pushdown")
        expect(sortedIds(result)).toEqual(["asset-base", "laptop-1"])
      })
    })

    test("pushes down basic text search using search profile defaults", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "sort",
              fields: [{ kind: "property", propertyId: "name", direction: "asc" }],
              input: {
                kind: "text",
                query: "alpha collaboration",
                input: { kind: "start", objectTypeId: Room.id },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(result.plan.mode).toBe("pushdown")
        expect(ids(result)).toEqual(["room-alpha"])
      })
    })

    test("scopes search profile defaults by object type for subtype text queries", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await fixture.seed({
          objects: [
            {
              ref: { objectTypeId: DefaultTextBase.id, primaryId: "default-base" },
              properties: { id: "default-base", name: "ordinary", alias: "secret" },
            },
            {
              ref: { objectTypeId: DefaultTextChild.id, primaryId: "default-child" },
              properties: { id: "default-child", name: "ordinary", alias: "secret" },
            },
          ],
        })

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "text",
              query: "secret",
              input: {
                kind: "start",
                objectTypeId: DefaultTextBase.id,
                includeSubtypes: true,
              },
            },
          },
          { ontology: objectQueryContractOntology, storage }
        )

        expect(ids(result)).toEqual(["default-child"])
      })
    })

    test("executes or rejects relevance sorting according to provider capabilities", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)
        const query: ObjectQuery = {
          kind: "sort",
          fields: [{ kind: "relevance" }],
          input: {
            kind: "text",
            query: "alpha",
            input: { kind: "start", objectTypeId: Room.id },
          },
        }

        if (storage.queryCapabilities().sortKinds?.relevance === true) {
          const result = await executeObjectQuery(
            { projectId, query },
            { ontology: objectQueryContractOntology, storage }
          )
          expect(result.plan.mode).toBe("pushdown")
          expect(ids(result)).toEqual(["room-alpha"])
          return
        }

        await expectPlanningIssue(
          executeObjectQuery(
            { projectId, query },
            { ontology: objectQueryContractOntology, storage }
          ),
          "sort_kind_not_supported"
        )
      })
    })

    test("plans or rejects vector search according to provider capabilities", async () => {
      await withStorage(async ({ objects: storage }) => {
        // Keep generic fixture writes usable by providers without vector persistence.
        const ontology = new OntologyRegistry({
          sources: [
            Device,
            defineObjectType({
              ...Room,
              search: {
                vectors: {
                  content: {
                    source: ["name", "description"],
                    model: {
                      providerId: "test",
                      modelId: "embedding",
                      definition: {
                        kind: "embedding",
                        providerId: "test",
                        modelId: "embedding",
                        dimensions: 2,
                      },
                    },
                  },
                },
              },
            }),
          ],
        })
        const query: ObjectQuery = {
          kind: "vector",
          profile: "content",
          vector: [1, 0],
          k: 2,
          input: { kind: "start", objectTypeId: Room.id },
        }

        // Native vector execution is covered by the dedicated vector-search suite.
        const validated = validateObjectQuery(query, { ontology })
        const plan = planObjectQuery(validated.query, {
          capabilities: storage.queryCapabilities(),
          hasQueryObjects: typeof storage.queryObjects === "function",
        })
        if (storage.queryCapabilities().nodes?.vector === true) {
          expect(plan.mode).toBe("pushdown")
        } else {
          expect(plan.mode).toBe("rejected")
          expect(plan.issues.map((issue) => issue.code)).toContain("query_node_not_supported")
        }
      })
    })

    test("executes bounded fallback when pushdown is disabled for a safe query", async () => {
      await withStorage(async ({ objects: storage, fixture }) => {
        await seedObjectQueryContractData(fixture)
        const fallbackStorage = withoutQueryPushdown(storage)

        const result = await executeObjectQuery(
          {
            projectId,
            query: {
              kind: "limit",
              limit: 2,
              input: {
                kind: "sort",
                fields: [{ kind: "property", propertyId: "name", direction: "asc" }],
                input: {
                  kind: "filter",
                  predicate: { op: "eq", propertyId: "status", value: "active" },
                  input: { kind: "start", objectTypeId: Room.id },
                },
              },
            },
          },
          { ontology: objectQueryContractOntology, storage: fallbackStorage, maxFallbackRows: 20 }
        )

        expect(result.plan.mode).toBe("fallback")
        expect(ids(result)).toEqual(["room-alpha", "room-beta"])
      })
    })
  })
}

async function seedObjectQueryContractData(fixture: MaterializerTestFixture): Promise<void> {
  await fixture.seed({
    objects: [
      objectSeed(Room.id, "room-alpha", {
        id: "room-alpha",
        name: "Alpha Conference",
        description: "north alpha collaboration",
        floor: "2",
        capacity: 10,
        occupied: true,
        status: "active",
        tags: ["lab", "video"],
        metadata: { wing: "north" },
        embedding: [1, 0],
      }),
      objectSeed(Room.id, "room-beta", {
        id: "room-beta",
        name: "Beta Lab",
        description: "south beta focus",
        floor: "2",
        capacity: 30,
        occupied: false,
        status: "active",
        tags: ["lab"],
        metadata: { wing: "south" },
        embedding: [0.8, 0.2],
      }),
      objectSeed(Room.id, "room-gamma", {
        id: "room-gamma",
        name: "Gamma Huddle",
        description: "quiet office",
        floor: "1",
        capacity: 20,
        occupied: true,
        status: "paused",
        tags: ["office"],
        metadata: { zone: "quiet" },
        embedding: [0, 1],
      }),
      objectSeed(Room.id, "room-null-floor", {
        id: "room-null-floor",
        name: "Null Floor",
        description: "nullable floor fixture",
        floor: null,
        occupied: false,
        status: "paused",
        tags: [],
        metadata: {},
        embedding: [0, 0],
      }),
      objectSeed(Room.id, "room-missing-floor", {
        id: "room-missing-floor",
        name: "Missing Floor",
        description: "missing floor fixture",
        occupied: false,
        status: "paused",
        tags: [],
        metadata: {},
        embedding: [0, 0],
      }),
      objectSeed(Device.id, "device-projector", {
        id: "device-projector",
        name: "Projector",
      }),
      objectSeed(Device.id, "device-sensor", { id: "device-sensor", name: "Sensor" }),
      objectSeed(Asset.id, "asset-base", { id: "asset-base" }),
      objectSeed(LaptopAsset.id, "laptop-1", { id: "laptop-1" }),
      objectSeed(Zone.id, "zone-one", { id: "zone-one" }),
    ],
    links: [
      linkSeed(Room.id, "room-alpha", "hasDevice", Device.id, "device-projector"),
      linkSeed(Room.id, "room-beta", "hasDevice", Device.id, "device-sensor"),
      linkSeed(Zone.id, "zone-one", "hasDevice", Device.id, "device-projector"),
    ],
  })
}

// Primary ids run against the code order, so only a sort by code can produce it.
async function seedLabels(fixture: MaterializerTestFixture): Promise<void> {
  await fixture.seed({
    objects: [
      ...codePointOrder.map((code, index) =>
        objectSeed(Label.id, `label-${codePointOrder.length - index}`, {
          id: `label-${codePointOrder.length - index}`,
          code,
        })
      ),
      objectSeed(Label.id, "label-null", { id: "label-null", code: null }),
    ],
    links: [],
  })
}

/** Wrap storage so every call's arguments are recorded as JSON before it runs. */
function recordingCalls<TStorage extends object>(storage: TStorage, received: string[]): TStorage {
  return new Proxy(storage, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (typeof value !== "function") return value

      return (...args: unknown[]) => {
        received.push(JSON.stringify(args))
        return value.apply(target, args)
      }
    },
  })
}

function objectSeed(
  objectTypeId: string,
  primaryId: string,
  properties: Record<string, JsonValue>
): MaterializerFixtureObject {
  return {
    ref: { objectTypeId, primaryId },
    properties,
  }
}

function linkSeed(
  sourceTypeId: string,
  sourceId: string,
  linkId: string,
  targetTypeId: string,
  targetId: string
): MaterializerFixtureLink {
  return {
    ref: {
      source: { objectTypeId: sourceTypeId, primaryId: sourceId },
      linkId,
      target: { objectTypeId: targetTypeId, primaryId: targetId },
    },
  }
}

function ids(result: QueryObjectsResult): string[] {
  return result.objects.map((row) => row.primaryId)
}

function codes(result: QueryObjectsResult): unknown[] {
  return result.objects.map((row) => row.properties.code)
}

// Sorted primaryIds of the objects hydrated under `linkId` on the parent row.
function expandedIds(result: QueryObjectsResult, parentId: string, linkId: string): string[] {
  const parent = result.objects.find((row) => row.primaryId === parentId)
  if (!parent) throw new Error(`parent row '${parentId}' not found`)
  const value = parent.links?.[linkId]
  if (!Array.isArray(value)) throw new Error(`expected an array of links under '${linkId}'`)
  return value.map((linked) => linked.primaryId).sort()
}

function sortedIds(result: QueryObjectsResult): string[] {
  return [...ids(result)].sort()
}

function withoutQueryPushdown(storage: ObjectStorage): ObjectStorage {
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "queryCapabilities") return () => ({ queryObjects: false })
      if (property === "queryObjects") return undefined

      const value = Reflect.get(target, property, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

async function expectPlanningIssue(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ObjectQueryPlanningError)
    if (error instanceof ObjectQueryPlanningError) {
      expect(error.issues.map((issue) => issue.code)).toContain(code)
    }
    return
  }

  throw new Error(`Expected ObjectQueryPlanningError with code '${code}'`)
}
