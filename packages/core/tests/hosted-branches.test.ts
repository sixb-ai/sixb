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
import { branchNamespaceName, openingRuntime } from "../src/branches"
import { InMemoryLakeStorage } from "../src/lake-storage"
import { type HostedBranchStorage, InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop: Bo manages orders; payroll is someone else's. What `sixb.branches` lets Bo ask for, of a
// branch and its preview: a branch worker does the work (`@sixb/branch-worker`), and
// `branch-copies.test.ts` covers the copies people and their agents run a branch on.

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
const workerWrites = (host: SixbHost, changes: Parameters<HostedBranchStorage["update"]>[1]) =>
  host.storage.hostedBranches!.update({ projectId, name: BRANCH.name, at: new Date() }, changes)

/** The preview's copy, which is the only one here. */
async function previewCopy(host: SixbHost) {
  const copies = await host.storage.hostedBranches!.listCopies({ projectId })
  expect(copies.map((copy) => copy.holder)).toEqual([{ kind: "preview" }])
  return copies[0]!
}

/** Writes over the preview's copy what a worker would, once it made it or failed to. */
async function copyWrites(
  host: SixbHost,
  changes: Parameters<HostedBranchStorage["updateCopy"]>[1]
) {
  const { name } = await previewCopy(host)
  return host.storage.hostedBranches!.updateCopy({ projectId, name, at: new Date() }, changes)
}

/** The worker's job for the preview's copy. */
const copyJob = async (host: SixbHost) =>
  host.storage.jobs.get({ projectId, kind: "branch.copy", key: (await previewCopy(host)).name })

/** Takes the job out of the way, as a worker that did it: the next one was asked for again. */
async function copyJobDone(host: SixbHost) {
  const claimed = await host.storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })
  if (!claimed) throw new Error("No worker was asked for the preview's copy.")

  const { kind, key, execution } = claimed
  await host.storage.jobs.complete({ projectId, kind, key, executionToken: execution.token })
}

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
      createdBy: { type: "user", id: "usr_bo" },
      copies: [
        {
          name: expect.stringMatching(/^feature\/invoices@[0-9a-f]{8}$/),
          branch: BRANCH.name,
          holder: { kind: "preview" },
          requestedBy: { type: "user", id: "usr_bo" },
          data: { state: "copying", startedAt: null },
          runtime: null,
        },
      ],
      claimed: false,
    })
    expect(created).not.toHaveProperty("key")
    expect(row).toMatchObject({
      namespace: branchNamespaceName(BRANCH.name),
      // Drawn by the worker, with the sandbox it serves in.
      port: null,
    })
    expect(row?.key).toHaveLength(43)
    expect(again.copies.map((copy) => copy.name)).toEqual(created.copies.map((copy) => copy.name))
    expect(again.openedAt.getTime()).toBeGreaterThanOrEqual(created.openedAt.getTime())
    expect((await branches.list()).map((branch) => branch.name)).toEqual([BRANCH.name])
  })

  test("asks for a start, a refresh, a stop and a delete", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    const [created] = (await branches.create(BRANCH.name)).copies
    await copyWrites(host, { takenAt: new Date(NOW.getTime() + 1_000) })
    setSystemTime(new Date(NOW.getTime() + 60_000))

    expect((await branches.start(BRANCH.name)).wanted).toBe("running")
    // The same copy, taken again: the preview runs on it already.
    expect((await branches.refresh(BRANCH.name)).copies).toMatchObject([
      { name: created?.name, data: { state: "copying", startedAt: null } },
    ])
    expect((await branches.stop(BRANCH.name)).wanted).toBe("stopped")
    expect((await branches.delete(BRANCH.name)).wanted).toBe("deleted")

    for (const late of [branches.create, branches.start, branches.refresh, branches.stop]) {
      const refused = await late(BRANCH.name).catch((error: unknown) => error)
      expect(String(refused)).toContain("is being deleted")
    }
    for (const missing of [branches.start, branches.refresh, branches.stop, branches.delete]) {
      const refused = await missing("missing").catch((error: unknown) => error)
      expect(String(refused)).toContain("There is no branch 'missing'. Create it first.")
    }
  })

  // A copy waits for its job, so the two are written together. Guard check: drop
  // `requestBranchCopyWork` from `askForBranchCopy` (`branches/rows.ts`): the preview waits for a
  // copy nobody makes; run `inBranchTransaction` on `runtime.storage` without a transaction: the
  // create that failed leaves its rows and its job behind.
  test("asks a worker for the preview's copy, with the rows or not at all", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    const rows = host.storage.hostedBranches!

    // Everything was written, and the transaction fails to commit.
    const transaction = host.storage.transaction.bind(host.storage)
    host.storage.transaction = (run, options) =>
      transaction(async (tx) => {
        await run(tx)
        throw new Error("The database went away.")
      }, options)
    const lost = await branches.create(BRANCH.name).catch((error: unknown) => error)

    expect(String(lost)).toContain("The database went away.")
    expect(await rows.list({ projectId })).toEqual([])
    expect(await host.storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })).toBeNull()

    host.storage.transaction = transaction
    await branches.create(BRANCH.name)
    expect(await copyJob(host)).toMatchObject({
      state: "waiting",
      payload: { copy: (await previewCopy(host)).name },
    })
  })

  // The preview's runtime is the worker's: it stops at its next word, with no one to ask. Guard
  // check: drop `runtime: endedRuntime(...)` from `askForBranchCopy` (`branches/rows.ts`): the
  // preview goes on over data being replaced.
  test("ends the preview's runtime when it takes a new copy, without refusing", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    const runtime = openingRuntime({ userId: "usr_bo", machine: "sandbox" }, NOW)
    await copyWrites(host, { takenAt: NOW, runtime })

    expect((await branches.refresh(BRANCH.name)).copies).toMatchObject([
      { data: { state: "copying" }, runtime: null },
    ])
    // Kept on the row: a worker leaves the data alone while it may still run.
    expect((await previewCopy(host)).runtime).toEqual({ ...runtime, endedAt: NOW })
  })

  // A branch is its data: it exists, and runs on a computer, with no repository and no sandbox.
  // Guard checks: refuse `create` for want of a sandbox, as `start` does (`branches/execution.ts`);
  // drop `refuseUnavailable` from `create`: a branch is written that nothing can copy.
  test("creates a branch without a repository or a sandbox, never without branched data", async () => {
    const bare = await deploy({ source: undefined, sandboxes: undefined })

    expect(await as(bare, ["staff"]).branches.create(BRANCH.name)).toMatchObject({
      name: BRANCH.name,
      wanted: "stopped",
      copies: [{ holder: { kind: "preview" }, data: { state: "copying" } }],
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

  // A copy that failed waits for someone to ask again: creating the branch does, and starting it,
  // which needs one. Neither touches a copy that is there. Guard checks: drop `copy.error !== null`
  // from what `askForBranchCopy` asks again for (`branches/rows.ts`): the copy stays failed; ask
  // whatever the copy: a start discards what the preview wrote.
  test("asks again for a copy that failed, and leaves one that didn't", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await copyJobDone(host)
    const takenAt = new Date(NOW.getTime() + 1_000)
    await copyWrites(host, { takenAt })

    for (const ask of [branches.create, branches.start]) {
      const [copy] = (await ask(BRANCH.name)).copies
      expect(copy?.data).toEqual({ state: "ready", takenAt })
    }
    expect((await copyJob(host))?.state).toBe("done")

    for (const ask of [branches.create, branches.start]) {
      await copyWrites(host, { takenAt: null, error: "The lake could not be branched." })

      expect((await ask(BRANCH.name)).copies).toMatchObject([
        { data: { state: "copying", startedAt: null } },
      ])
      expect((await copyJob(host))?.state).toBe("waiting")
      await copyJobDone(host)
    }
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

  // What the Console reads of a branch's copies, and of the worker it waits for. Guard checks: drop
  // the failed case from `copyData` (`branches/copy-execution.ts`): a failed copy reads as on its
  // way for good; read `claimed` from `owner` alone in `toBranchView` (`branches/execution.ts`): a
  // lapsed claim reads as held.
  test("says where its copy is, and whether a worker holds it", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    const dataOf = async () => (await branches.get(BRANCH.name))?.copies.map((copy) => copy.data)
    await branches.create(BRANCH.name)

    const startedAt = new Date(NOW.getTime() + 1_000)
    await copyWrites(host, { attempt: { id: "attempt-1", startedAt } })
    expect(await dataOf()).toEqual([{ state: "copying", startedAt }])

    const takenAt = new Date(NOW.getTime() + 2_000)
    await copyWrites(host, { attempt: null, takenAt })
    expect(await dataOf()).toEqual([{ state: "ready", takenAt }])

    await copyWrites(host, { takenAt: null, error: "The lake could not be branched." })
    expect(await dataOf()).toEqual([{ state: "failed", error: "The lake could not be branched." }])

    // Dropped, and dropping it failed once.
    await copyWrites(host, { wanted: "deleted", error: "The lake cannot drop." })
    expect(await dataOf()).toEqual([{ state: "deleting", error: "The lake cannot drop." }])

    // Its worker died: its claim lapses, and nobody holds the branch.
    const leaseExpiresAt = new Date(NOW.getTime() + 30_000)
    await workerWrites(host, { owner: "worker-1", leaseExpiresAt })
    expect((await branches.get(BRANCH.name))?.claimed).toBe(true)

    setSystemTime(new Date(NOW.getTime() + 31_000))
    expect((await branches.get(BRANCH.name))?.claimed).toBe(false)
  })

  // Guard check: hand `list` every copy without the `copy.branch === branch.name` filter
  // (`branches/execution.ts`): each branch lists the other's.
  test("lists each branch with its own copies", async () => {
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    await branches.create("feature/payroll")
    await branches.create(BRANCH.name)
    await branches.copies.create(BRANCH.name)

    const listed = (await branches.list()).map(({ name, copies }) => ({
      name,
      holders: copies.map((copy) => copy.holder.kind).sort(),
    }))

    expect(listed).toEqual([
      { name: BRANCH.name, holders: ["person", "preview"] },
      { name: "feature/payroll", holders: ["preview"] },
    ])
  })

  // A stop was just asked for: its sandbox still serves until its worker stops it, and nobody is
  // signed into a runtime on its way out. Guard check: drop the `wanted` refusal from `handOver`
  // (`branches/execution.ts`): production asks the stopped preview for a code.
  test("signs nobody into a preview that is not started", async () => {
    const host = await deploy()
    const branches = as(host, ["staff"]).branches
    await branches.create(BRANCH.name)
    await workerWrites(host, { state: "ready", url: "http://127.0.0.1:1" })

    for (const signIn of [branches.signIn, branches.signInCli]) {
      expect(String(await signIn(BRANCH.name).catch((error: unknown) => error))).toContain(
        `The preview of '${BRANCH.name}' does not run: start it first.`
      )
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

  // Guard check: drop `assertMayManageBranches` from `managed` in `branches/execution.ts`.
  test("takes the console's grant", async () => {
    const host = await deploy()

    const refused = await as(host, ["payroll"])
      .branches.create(BRANCH.name)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("not allowed")
    expect(await host.storage.hostedBranches?.list({ projectId })).toEqual([])
  })

  test("needs someone signed in, and a git branch name", async () => {
    const host = await deploy()

    expect(
      String(
        await createTestSixb(host)
          .branches.create("x")
          .catch((e: unknown) => e)
      )
    ).toContain("A person or a service account manages a branch's preview")
    expect(
      String(
        await as(host, ["staff"])
          .branches.create("../x")
          .catch((e: unknown) => e)
      )
    ).toContain("Invalid branch name")
  })
})
