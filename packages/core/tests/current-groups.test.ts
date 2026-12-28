import { describe, expect, test } from "bun:test"
import {
  type AuthorizablePrincipal,
  can,
  currentGroups,
  currentUser,
  defineGroup,
  defineObjectType,
  defineRole,
  groupRef,
  prop,
  ref,
  type Sixb,
  SixbHost,
  userRef,
} from "../src"
import { agentServiceAccountId } from "../src/agents/authority"
import { restoreAgentExecutionScope } from "../src/execution/agent"
import {
  createAuthorizedObjectReader,
  objectReadersIn,
} from "../src/execution/authorized-object-reader"
import { bindDurablePrimitiveExecution } from "../src/execution/primitive"
import { ReaderGroups } from "../src/execution/reader-groups"
import { createTestingScope } from "../src/execution/scopes"
import type { OntologyRegistry } from "../src/ontology"
import {
  createTestAutomaticWorkflowExecution,
  createTestSixb,
  createTestWorkflowExecution,
} from "../src/testing"
import { contextIn } from "./helpers/view-conditions"
import { createTestRuntimeDeps, waitFor } from "./test-runtime-deps"

// A service desk: a ticket belongs to one team, and may be shared with others. One role serves
// every team, since the ticket names its own.

const projectId = "current-groups"
const filterable = { query: { searchable: true, filterable: true } } as const

const Ticket = defineObjectType({
  id: "ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", {
      required: true,
      primary: true,
      query: { searchable: true, sortable: true },
    }),
    prop("team", ref.group(), { nullable: true, ...filterable }),
    prop("sharedWith", { type: "array", items: ref.group() }, filterable),
    prop("owner", ref.user(), { nullable: true, ...filterable }),
  ],
})

const support = defineGroup("support")
const field = defineGroup("field")
const billing = defineGroup("billing")
const staff = defineGroup("staff")
const auditors = defineGroup("auditors")
const groups = [support, field, billing, staff, auditors]

const roles = [
  defineRole("desk", {
    grantedTo: [staff],
    grants: [
      can
        .view(Ticket)
        .where((ticket) =>
          ticket.or(
            ticket.p.team.in(currentGroups()),
            ticket.p.sharedWith.contains(currentGroups()),
            ticket.p.owner.eq(currentUser())
          )
        ),
    ],
  }),
  defineRole("audit", { grantedTo: [auditors], grants: [can.view(Ticket)] }),
]

const alice = userRef("usr_alice")
const bot = { type: "serviceAccount", id: "svc_desk" } as const

async function deploy(options: { readonly without?: string } = {}) {
  const deps = createTestRuntimeDeps()
  const hostWith = (defined: typeof groups) =>
    new SixbHost({ id: projectId, ontology: [Ticket], groups: defined, roles, ...deps })
  const host = hostWith(groups)

  const auth = deps.storage.auth
  await auth.users.create({ projectId, id: alice.id, email: "alice@example.com" })
  await auth.serviceAccounts.create({ projectId, id: bot.id, name: "Desk" })
  for (const groupId of ["staff", "field"]) {
    await auth.groupMemberships.upsert({ projectId, userId: alice.id, groupId, source: "manual" })
  }
  await auth.serviceAccountGroupMemberships.upsert({
    projectId,
    serviceAccountId: bot.id,
    groupId: "billing",
    source: "manual",
  })

  const trusted = createTestSixb(host)
  const tickets = [
    { id: "t-billing", team: groupRef(billing) },
    { id: "t-field", team: groupRef(field) },
    { id: "t-none", team: null },
    { id: "t-owned", owner: alice },
    { id: "t-shared", team: groupRef(billing), sharedWith: [support, field].map(groupRef) },
    { id: "t-support", team: groupRef(support) },
  ]
  for (const properties of tickets) await trusted.objects(Ticket).upsert({ properties })

  return options.without === undefined
    ? host
    : hostWith(groups.filter((group) => group.id !== options.without))
}

