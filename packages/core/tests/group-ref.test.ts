import { describe, expect, test } from "bun:test"
import {
  col,
  currentGroups,
  currentUser,
  defineAction,
  defineDataset,
  defineGroup,
  defineMigration,
  defineObjectType,
  defineProjection,
  defineWorkflow,
  defineWorkflowStep,
  groupRef,
  link,
  migrateStorage,
  type ObjectQueryPredicate,
  OntologyRegistry,
  param,
  prop,
  ref,
  SixbHost,
} from "../src"
import { ProjectionRegistry } from "../src/materializer"
import { collectObjectQueryValidationIssues } from "../src/objects/query"
import { bindReader } from "../src/objects/query/reader-binding"
import { schemaRecordToJsonSchema } from "../src/ontology/json-schema"
import { resolvePropertyQueryCapabilities } from "../src/ontology/query-capabilities"
import { normalizeSchemaValue, validateSchemaValue } from "../src/ontology/validation"
import { SecurityRegistry } from "../src/security"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const support = defineGroup("support", { label: "Support" })
const field = defineGroup("field")

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("title", "string", { query: { searchable: true, filterable: true } }),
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

const mine = { type: "currentGroups" }

function filtered(predicate: ObjectQueryPredicate) {
  return {
    kind: "filter" as const,
    predicate,
    input: { kind: "start" as const, objectTypeId: Ticket.id },
  }
}

describe("group references", () => {
  test("are built from a definition or an id, in canonical form", () => {
    expect(ref.group()).toBe("groupRef")
    expect(groupRef(support)).toEqual({ type: "group", id: "support" })
    expect(groupRef("field")).toEqual({ type: "group", id: "field" })
    expect(groupRef(groupRef(support))).toEqual(groupRef(support))
    expect(() => groupRef(" ")).toThrow(
      "[Sixb] groupRef() needs a group definition or a nonblank group id."
    )

    const normalized = normalizeSchemaValue(
      "groupRef",
      { id: "support", type: "group" },
      "Ticket.team",
      new Map()
    )
    expect(Object.keys(normalized as object)).toEqual(["type", "id"])
  })

  test("accept exactly { type: 'group', id }", () => {
    const validate = (value: unknown) =>
      validateSchemaValue("groupRef", value, "Ticket.team", new Map())

    validate({ type: "group", id: "support" })
    for (const invalid of [
      "support",
      { type: "user", id: "support" },
      { type: "group", id: "" },
      { type: "group", id: "support", label: "Spoofed" },
    ]) {
      expect(() => validate(invalid)).toThrow(
        '[Sixb] Property Ticket.team must be a group reference { type: "group", id }'
      )
    }
    expect(() => validate(currentGroups())).toThrow(
      "[Sixb] Property Ticket.team cannot store currentGroups()"
    )
  })

  test("match by identity: no order, no text", () => {
    const team = Ticket.properties.find((property) => property.id === "team")!
    const capabilities = resolvePropertyQueryCapabilities(team, new Map())

    expect(capabilities.operators).toEqual(["eq", "neq", "in", "exists"])
    expect(capabilities).toMatchObject({ sortable: false, text: false, facet: true })
  })

  test("are described to whoever fills them", () => {
    const schema = schemaRecordToJsonSchema({
      shape: { team: ref.group() },
      valueTypesById: new Map(),
    })
    expect(schema.properties).toEqual({
      team: {
        type: "object",
        description: 'A group of this project, written {"type":"group","id":"<group-id>"}.',
        properties: {
          type: { type: "string", enum: ["group"] },
          id: { type: "string", minLength: 1 },
        },
        required: ["type", "id"],
        additionalProperties: false,
      },
    })
  })
})

describe("where a group reference cannot go", () => {
  test("a link's properties and telemetry refuse it at startup", () => {
    const Site = defineObjectType({
      id: "Site",
      name: "Site",
      properties: [prop("id", "string", { primary: true, required: true })],
      links: [link("tickets", Ticket, { properties: [prop("by", ref.group())] })],
    })
    expect(() => new OntologyRegistry({ sources: [Ticket, Site] })).toThrow(
      "cannot use ref.group(). Group references are supported on object properties only."
    )

    const Sensor = defineObjectType({
      id: "Sensor",
      name: "Sensor",
      properties: [
        prop("id", "string", { primary: true, required: true }),
        prop("owner", ref.group(), { mode: "telemetry" }),
      ],
    })
    expect(() => new OntologyRegistry({ sources: [Sensor] })).toThrow()
  })

  test("a projection cannot map a column to it", () => {
    const rows = defineDataset("tickets", {
      schema: [col("id", "string"), col("team", "string")],
    })
    const projection = defineProjection("tickets", Ticket)
      .fromDataset(rows)
      // The builder's types refuse it too.
      .properties({ id: "id", team: "team" as never })

    expect(
      () =>
        new ProjectionRegistry({
          projections: [projection],
          ontology: new OntologyRegistry({ sources: [Ticket] }),
          datasetsById: new Map([[rows.id, rows]]),
        })
    ).toThrow("holds group references (ref.group()), which a dataset column cannot hold")
  })
})

