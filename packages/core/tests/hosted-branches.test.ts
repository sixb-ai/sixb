import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
  type SixbHostOptions,
} from "../src"
import { branchNamespaceName } from "../src/branches"
import { InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop: Bo manages orders; payroll is someone else's. What `sixb.branches` lets Bo ask for: a
// branch worker does the work (`@sixb/branch-worker`), and `branch-data.test.ts` covers the copy.

const projectId = "hosted-branches"
const BRANCH = { name: "feature/invoices" } as const

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("total", "integer")],
})

const Payslip = defineObjectType({
  id: "payslip",
  name: "Payslip",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const roles = [
  defineRole("staff", {
    grantedTo: [defineGroup("staff")],
    grants: [can.view(Order), can.manage(project.source)],
  }),
  defineRole("payroll", { grantedTo: [defineGroup("payroll")], grants: [can.view(Payslip)] }),
]

function hostOptions(overrides: Partial<SixbHostOptions> = {}): SixbHostOptions {
  return {
    id: projectId,
    ontology: [Order, Payslip],
    groups: groupsOf(roles),
    roles,
    source: { repository: "acme/shop" },
    ...createTestRuntimeDeps(),
    ...overrides,
  }
}

async function deploy(overrides: Partial<SixbHostOptions> = {}) {
  const host = new SixbHost(hostOptions({ storage: new InMemoryStorage(), ...overrides }))
  const auth = host.storage.auth

  await auth?.users.create({ projectId, id: "usr_bo", email: "bo@example.com" })
  await auth?.groupMemberships.upsert({
    projectId,
    userId: "usr_bo",
    groupId: "staff",
    source: "manual",
  })

  const trusted = createTestSixb(host)
  await trusted.objects(Order).upsert({ properties: { id: "ord-1", total: 120 } })
  await trusted.objects(Order).upsert({ properties: { id: "ord-2", total: 80 } })
  await trusted.objects(Payslip).upsert({ properties: { id: "pay-1" } })

  return host
}

function as(host: SixbHost, groupIds: readonly string[]) {
  const authorization: AuthorizationContext = resolveAuthorizationContext({
    principal: { type: "user", id: "usr_bo" },
    groupIds,
    roles: host.definitions.security.listResolvedRoles(),
  })
  return createTestSixb(host, { authorization })
}

describe("sixb.branches", () => {
  test("opens a branch once, with its own namespace and key, and keeps the key to production", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches

    const opened = await branches.start(BRANCH.name)
    const again = await branches.start(BRANCH.name)
    const row = await host.storage.hostedBranches?.get({ projectId, name: BRANCH.name })

    expect(opened).toMatchObject({
      name: BRANCH.name,
      wanted: "running",
      state: "stopped",
      createdBy: "usr_bo",
    })
    expect(opened).not.toHaveProperty("key")
    expect(row).toMatchObject({
      namespace: branchNamespaceName(BRANCH.name),
      // Drawn by the worker, with the sandbox it serves in.
      port: null,
      revision: 2,
    })
    expect(row?.key).toHaveLength(43)
    expect(again.openedAt.getTime()).toBeGreaterThanOrEqual(opened.openedAt.getTime())
    expect((await branches.list()).map((branch) => branch.name)).toEqual([BRANCH.name])
  })

  test("asks for a refresh, a stop and a delete", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.start(BRANCH.name)

    expect((await branches.refresh(BRANCH.name)).refreshRequestedAt).toBeInstanceOf(Date)
    expect((await branches.stop(BRANCH.name)).wanted).toBe("stopped")
    expect((await branches.delete(BRANCH.name)).wanted).toBe("deleted")

    for (const late of [branches.start, branches.refresh, branches.stop]) {
      const refused = await late(BRANCH.name).catch((error: unknown) => error)
      expect(String(refused)).toContain("is being deleted")
    }
    expect(String(await branches.stop("missing").catch((error: unknown) => error))).toContain(
      "There is no branch 'missing'"
    )
  })

  // Its machine failed, so the worker stopped it as failed. Opened again, it once kept that
  // failure while wanted running, which the Console reads as code that failed to start: "fix the
  // code and push". Red check: drop the `state: "stopped"` reset from `open`.
  test("starts a branch that failed and stopped over, without its old failure", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.start(BRANCH.name)
    await host.storage.hostedBranches?.update(
      { projectId, name: BRANCH.name, at: new Date() },
      { wanted: "stopped", state: "failed", error: { message: "The sandbox was lost." } }
    )

    expect(await branches.start(BRANCH.name)).toMatchObject({
      wanted: "running",
      state: "stopped",
      error: null,
    })
  })

  // A runtime whose code failed stays wanted, held by its worker: opening it again changes
  // nothing of what the worker reports. Red check: reset whatever `wanted` was, in `open`.
  test("leaves a running branch's failure to its worker", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.start(BRANCH.name)
    const failure = { message: "SyntaxError", file: "ontology/order.ts" }
    await host.storage.hostedBranches?.update(
      { projectId, name: BRANCH.name, at: new Date() },
      { state: "failed", error: failure }
    )

    expect(await branches.start(BRANCH.name)).toMatchObject({ state: "failed", error: failure })
  })

  // A stop read the row, then wrote over it after a delete landed: the branch came back stopped,
  // with its schema dropped under it.
  // Guard check: drop `revision` from the update in `want` (`branches/execution.ts`).
  test("never writes over a row that moved on after it was read", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.start(BRANCH.name)

    const rows = host.storage.hostedBranches!
    const update = rows.update.bind(rows)
    let raced = false
    rows.update = async (input, changes) => {
      if (!raced && changes.wanted === "stopped") {
        raced = true
        await update({ projectId, name: BRANCH.name, at: new Date() }, { wanted: "deleted" })
      }
      return update(input, changes)
    }

    const refused = await branches.stop(BRANCH.name).catch((error: unknown) => error)

    expect(String(refused)).toContain("is being deleted")
    expect((await rows.get({ projectId, name: BRANCH.name }))?.wanted).toBe("deleted")
  })

  // Guard check: drop `assertMayManageBranches` from `store` in `branches/execution.ts`.
  test("takes the console's grant", async () => {
    const host = await deploy()

    const refused = await as(host, ["payroll"])
      .branches.start(BRANCH.name)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("not allowed")
    expect(await host.storage.hostedBranches?.list({ projectId })).toEqual([])
  })

  test("needs a person, a repository and a git branch name", async () => {
    const noSource = await deploy({ source: undefined })
    const host = await deploy()

    expect(
      String(
        await as(noSource, ["staff"])
          .branches.start("x")
          .catch((e: unknown) => e)
      )
    ).toContain("name it with createSixb({ source: { repository } })")
    expect(
      String(
        await createTestSixb(host)
          .branches.start("x")
          .catch((e: unknown) => e)
      )
    ).toContain("A person opens a branch, not a service account")
    expect(
      String(
        await as(host, ["staff"])
          .branches.start("../x")
          .catch((e: unknown) => e)
      )
    ).toContain("Invalid branch name")
  })
})
