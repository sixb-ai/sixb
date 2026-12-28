import { expect, test } from "bun:test"
import {
  can,
  computed,
  defineAction,
  defineGroup,
  defineMarking,
  defineObjectType,
  defineRole,
  type EmbeddingModel,
  link,
  prop,
  ref,
  resolveAuthorizationContext,
  SixbHost,
  stringEnum,
} from "../src"
import { resolveAgentPropertyClearance } from "../src/agents/authority"
import { renderOntologyDocs } from "../src/ontology/docs-markdown"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const embedding: EmbeddingModel = {
  providerId: "test",
  modelId: "embedding-v1",
  definition: { kind: "embedding", providerId: "test", modelId: "embedding-v1", dimensions: 3 },
  async embed({ texts }) {
    return { vectors: texts.map(() => [1, 0, 0]) }
  },
}

const financial = defineMarking("financial")

const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  description: "A company we bill, e.g. a retailer. Synced nightly from the CRM.",
  properties: [
    prop("id", "string", { required: true, primary: true, description: "CRM identifier." }),
    prop("name", "string", {
      required: true,
      query: { searchable: true, filterable: true, sortable: true, text: true },
    }),
    prop("segment", stringEnum(["smb", "enterprise"]), {
      query: { searchable: true, filterable: true, facet: true },
    }),
  ],
})

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Customer invoice",
  description: "A bill sent to a customer.",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("status", stringEnum(["draft", "sent", "paid"]), {
      required: true,
      description: "Lifecycle | state.",
      query: { searchable: true, filterable: true, sortable: true, facet: true },
    }),
    prop(
      "tags",
      { type: "array", items: "string" },
      { query: { searchable: true, filterable: true } }
    ),
    prop("issuedAt", "timestamp", {
      query: { searchable: true, filterable: true, sortable: true },
    }),
    prop("summary", "string"),
    prop("internalNotes", "string", { markings: [financial] }),
  ],
  links: [link("customer", Customer, { cardinality: "one", description: "The billed customer." })],
  search: {
    vectors: {
      content: { source: ["summary"], model: embedding },
      internal: { source: ["internalNotes"], model: embedding },
    },
  },
})

const Payment = defineObjectType({
  id: "Payment",
  name: "Payment",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [
    link("invoice", Invoice, { cardinality: "one" }),
    link.any("attachedTo", { description: "Any record the payment documents." }),
  ],
})

const AuditEntry = defineObjectType({
  id: "AuditEntry",
  name: "Audit entry",
  description: "Restricted to auditors.",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [link("invoice", Invoice)],
})

const sendInvoice = defineAction("send-invoice", {
  description: "Email the invoice to its customer.",
})
  .on(Invoice)
  .params({
    message: { schema: "string", required: true, description: "Body of the email." },
    copyTo: { schema: ref(Customer) },
  })
  .writeback(async () => {})

const sales = defineGroup("sales")
const salesReader = defineRole("sales-reader", {
  grantedTo: [sales],
  grants: [can.view([Customer, Invoice, Payment]), can.apply(sendInvoice)],
})

