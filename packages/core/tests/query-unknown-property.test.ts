import { describe, expect, test } from "bun:test"
import { can, defineGroup, defineObjectType, defineRole, link, prop, SixbHost } from "../src"
import { createAuthorizedObjectReader } from "../src/execution/authorized-object-reader"
import { createDelegatedRequestScope, createTestingScope } from "../src/execution/scopes"
import type { OntologyRegistry } from "../src/ontology"
import { contextIn } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A reader who misnames a property, or filters on one its type cannot filter, learns what the type
// accepts instead as its discovery shows it: nothing of a type it cannot view, and only the
// properties a share selects.

const projectId = "query-unknown-property"

const Payroll = defineObjectType({
  id: "payroll",
  name: "Payroll",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("employee", "string"),
    prop("salary", "double"),
    prop("notes", "string", { query: { searchable: true, text: true } }),
    prop("band", "string", { query: { searchable: true, filterable: true } }),
  ],
})

const Task = defineObjectType({
  id: "task",
  name: "Task",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("body", "string", { query: { searchable: true, text: true } }),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
    prop("assignee", "string", { query: { searchable: true, filterable: true } }),
  ],
})

const Note = defineObjectType({
  id: "note",
  name: "Note",
  properties: [prop("id", "string", { required: true, primary: true }), prop("title", "string")],
  links: [link("payroll", Payroll)],
})

const staff = defineGroup("staff")
const notes = defineRole("notes", {
  grantedTo: [staff],
  grants: [can.view(Note), can.view(Task)],
})

function createHost() {
  return new SixbHost({
    id: projectId,
    ontology: [Note, Payroll, Task],
    groups: [staff],
    roles: [notes],
    ...createTestRuntimeDeps(),
  })
}

function deploy() {
  const host = createHost()

  return createAuthorizedObjectReader({
    scope: createTestingScope({ projectId, context: contextIn(host, [staff.id]) }),
    ontology: host.definitions.ontology as OntologyRegistry,
    objectStorage: host.storage.objects,
  })
}

/** A share's reader: one task, of which it selects `id` and `status`. */
function deployShare() {
  const host = createHost()

  return createAuthorizedObjectReader({
    scope: createDelegatedRequestScope({
      projectId,
      requestId: "request-1",
      correlationId: "correlation-1",
      objectRead: {
        selection: {
          kind: "selected",
          roots: [
            {
              anchor: { objectTypeId: Task.id, primaryId: "task-1" },
              node: {
                objects: [{ objectTypeId: Task.id, propertyIds: ["id", "status"] }],
                links: [],
              },
            },
          ],
        },
        limits: { maxTraversalFacts: 100, maxOutputJsonBytes: 100_000 },
      },
    }),
    ontology: host.definitions.ontology as OntologyRegistry,
    objectStorage: host.storage.objects,
  })
}

const misnamed = (objectTypeId: string) => ({
  kind: "project" as const,
  properties: ["updatedAt"],
  input: { kind: "start" as const, objectTypeId },
})

const filteredOn = (objectTypeId: string, propertyId: string) => ({
  kind: "filter" as const,
  input: { kind: "start" as const, objectTypeId },
  predicate: { op: "eq" as const, propertyId, value: "x" },
})

describe("a query on a property its type lacks", () => {
  // Removal proof: drop `discovery` from the reader's executor options; the list goes missing.
  test("lists the properties of a type the reader views", async () => {
    const reader = deploy()

    const query = await reader.executeQuery({ query: misnamed(Note.id) }).catch((error) => error)
    const links = await reader
      .queryLinks({ query: misnamed(Note.id), direction: "outgoing" })
      .catch((error) => error)

    const expected =
      "Property 'updatedAt' does not exist on object type 'note'; its properties are id, title"
    expect(query.message).toContain(expected)
    expect(links.message).toContain(expected)
  })

  // Validation runs before the grants are checked, so its message must hold nothing the reader
  // cannot discover. Removal proof: list from the registry instead of the reader's discovery.
  test("names no property of a type the reader cannot view", async () => {
    const reader = deploy()

    const error = await reader.executeQuery({ query: misnamed(Payroll.id) }).catch((error) => error)

    expect(error.message).toContain("Property 'updatedAt' does not exist on object type 'payroll'")
    expect(error.message).not.toContain("salary")
    expect(error.message).not.toContain("its properties")
  })
})

describe("a filter on a property its type cannot filter", () => {
  test("says what a type the reader views accepts", async () => {
    const reader = deploy()

    const error = await reader
      .executeQuery({ query: filteredOn(Task.id, "body") })
      .catch((error) => error)

    expect(error.message).toContain(
      `Property 'body' on 'task' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true). A text query matches it: {"kind":"text","input":...,"query":"<text>","fields":["body"]}. Filterable on 'task': 'status', 'assignee' and the primary key.`
    )
  })

  // Validation runs before the grants are checked, so the issue stops at the refusal. Removal
  // proof, for this test and the next: in notFilterableMessage, list from `objectType.properties`
  // instead of the reader's discovery.
  test("says nothing more of a type the reader cannot view", async () => {
    const reader = deploy()

    const error = await reader
      .executeQuery({ query: filteredOn(Payroll.id, "notes") })
      .catch((error) => error)

    expect(error.message).toBe(
      "[Sixb] Object query validation failed: Property 'notes' on 'payroll' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true)."
    )
  })

  test("lists only the properties a share selects", async () => {
    const reader = deployShare()

    const error = await reader
      .executeQuery({ query: filteredOn(Task.id, "body") })
      .catch((error) => error)

    expect(error.message).toBe(
      "[Sixb] Object query validation failed: Property 'body' on 'task' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true). Filterable on 'task': 'status' and the primary key."
    )
  })
})