describe("currentGroups()", () => {
  const ontology = new OntologyRegistry({ sources: [Ticket] })
  const issues = (predicate: ObjectQueryPredicate) =>
    collectObjectQueryValidationIssues(filtered(predicate), { ontology })

  test("is accepted by in on a group, and by contains on a list", () => {
    expect(issues({ op: "in", propertyId: "team", values: [mine] })).toEqual([])
    expect(issues({ op: "in", propertyId: "team", values: [mine, groupRef(field), null] })).toEqual(
      []
    )
    expect(issues({ op: "contains", propertyId: "sharedWith", value: mine })).toEqual([])
  })

  test("is refused by any other operator or property, with what to write instead", () => {
    expect(issues({ op: "eq", propertyId: "team", value: mine })).toMatchObject([
      {
        code: "current_groups_operator_not_supported",
        message: "Predicate 'eq' cannot compare currentGroups(); use in, or contains on a list.",
      },
    ])
    expect(issues({ op: "in", propertyId: "title", values: [mine] })).toMatchObject([
      {
        code: "current_groups_requires_group_reference",
        message:
          "currentGroups() can only be compared with a ref.group() property; 'Ticket.title' is not one.",
      },
    ])
    expect(issues({ op: "in", propertyId: "sharedWith", values: [mine] })).not.toEqual([])
    expect(issues({ op: "in", propertyId: "team", values: [currentUser()] })).toMatchObject([
      { code: "current_user_requires_user_reference" },
    ])
  })

  // Guard: the binding drops the placeholder even for a reader in no group. Return the predicate
  // unchanged there, and storage compares objects with `{ type: "currentGroups" }`.
  test("binds to each of the reader's groups, and to a query that validates again", () => {
    const predicates: ObjectQueryPredicate[] = [
      { op: "in", propertyId: "team", values: [mine] },
      { op: "contains", propertyId: "sharedWith", value: mine },
      { op: "not", item: { op: "contains", propertyId: "sharedWith", value: mine } },
    ]
    for (const predicate of predicates) {
      for (const groups of [undefined, [], [groupRef(support)], [support, field].map(groupRef)]) {
        const bound = bindReader(filtered(predicate), { groups })

        expect(JSON.stringify(bound)).not.toContain("currentGroups")
        expect(collectObjectQueryValidationIssues(bound, { ontology })).toEqual([])
        expect(bindReader(bound, { groups })).toEqual(bound)
      }
    }
  })
})