// The reader sees Customer, Invoice and Payment, without the financial marking. Its docs must not
// mention AuditEntry (its doc, its team notes, its link into Invoice). Invoice's marked property
// stays listed, flagged restricted like the ontology API lists it, while the vector profile built
// from it is left out: searching it would be rejected. Payment's wildcard link keeps its declared
// `*` target, which the reader's view expands into every visible type, and adds no incoming links.
// Reproduce: drop `restrictedPropertyIds` from the render and the flag and filter disappear.
test("renders the reader's view of each type, merged with the team's docs", () => {
  const host = new SixbHost({
    ontology: [Customer, Invoice, Payment, AuditEntry],
    actions: [sendInvoice],
    models: { embedding: [embedding] },
    markings: [financial],
    groups: [sales],
    roles: [salesReader],
    agent: {
      ontologyDocs: {
        modules: [
          { path: "crm.ts", objectTypeIds: ["Customer", "Payment"] },
          { path: "billing/invoice.ts", objectTypeIds: ["Invoice"] },
          { path: "audit.ts", objectTypeIds: ["AuditEntry"] },
          { path: "index.ts", objectTypeIds: ["Customer", "Payment", "Invoice", "AuditEntry"] },
        ],
        docs: [
          { path: "billing/invoice.md", contents: "Invoices are numbered per year.\n" },
          { path: "audit.md", contents: "# Audit\n\nOnly auditors read this.\n" },
          { path: "conventions.md", contents: "Intro\n\n## Naming conventions\n" },
        ],
        scripts: [
          { path: "billing/scripts/export.py", contents: "print('export')\n", mode: 0o755 },
          { path: "billing/scripts/lib/util.py", contents: "" },
        ],
      },
    },
    ...createTestRuntimeDeps(),
  })
  const context = resolveAuthorizationContext({
    principal: { type: "user", id: "user-sales" },
    groupIds: ["sales"],
    roles: host.definitions.security.listResolvedRoles(),
  })
  const sixb = createTestSixb(host, { authorization: context })
  const clearance = resolveAgentPropertyClearance(host.definitions.ontology, {
    type: "principal",
    context,
  })

  const rendered = renderOntologyDocs({
    catalog: host.definitions.agent.ontologyDocs,
    objectTypes: sixb.objects.listTypes(),
    valueTypesById: sixb.objects.getValueTypesById(),
    actionsFor: (objectType) => sixb.actions.listForType(objectType),
    ...(clearance === undefined
      ? {}
      : {
          restrictedPropertyIds: (objectTypeId) => clearance.hiddenProperties(objectTypeId)?.ids,
        }),
  })

  const file = (path: string) =>
    rendered.files.find((candidate) => candidate.path === path)?.contents
  expect(rendered.files.map(({ path, mode }) => ({ path, mode }))).toEqual([
    { path: "billing/invoice.md", mode: undefined },
    { path: "billing/scripts/export.py", mode: 0o755 },
    { path: "billing/scripts/lib/util.py", mode: undefined },
    { path: "conventions.md", mode: undefined },
    { path: "crm/Customer.md", mode: undefined },
    { path: "crm/Payment.md", mode: undefined },
  ])
  expect(file("billing/invoice.md")).toBe(
    [
      "# Invoice — Customer invoice",
      "",
      "A bill sent to a customer.",
      "",
      "## Properties",
      "",
      "Restricted properties: this user is not cleared to read or query their values.",
      "",
      "| Property | Type | Query | Description |",
      "| --- | --- | --- | --- |",
      "| `id` | string (primary key) | filter: eq, in |  |",
      "| `status` | one of `draft`, `sent`, `paid` (required) | filter: eq, neq, in, exists; sort; facet | Lifecycle \\| state. |",
      "| `tags` | array of string | filter: contains |  |",
      "| `issuedAt` | timestamp | filter: eq, neq, lt, lte, gt, gte, in, exists; sort |  |",
      "| `summary` | string | — |  |",
      "| `internalNotes` | string (restricted) | — |  |",
      "",
      "## Vector search profiles",
      "",
      "| Profile | Sources |",
      "| --- | --- |",
      "| `content` | `summary` |",
      "",
      "## Links",
      "",
      "| Link | Target | Cardinality | Description | Target description |",
      "| --- | --- | --- | --- | --- |",
      "| `customer` | `Customer` | one | The billed customer. | A company we bill, e.g. a retailer. |",
      "",
      "## Incoming links",
      "",
      "Declared on other types; traverse them with direction `incoming`.",
      "",
      "| From | Link | Cardinality | Description |",
      "| --- | --- | --- | --- |",
      "| `Payment` | `invoice` | one |  |",
      "",
      "## Actions",
      "",
      "### `send-invoice`",
      "",
      "Email the invoice to its customer.",
      "",
      "| Param | Type | Required | Description |",
      "| --- | --- | --- | --- |",
      "| `message` | string | yes | Body of the email. |",
      "| `copyTo` | reference to `Customer` | no |  |",
      "",
      "## Project notes",
      "",
      "Invoices are numbered per year.",
      "",
    ].join("\n")
  )
  expect(file("crm/Customer.md")).toBe(
    [
      "# Customer",
      "",
      "A company we bill, e.g. a retailer. Synced nightly from the CRM.",
      "",
      "## Properties",
      "",
      "| Property | Type | Query | Description |",
      "| --- | --- | --- | --- |",
      "| `id` | string (primary key) | filter: eq, in | CRM identifier. |",
      "| `name` | string (required) | filter: eq, neq, in, exists; sort; text |  |",
      "| `segment` | one of `smb`, `enterprise` | filter: eq, neq, in, exists; facet |  |",
      "",
      "## Incoming links",
      "",
      "Declared on other types; traverse them with direction `incoming`.",
      "",
      "| From | Link | Cardinality | Description |",
      "| --- | --- | --- | --- |",
      "| `Invoice` | `customer` | one | The billed customer. |",
      "",
    ].join("\n")
  )
  expect(file("crm/Payment.md")).toBe(
    [
      "# Payment",
      "",
      "## Properties",
      "",
      "| Property | Type | Query | Description |",
      "| --- | --- | --- | --- |",
      "| `id` | string (primary key) | filter: eq, in |  |",
      "",
      "## Links",
      "",
      "| Link | Target | Cardinality | Description | Target description |",
      "| --- | --- | --- | --- | --- |",
      "| `invoice` | `Invoice` | one |  | A bill sent to a customer. |",
      "| `attachedTo` | `*` | many | Any record the payment documents. |  |",
      "",
    ].join("\n")
  )
  expect(file("conventions.md")).toBe("Intro\n\n## Naming conventions\n")
  expect(rendered.index).toEqual([
    {
      path: "billing/invoice.md",
      summary: "Invoice: A bill sent to a customer.",
      objectTypeId: "Invoice",
    },
    { path: "billing/scripts/", summary: "Scripts" },
    { path: "conventions.md", summary: "Naming conventions" },
    {
      path: "crm/Customer.md",
      summary: "Customer: A company we bill, e.g. a retailer.",
      objectTypeId: "Customer",
    },
    { path: "crm/Payment.md", summary: "Payment", objectTypeId: "Payment" },
  ])
})

