import { describe, expect, test } from "bun:test"
import {
  type AuthorizablePrincipal,
  type CurrentUser,
  can,
  defineAction,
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
import { drainActionRuns } from "../src/actions"
import { bindDurablePrimitiveExecution } from "../src/execution/primitive"
import {
  createTestAutomaticWorkflowExecution,
  createTestSixb,
  createTestWorkflowExecution,
} from "../src/testing"
import { contextIn } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A service desk: a ticket may be closed by its assignee, by its team, and by any manager.
// `requestedBy`, which says who requested a run and nothing else, has its own tests in
// `action-requester.test.ts`.

const projectId = "action-user-test"

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("assignee", ref.user(), { nullable: true }),
    prop("team", ref.group(), { nullable: true }),
    prop("closedBy", ref.user(), { nullable: true }),
  ],
})

const staff = defineGroup("staff")
const field = defineGroup("field")
const billing = defineGroup("billing")
const managers = defineGroup("managers")

const alice = userRef("usr_alice")
const bob = userRef("usr_bob")
const bot = { type: "serviceAccount", id: "sa_bot" } as const

const REFUSED = "Only the ticket's assignee, its team or a manager can close it."

function defineCloseTicket(seen: (CurrentUser | null)[]) {
  return defineAction("closeTicket")
    .on(Ticket)
    .params({})
    .validate(({ target, user }) => {
      seen.push(user)

      const { assignee, team } = target.properties
      if (user?.is(assignee) || user?.inGroup(team) || user?.inGroup(managers)) return

      return { error: REFUSED }
    })
    .writeback(({ user }) => {
      seen.push(user)
    })
    .edits(({ objects, subject, user }) => {
      seen.push(user)

      objects(Ticket).byId(subject.primaryId).update({ closedBy: user })
    })
    .effects(({ user }) => {
      seen.push(user)
    })
}

async function setup() {
  const seen: (CurrentUser | null)[] = []
  const closeTicket = defineCloseTicket(seen)
  const deps = createTestRuntimeDeps()
  const host = new SixbHost({
    id: projectId,
    ontology: [Ticket],
    actions: [closeTicket],
    groups: [staff, field, billing, managers],
    roles: [
      defineRole("desk", {
        grantedTo: [staff],
        grants: [can.view(Ticket), can.apply([closeTicket])],
      }),
    ],
    onError: () => {},
    ...deps,
  })

  const { auth } = deps.storage
  await auth.users.create({
    projectId,
    id: alice.id,
    email: "alice@example.com",
    displayName: "Alice",
  })
  await auth.users.create({ projectId, id: bob.id, email: "bob@example.com" })
  await auth.serviceAccounts.create({ projectId, id: bot.id, name: "Bot" })
  for (const group of [staff, field]) {
    await auth.groupMemberships.upsert({
      projectId,
      userId: alice.id,
      groupId: group.id,
      source: "manual",
    })
  }

  const trusted = createTestSixb(host)
  for (const properties of [
    { id: "assigned", assignee: alice },
    { id: "of-her-team", team: groupRef(field) },
    { id: "of-another", assignee: bob, team: groupRef(billing) },
    { id: "unassigned" },
  ]) {
    await trusted.objects(Ticket).upsert({ properties })
  }

  return { host, seen }
}

/** The SDK a request binds, with the groups its session or access token holds. */
function requestAs(
  host: SixbHost,
  groups: readonly { readonly id: string }[],
  principal: AuthorizablePrincipal = alice
) {
  const authorization = contextIn(
    host,
    groups.map((group) => group.id),
    principal
  )
  return createTestSixb(host, { authorization })
}

function close(sixb: Pick<Sixb, "objects">, id: string) {
  return sixb.objects(Ticket).requestAction({ id, actionId: "closeTicket", params: {} })
}

/** The tickets the rule lets this requester close, each on its own run. */
async function closable(sixb: Pick<Sixb, "objects">): Promise<string[]> {
  const closed: string[] = []

  for (const id of ["assigned", "of-her-team", "of-another", "unassigned"]) {
    const run = await close(sixb, id)
    if (run.status === "succeeded") closed.push(id)
    else expect(run.error).toMatchObject({ code: "action.rejected", message: REFUSED })
  }

  return closed
}

describe("user", () => {
  test("is the person who requested the run, in every phase, and stores as a reference", async () => {
    const { host, seen } = await setup()

    const run = await close(requestAs(host, [staff, field]), "assigned")
    await drainActionRuns(host, 5_000)

    expect(run.status).toBe("succeeded")
    expect(seen.map((user) => [user?.id, user?.email, user?.displayName, user?.groupIds])).toEqual(
      Array(4).fill([alice.id, "alice@example.com", "Alice", ["staff", "field"]])
    )

    expect(seen.every((user) => Object.isFrozen(user))).toBe(true)

    const ticket = await createTestSixb(host).objects(Ticket).get("assigned")
    expect(ticket?.properties.closedBy).toStrictEqual({ ...alice })
  })

  test("decides on the target's users and groups", async () => {
    const { host } = await setup()

    expect(await closable(requestAs(host, [staff, field]))).toEqual(["assigned", "of-her-team"])
  })

  test("decides on a group of the project", async () => {
    const { host } = await setup()

    expect(await closable(requestAs(host, [staff, managers]))).toHaveLength(4)
  })

  // Guard: in `requestAction`, resolve the user from the run's own reader, whose authority is
  // trusted, and Alice closes her team's ticket with a token that leaves the team out.
  test("has only the groups of the access token they use", async () => {
    const { host } = await setup()

    expect(await closable(requestAs(host, [staff]))).toEqual(["assigned"])
  })

  test("is null for a service account", async () => {
    const { host, seen } = await setup()

    expect(await closable(requestAs(host, [staff, managers], bot))).toEqual([])
    expect(new Set(seen)).toEqual(new Set([null]))
  })

  test("is the person who started the workflow whose step requests the action", async () => {
    const { host } = await setup()
    const executionId = await createTestWorkflowExecution(host.storage.executions, {
      projectId,
      workflowId: "close",
      runId: "wfrun_1",
      requestedBy: alice,
    })

    expect(await closable(await workflowSixb(host, executionId))).toEqual([
      "assigned",
      "of-her-team",
    ])
  })

  test("is null for an action a scheduled workflow requests", async () => {
    const { host, seen } = await setup()
    const executionId = await createTestAutomaticWorkflowExecution(host.storage.executions, {
      projectId,
      workflowId: "close",
      runId: "wfrun_1",
      source: { type: "schedule", eventId: "evt_nightly" },
    })

    expect(await closable(await workflowSixb(host, executionId))).toEqual([])
    expect(new Set(seen)).toEqual(new Set([null]))
  })
})

/** The SDK a step of the `close` workflow gets, in the run this execution belongs to. */
async function workflowSixb(host: SixbHost, executionId: string) {
  const execution = await host.storage.executions.getById({ projectId, id: executionId })
  if (!execution) throw new Error(`Expected workflow execution '${executionId}'.`)

  return bindDurablePrimitiveExecution(host, {
    execution,
    primitive: { kind: "workflow", id: "close", runId: "wfrun_1" },
  }).sixb
}