const ids = (rows: readonly { readonly primaryId: string }[]) =>
  rows.map((row) => row.primaryId).sort()

async function seenBy(
  host: SixbHost,
  groupIds: readonly string[],
  principal: AuthorizablePrincipal = alice
): Promise<string[]> {
  const sixb = createTestSixb(host, { authorization: contextIn(host, groupIds, principal) })
  return ids((await sixb.objects(Ticket).list()).objects)
}

/** The tickets a query for "my teams' tickets" returns. */
async function ofMyTeams(sixb: Pick<Sixb, "objects">): Promise<string[]> {
  const page = await sixb
    .objects(Ticket)
    .query()
    .where((ticket) => ticket.p.team.in(currentGroups()))
    .list()
  return ids(page.objects)
}

describe("a role's condition on currentGroups()", () => {
  test("shows each member the objects that name one of their groups, alone or in a list", async () => {
    const host = await deploy()

    expect(await seenBy(host, ["staff"])).toEqual(["t-owned"])
    expect(await seenBy(host, ["staff", "field"])).toEqual(["t-field", "t-owned", "t-shared"])
    expect(await seenBy(host, ["staff", "support", "field"])).toEqual([
      "t-field",
      "t-owned",
      "t-shared",
      "t-support",
    ])
    expect(await seenBy(host, ["auditors"])).toHaveLength(6)
  })

  test("counts a service account's groups, unlike currentUser()", async () => {
    const host = await deploy()

    expect(await seenBy(host, ["staff", "billing"], bot)).toEqual(["t-billing", "t-shared"])
    expect(await seenBy(host, ["staff"], bot)).toEqual([])
  })

  // Guard: `ReaderGroups.defined`. Map every group id to a reference instead, and members of a
  // group the code removed keep reading what still names it, though no one can manage it any more.
  test("no longer matches a group the code removed", async () => {
    const host = await deploy({ without: "field" })

    expect(await seenBy(host, ["staff", "field"])).toEqual(["t-owned"])
    expect(await seenBy(host, ["auditors"])).toHaveLength(6)
  })

  // Guard: `withClearance` hands the groups on. Without them this reader is in none, and a negated
  // condition then shows it every ticket.
  test("still knows its reader inside a transaction, where a negation would show everything", async () => {
    const host = await deploy()
    const others = new SixbHost({
      id: projectId,
      ontology: [Ticket],
      groups,
      roles: [
        defineRole("others", {
          grantedTo: [staff],
          grants: [
            can.view(Ticket).where((ticket) => ticket.not(ticket.p.team.in(currentGroups()))),
          ],
        }),
      ],
      storage: host.storage,
      broker: host.broker,
      blobStorage: host.blobStorage,
      lakeStorage: host.lakeStorage,
    })
    const reader = createAuthorizedObjectReader({
      scope: createTestingScope({ projectId, context: contextIn(others, ["staff", "billing"]) }),
      ontology: others.definitions.ontology as OntologyRegistry,
      objectStorage: others.storage.objects,
      groups: new ReaderGroups({ projectId, groups: others.definitions.security }),
    })

    const inTransaction = (await objectReadersIn(reader))(others.storage.objects)
    const visible = ids((await inTransaction.list({ objectTypeId: Ticket.id })).objects)
    expect(visible).toEqual(["t-field", "t-none", "t-owned", "t-support"])
  })

  test("decides which events are delivered", async () => {
    const host = await deploy()
    const reader = (groupIds: readonly string[]) =>
      createTestSixb(host, { authorization: contextIn(host, groupIds) })
    const created = async (groupIds: readonly string[]) => {
      const events = await reader(groupIds).events.read()
      return events
        .flatMap((event) => (event.topic === "objects" ? [event.payload.primaryId] : []))
        .sort()
    }

    await waitFor(
      () => created(["auditors"]),
      (events) => events.length === 6
    )
    expect(await created(["staff", "support"])).toEqual(["t-shared", "t-support"])
    expect(await created(["staff"])).toEqual([])
  })
})