// Red proof: drop `renderUserProperties` from `renderProperties`; the note line disappears.
test("tells the reader how to fill and match the user properties it can query", () => {
  const confidential = defineMarking("confidential")
  const Task = defineObjectType({
    id: "Task",
    name: "Task",
    properties: [
      prop("id", "string", { required: true, primary: true }),
      prop("assignee", ref.user(), { query: { searchable: true, filterable: true } }),
      prop("reviewers", { type: "array", items: ref.user() }),
      prop("approver", ref.user(), { markings: [confidential] }),
    ],
  })
  const host = new SixbHost({
    ontology: [Task, Customer],
    markings: [confidential],
    ...createTestRuntimeDeps(),
  })

  const rendered = renderOntologyDocs({
    catalog: host.definitions.agent.ontologyDocs,
    objectTypes: [Task, Customer],
    valueTypesById: new Map(),
    actionsFor: () => [],
    restrictedPropertyIds: (objectTypeId) =>
      objectTypeId === "Task" ? new Set(["approver"]) : undefined,
  })
  const doc = (objectTypeId: string) =>
    rendered.files.find(
      (file) => file.path === host.definitions.agent.ontologyDocs.docPathFor(objectTypeId)
    )?.contents ?? ""

  expect(doc("Task")).toContain(
    [
      "| `approver` | userRef (restricted) | — |  |",
      "",
      'User properties (`assignee`, `reviewers`) hold `{"type":"user","id":"<user-id>"}`. Find a member\'s id with `sixb users search <name>` or `sixb users get <email>`. In a query, `{"type":"currentUser"}` matches the requesting user.',
      "",
    ].join("\n")
  )
  expect(doc("Customer")).toStartWith("# Customer\n")
  expect(doc("Customer")).not.toContain("User properties")
})