describe("writing a group reference", () => {
  const route = defineAction("route-ticket")
    .on(Ticket)
    .params({ team: param(ref.group()), others: param({ type: "array", items: ref.group() }) })
    .edits(({ objects, subject, params }) => {
      objects(Ticket)
        .byId(subject.primaryId)
        .update({ team: params.team, sharedWith: [...params.others] })
    })
  const notify = defineWorkflow("notify-team")
    .input({ team: ref.group() })
    .then(
      defineWorkflowStep("notify")
        .input({ team: ref.group() })
        .output({})
        .run(async () => ({}))
    )

  function createHost(groups = [support, field], storage = createTestRuntimeDeps()) {
    const host = new SixbHost({
      id: "group-references",
      ontology: [Ticket],
      actions: [route],
      workflows: [notify],
      groups,
      ...storage,
    })
    return { host, sixb: createTestSixb(host) }
  }

  const unknown = (path: string) =>
    `[Sixb] ${path} references group 'suport', which this project does not define.`

  test("only names groups the project defines, alone or in a list", async () => {
    const { sixb } = createHost()
    const upsert = (properties: Record<string, unknown>) =>
      sixb.objects(Ticket).upsert({ properties: { id: "t1", ...properties } })

    await upsert({ team: groupRef(support), sharedWith: [support, field].map(groupRef) })
    expect((await sixb.objects(Ticket).get("t1"))?.properties).toMatchObject({
      team: { type: "group", id: "support" },
      sharedWith: [
        { type: "group", id: "support" },
        { type: "group", id: "field" },
      ],
    })

    const alone = await upsert({ team: groupRef("suport") }).catch((error: unknown) => error)
    expect(String(alone)).toContain(unknown("Property 'Ticket.team'"))
    const listed = await upsert({ sharedWith: [groupRef(support), groupRef("suport")] }).catch(
      (error: unknown) => error
    )
    expect(String(listed)).toContain(unknown("Property 'Ticket.sharedWith'"))
  })

  test("checks the parameters of an action and the input of a workflow", async () => {
    const { sixb } = createHost()
    await sixb.objects(Ticket).upsert({ properties: { id: "t1" } })

    const request = (others: readonly string[]) =>
      sixb.objects(Ticket).requestAction({
        id: "t1",
        action: route,
        params: { team: groupRef(support), others: others.map((id) => groupRef(id)) },
      })
    expect(await request(["field"])).toMatchObject({ status: "succeeded" })
    expect((await sixb.objects(Ticket).get("t1"))?.properties.team).toEqual(groupRef(support))

    const action = await request(["field", "suport"]).catch((error: unknown) => error)
    expect(String(action)).toContain(unknown("Action param 'Ticket.route-ticket.others'"))

    const workflow = await sixb.workflows
      .request(notify, { input: { team: groupRef("suport") } })
      .catch((error: unknown) => error)
    expect(String(workflow)).toContain(unknown("Workflow \"notify-team\" input 'team'"))
  })

  // Adopting `ref.group()` over a text property. Guard: the group check in migrations/plan-values.ts;
  // without it, a mistyped team is stored and its ticket shows to no one.
  test("a migration names only groups the project defines, and lists what does not", async () => {
    const deps = createTestRuntimeDeps()
    const { storage } = deps
    const projectId = "group-references"
    const ticketWith = (team: "string" | "groupRef") =>
      defineObjectType({
        id: "Ticket",
        name: "Ticket",
        properties: [prop("id", "string", { primary: true, required: true }), prop("team", team)],
      })

    const Before = ticketWith("string")
    await migrateStorage(storage, {
      projectId,
      ontology: new OntologyRegistry({ sources: [Before] }),
      ontologyShapes: "deploy",
    })
    const old = createTestSixb({ id: projectId, ontology: [Before], ...deps })
    await old.objects(Before).upsert({ properties: { id: "t1", team: "Support" } })
    await old.objects(Before).upsert({ properties: { id: "t2", team: "Suport" } })

    const After = ticketWith("groupRef")
    const deploy = (idOf: (team: string) => string) =>
      migrateStorage(storage, {
        projectId,
        ontology: new OntologyRegistry({ sources: [After] }),
        security: new SecurityRegistry({ groups: [support, field] }),
        migrations: [
          defineMigration("ticket-team", After).convertProperty("team", ({ value }) =>
            groupRef(idOf(String(value)))
          ),
        ],
        ontologyShapes: "deploy",
      })

    const refused = await deploy((team) => team.toLowerCase()).catch((error: unknown) => error)
    expect(String(refused)).toContain("t2")
    expect(String(refused)).toContain(
      "references group 'suport', which this project does not define"
    )

    await deploy(() => "support")
    const now = createTestSixb({ id: projectId, ontology: [After], groups: [support], ...deps })
    expect((await now.objects(After).get("t2"))?.properties.team).toEqual(groupRef(support))
  })

  test("an object keeps a group the code removed, and takes no new one", async () => {
    const storage = createTestRuntimeDeps()
    const before = createHost([support, field], storage)
    await before.sixb.objects(Ticket).upsert({
      properties: { id: "t1", team: groupRef(field), sharedWith: [groupRef(field)] },
    })

    const after = createHost([support], storage)
    await after.sixb.objects(Ticket).upsert({ properties: { id: "t1", title: "Still writable" } })
    expect((await after.sixb.objects(Ticket).get("t1"))?.properties).toMatchObject({
      title: "Still writable",
      team: groupRef(field),
    })

    const moved = await after.sixb
      .objects(Ticket)
      .upsert({ properties: { id: "t2", team: groupRef(field) } })
      .catch((error: unknown) => error)
    expect(String(moved)).toContain("references group 'field', which this project does not define")
  })
})
