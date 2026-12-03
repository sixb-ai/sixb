import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  type AuthorizationContext,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
  resolveAuthorizationContext,
  type SandboxFactory,
  SixbHost,
  type SixbHostOptions,
} from "../src"
import { InMemoryBlobStorage } from "../src/blob-storage"
import { branchNamespaceName } from "../src/branches"
import { InMemoryLakeStorage } from "../src/lake-storage"
import { InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop: Bo manages orders; payroll is someone else's. What `sixb.branches` lets Bo ask for: a
// branch worker does the work (`@sixb/branch-worker`), and `branch-data.test.ts` covers the copy.

const projectId = "hosted-branches"
const BRANCH = { name: "feature/invoices" } as const
const NOW = new Date("2026-11-30T09:00:00.000Z")

/** A provider that runs branches: `sixb.branches` only says what is wanted, so none is created. */
const sandboxes: SandboxFactory = {
  runsBranches: true,
  supportsRequestCredentials: true,
  create: () => Promise.reject(new Error("sixb.branches runs no sandbox.")),
}

afterEach(() => {
  setSystemTime()
})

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
    // Production's providers branch what they hold, and its sandboxes run branches.
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    sandboxes,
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

const rowOf = (host: SixbHost) => host.storage.hostedBranches!.get({ projectId, name: BRANCH.name })

/** Writes over the branch's row what its worker would. */
const workerWrites = (
  host: SixbHost,
  changes: Parameters<NonNullable<SixbHost["storage"]["hostedBranches"]>["update"]>[1]
) => host.storage.hostedBranches!.update({ projectId, name: BRANCH.name, at: new Date() }, changes)

describe("sixb.branches", () => {
  test("creates a branch once, with its own namespace and key, and keeps the key to production", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches

    const created = await branches.create(BRANCH.name)
    const again = await branches.create(BRANCH.name)
    const row = await rowOf(host)

    // Its data is on its way; nothing runs it yet.
    expect(created).toMatchObject({
      name: BRANCH.name,
      wanted: "stopped",
      state: "stopped",
      createdBy: "usr_bo",
      data: { state: "copying" },
      claimed: false,
    })
    expect(created).not.toHaveProperty("key")
    expect(row).toMatchObject({
      namespace: branchNamespaceName(BRANCH.name),
      // Drawn by the worker, with the sandbox it serves in.
      port: null,
      revision: 2,
    })
    expect(row?.key).toHaveLength(43)
    expect(again.openedAt.getTime()).toBeGreaterThanOrEqual(created.openedAt.getTime())
    expect((await branches.list()).map((branch) => branch.name)).toEqual([BRANCH.name])
  })

  test("asks for a start, a refresh, a stop and a delete", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await workerWrites(host, { data: { takenAt: new Date(NOW.getTime() + 1_000) } })
    setSystemTime(new Date(NOW.getTime() + 60_000))

    expect((await branches.start(BRANCH.name)).wanted).toBe("running")
    expect((await branches.refresh(BRANCH.name)).data).toEqual({ state: "copying" })
    expect((await rowOf(host))?.copyRequestedAt).toEqual(new Date(NOW.getTime() + 60_000))
    expect((await branches.stop(BRANCH.name)).wanted).toBe("stopped")
    expect((await branches.delete(BRANCH.name)).wanted).toBe("deleted")

    for (const late of [branches.create, branches.start, branches.refresh, branches.stop]) {
      const refused = await late(BRANCH.name).catch((error: unknown) => error)
      expect(String(refused)).toContain("is being deleted")
    }
    expect(String(await branches.stop("missing").catch((error: unknown) => error))).toContain(
      "There is no branch 'missing'. Create it first."
    )
  })

  // A branch is its data: it exists, and runs on a computer, with no repository and no sandbox.
  // Guard checks: refuse `create` for want of a sandbox, as `start` does (`branches/execution.ts`);
  // drop `refuseUnavailable` from `create`: a branch is written that nothing can copy.
  test("creates a branch without a repository or a sandbox, never without branched data", async () => {
    const bare = await deploy({ source: undefined, sandboxes: undefined })

    expect(await as(bare, ["staff"]).branches.create(BRANCH.name)).toMatchObject({
      name: BRANCH.name,
      wanted: "stopped",
      data: { state: "copying" },
    })

    const unbranched = await deploy({ lakeStorage: new InMemoryLakeStorage() })
    const refused = await as(unbranched, ["staff"])
      .branches.create(BRANCH.name)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain(
      "[Sixb] Branches need production's lake storage to branch its datasets: @sixb/ducklake."
    )
    expect(await unbranched.storage.hostedBranches?.list({ projectId })).toEqual([])
  })

  // Guard checks: drop the sandbox's requirement from `start` (`branches/execution.ts`): the
  // branch is wanted running with nothing to run it; create the branch in `start`, as it once
  // did: a typo starts a branch of its own.
  test("starts only a branch that exists, with a sandbox to run it", async () => {
    const noSandbox = await deploy({ sandboxes: undefined })
    await as(noSandbox, ["staff"]).branches.create(BRANCH.name)

    const refused = await as(noSandbox, ["staff"])
      .branches.start(BRANCH.name)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain(
      "[Sixb] A branch's preview needs a sandbox factory: pass one to createSixb({ sandboxes })."
    )
    expect((await rowOf(noSandbox))?.wanted).toBe("stopped")

    const host = await deploy()
    const missing = await as(host, ["staff"])
      .branches.start("feature/invoice")
      .catch((error: unknown) => error)

    expect(String(missing)).toContain("There is no branch 'feature/invoice'. Create it first.")
    expect(await host.storage.hostedBranches?.list({ projectId })).toEqual([])
  })

  // A copy that failed waits for someone to ask again: creating the branch does, as a refresh
  // does; starting it leaves it to them. `sixb dev --branch` creates its branch at every run,
  // which leaves a copy that is there alone. Guard checks: drop the failed copy's changes from
  // `create` (`branches/execution.ts`): the branch stays failed; write them whatever the copy:
  // every run discards what the branch wrote.
  test("asks again for a copy that failed, and leaves one that didn't", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    const takenAt = new Date(NOW.getTime() + 1_000)
    await workerWrites(host, { data: { takenAt } })
    setSystemTime(new Date(NOW.getTime() + 60_000))

    expect((await branches.create(BRANCH.name)).data).toEqual({ state: "ready", takenAt })
    expect(await rowOf(host)).toMatchObject({ copyRequestedAt: NOW, copyError: null })

    const failed = { state: "failed", error: "The lake could not be branched." } as const
    await workerWrites(host, { data: null, copyError: failed.error })
    expect((await branches.start(BRANCH.name)).data).toEqual(failed)

    const at = new Date(NOW.getTime() + 120_000)
    setSystemTime(at)
    expect((await branches.create(BRANCH.name)).data).toEqual({ state: "copying" })
    expect(await rowOf(host)).toMatchObject({ copyRequestedAt: at, copyError: null })
  })

  // Its machine failed, so the worker stopped it as failed. Started again, it once kept that
  // failure while wanted running, which the Console reads as code that failed to start: "fix the
  // code and push". Red check: drop the `state: "stopped"` reset from `start`.
  test("starts a branch that failed and stopped over, without its old failure", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await branches.start(BRANCH.name)
    await workerWrites(host, {
      wanted: "stopped",
      state: "failed",
      error: { message: "The sandbox was lost." },
    })

    expect(await branches.start(BRANCH.name)).toMatchObject({
      wanted: "running",
      state: "stopped",
      error: null,
    })
  })

  // A runtime whose code failed stays wanted, held by its worker: starting it again changes
  // nothing of what the worker reports. Red check: reset whatever `wanted` was, in `start`.
  test("leaves a running branch's failure to its worker", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await branches.start(BRANCH.name)
    const failure = { message: "SyntaxError", file: "ontology/order.ts" }
    await workerWrites(host, { state: "failed", error: failure })

    expect(await branches.start(BRANCH.name)).toMatchObject({ state: "failed", error: failure })
  })

  // What the Console reads of a branch's copy, and of the worker it waits for. Guard checks: drop
  // the failed case from `dataView` (`branches/execution.ts`): a failed copy reads as on its way
  // for good; read `claimed` from `owner` alone in `toBranchView`: a lapsed claim reads as held.
  test("says where its copy is, and whether a worker holds it", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    const takenAt = new Date(NOW.getTime() + 1_000)

    await workerWrites(host, {
      data: { takenAt },
      owner: "worker-1",
      leaseExpiresAt: new Date(NOW.getTime() + 30_000),
    })
    expect(await branches.get(BRANCH.name)).toMatchObject({
      data: { state: "ready", takenAt },
      claimed: true,
    })

    // Its worker died: its claim lapses, and nobody holds the branch.
    setSystemTime(new Date(NOW.getTime() + 31_000))
    expect((await branches.get(BRANCH.name))?.claimed).toBe(false)

    expect((await branches.refresh(BRANCH.name)).data).toEqual({ state: "copying" })

    await workerWrites(host, { data: null, copyError: "The lake could not be branched." })
    expect((await branches.get(BRANCH.name))?.data).toEqual({
      state: "failed",
      error: "The lake could not be branched.",
    })
  })

  // A stop was just asked for: its sandbox still serves until its worker stops it, and nobody is
  // signed into a runtime on its way out, whoever's computer runs the branch meanwhile; once
  // started, the computer holding it is what stands in the way. Guard checks: drop the `wanted`
  // refusal from `handOver` (`branches/execution.ts`): production asks the stopped branch for a
  // code; check the lease before it, as `handOver` once did: the stopped branch a computer holds
  // reads as theirs to give back, not as one to start.
  test("signs nobody into a branch whose sandbox is not started", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await workerWrites(host, { state: "ready", url: "http://127.0.0.1:1" })
    const signIns = [branches.signIn, branches.signInCli]

    for (const signIn of signIns) {
      expect(String(await signIn(BRANCH.name).catch((error: unknown) => error))).toContain(
        `Branch '${BRANCH.name}' does not run in its sandbox: start it first.`
      )
    }

    // Bo's computer runs it.
    const at = new Date()
    await workerWrites(host, {
      attachment: {
        id: "att_1",
        secretHash: "s".repeat(64),
        userId: "usr_bo",
        machine: "bo-laptop",
        attachedAt: at,
        expiresAt: new Date(at.getTime() + 60_000),
        revokedAt: null,
      },
    })
    for (const signIn of signIns) {
      expect(String(await signIn(BRANCH.name).catch((error: unknown) => error))).toContain(
        "start it first."
      )
    }

    await branches.start(BRANCH.name)
    for (const signIn of signIns) {
      expect(await signIn(BRANCH.name).catch((error: unknown) => error)).toMatchObject({
        code: "branch.attached",
      })
    }
  })

  // A stop read the row, then wrote over it after a delete landed: the branch came back stopped,
  // with its schema dropped under it.
  // Guard check: drop `revision` from the update in `want` (`branches/execution.ts`).
  test("never writes over a row that moved on after it was read", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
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
      .branches.create(BRANCH.name)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("not allowed")
    expect(await host.storage.hostedBranches?.list({ projectId })).toEqual([])
  })

  test("needs a person and a git branch name", async () => {
    const host = await deploy()

    expect(
      String(
        await createTestSixb(host)
          .branches.create("x")
          .catch((e: unknown) => e)
      )
    ).toContain("A person creates a branch, not a service account")
    expect(
      String(
        await as(host, ["staff"])
          .branches.create("../x")
          .catch((e: unknown) => e)
      )
    ).toContain("Invalid branch name")
  })
})