// Red proof: drop `renderGroupProperties` from `renderProperties`; the note line disappears.
test("tells the reader how to fill and match the group properties it can read", () => {
  const Ticket = defineObjectType({
    id: "Ticket",
    name: "Ticket",
    properties: [
      prop("id", "string", { required: true, primary: true }),
      prop("team", ref.group(), { query: { searchable: true, filterable: true } }),
      prop("sharedWith", { type: "array", items: ref.group() }),
    ],
  })
  const host = new SixbHost({ ontology: [Ticket], ...createTestRuntimeDeps() })

  const rendered = renderOntologyDocs({
    catalog: host.definitions.agent.ontologyDocs,
    objectTypes: [Ticket],
    valueTypesById: new Map(),
    actionsFor: () => [],
    restrictedPropertyIds: () => undefined,
  })

  expect(rendered.files.map((file) => file.contents).join("\n")).toContain(
    'Group properties (`team`, `sharedWith`) hold `{"type":"group","id":"<group-id>"}`. List the project\'s groups with `sixb users groups`. In a query, `{"type":"currentGroups"}` matches the requesting user\'s groups: among the `values` of `in`, or as the `value` of `contains` on a list.'
  )
})

// Red proof: drop `renderArtifactProperties` from `renderProperties`; the note line disappears.
test("tells the reader how to fill the artifact properties it can read", () => {
  const Meeting = defineObjectType({
    id: "Meeting",
    name: "Meeting",
    properties: [
      prop("id", "string", { required: true, primary: true }),
      prop("kickoffDoc", ref.artifact(), { query: { searchable: true, filterable: true } }),
      prop("attachments", { type: "array", items: ref.artifact() }),
    ],
  })
  const host = new SixbHost({ ontology: [Meeting, Customer], ...createTestRuntimeDeps() })

  const rendered = renderOntologyDocs({
    catalog: host.definitions.agent.ontologyDocs,
    objectTypes: [Meeting, Customer],
    valueTypesById: new Map(),
    actionsFor: () => [],
  })
  const doc = (objectTypeId: string) =>
    rendered.files.find(
      (file) => file.path === host.definitions.agent.ontologyDocs.docPathFor(objectTypeId)
    )?.contents ?? ""

  expect(doc("Meeting")).toContain(
    [
      "| `kickoffDoc` | artifactRef | filter: eq, neq, in, exists |  |",
      "| `attachments` | array of artifactRef | — |  |",
      "",
      'Artifact properties (`kickoffDoc`, `attachments`) hold `{"type":"artifact","id":"<artifact-id>"}`. Write the id of an artifact you can change, such as one you published (`art_k3m9q2x7tp`).',
      "",
    ].join("\n")
  )
  expect(doc("Customer")).not.toContain("Artifact properties")
})

test("says what gives a computed property its value, unless the reader may not read it", () => {
  const Line = defineObjectType({
    id: "Line",
    name: "Line",
    properties: [
      prop("id", "string", { primary: true, required: true }),
      prop("minutes", "integer", { required: true }),
    ],
    computed: ({ p }) => [computed("hours", p.minutes.dividedBy(60))],
  })
  const host = new SixbHost({ ontology: [Line], ...createTestRuntimeDeps() })
  const catalog = host.definitions.agent.ontologyDocs
  const contents = (restricted: readonly string[]) =>
    renderOntologyDocs({
      catalog,
      objectTypes: [Line],
      valueTypesById: new Map(),
      actionsFor: () => [],
      restrictedPropertyIds: () => new Set(restricted),
    }).files.find((file) => file.path === catalog.docPathFor("Line"))?.contents ?? ""

  expect(contents([])).toContain("| `hours` | double (computed) |")
  expect(contents([])).toContain("- `hours` = minutes ÷ 60")
  expect(contents(["hours"])).not.toContain("minutes ÷ 60")
})