describe("a query on currentGroups()", () => {
  test("matches the groups the reader's credential holds, not every one they are in", async () => {
    const host = await deploy()
    const readerIn = (groupIds: readonly string[]) =>
      createTestSixb(host, { authorization: contextIn(host, ["auditors", ...groupIds]) })

    expect(await ofMyTeams(readerIn(["support"]))).toEqual(["t-support"])
    expect(await ofMyTeams(readerIn(["support", "billing"]))).toEqual([
      "t-billing",
      "t-shared",
      "t-support",
    ])
    // Alice is in `field`, which an access token limited to `auditors` leaves out.
    expect(await ofMyTeams(readerIn([]))).toEqual([])
  })

  test("filters counts, and negates to everything else", async () => {
    const host = await deploy()
    const sixb = createTestSixb(host, {
      authorization: contextIn(host, ["auditors", "support"]),
    })
    const query = () => sixb.objects(Ticket).query()

    expect(
      await query()
        .where((ticket) => ticket.p.team.in(currentGroups()))
        .count()
    ).toBe(1)
    expect(
      await query()
        .where((ticket) => ticket.not(ticket.p.team.in(currentGroups())))
        .count()
    ).toBe(5)
    expect(
      await query()
        .where((ticket) => ticket.p.team.in([currentGroups(), groupRef(field)]))
        .count()
    ).toBe(2)
  })

  // Guard: the storage read of `requestingGroups` in object-reader-security.ts. Return the
  // authority's own groups instead, and a workflow matches no one.
  test("inside a workflow, matches the groups of whoever requested it", async () => {
    const host = await deploy()
    const workflowFor = async (runId: string, requestedBy?: AuthorizablePrincipal) => {
      const executionId = requestedBy
        ? await createTestWorkflowExecution(host.storage.executions, {
            projectId,
            workflowId: "digest",
            runId,
            requestedBy,
          })
        : await createTestAutomaticWorkflowExecution(host.storage.executions, {
            projectId,
            workflowId: "digest",
            runId,
            source: { type: "schedule", eventId: "evt_nightly" },
          })
      const execution = await host.storage.executions.getById({ projectId, id: executionId })
      if (!execution) throw new Error("Expected the workflow's execution.")

      return bindDurablePrimitiveExecution(host, {
        execution,
        primitive: { kind: "workflow", id: "digest", runId },
      }).sixb
    }

    expect(await ofMyTeams(await workflowFor("run-alice", alice))).toEqual(["t-field"])
    expect(await ofMyTeams(await workflowFor("run-bot", bot))).toEqual(["t-billing", "t-shared"])
    expect(await ofMyTeams(await workflowFor("run-schedule"))).toEqual([])
  })

  test("in an agent task, matches the requester's groups, never the task's own", async () => {
    const host = await deploy()
    const principal = { type: "serviceAccount", id: agentServiceAccountId("desk") } as const
    const sixb = createTestSixb({
      id: projectId,
      withScope: () =>
        host.withScope(
          restoreAgentExecutionScope({
            actorId: "desk",
            runId: "agent-run-1",
            authorization: {
              type: "principal",
              context: contextIn(host, ["auditors", "support"], principal),
            },
            execution: {
              id: "agent-execution-1",
              projectId,
              requestedBy: alice,
              requesterGroupIds: [],
              executor: { type: "agent", runId: "agent-run-1" },
              source: { type: "execution", executionId: "request-execution-1" },
              correlationId: "agent-correlation-1",
              authorizationRef: { type: "principal", principal },
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
            },
          })
        ),
    })

    expect(await ofMyTeams(sixb)).toEqual(["t-field"])
  })

  test("matches no one while auth is disabled", async () => {
    expect(await ofMyTeams(createTestSixb(await deploy()))).toEqual([])
  })
})
