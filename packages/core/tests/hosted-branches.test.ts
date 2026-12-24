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
  SixbHost,
  type SixbHostOptions,
} from "../src"
import { InMemoryBlobStorage } from "../src/blob-storage"
import { branchNamespaceName } from "../src/branches"
import { InMemoryLakeStorage } from "../src/lake-storage"
import { type HostedBranchStorage, InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop: Bo manages the project's code; payroll is someone else's. The branches `sixb.branches`
// shows Bo, and deletes: `branch-copies.test.ts` covers the copies people and their agents run a
// branch on, `branch-previews.test.ts` the ones its deployed previews do.

const projectId = "hosted-branches"
const BRANCH = { name: "feature/invoices" } as const
const NOW = new Date("2026-11-30T09:00:00.000Z")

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
    ...createTestRuntimeDeps(),
    // Production's providers branch what they hold.
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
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

/** The branch's copies, whoever holds them. */
const copiesOf = (host: SixbHost) =>
  host.storage.hostedBranches!.listCopies({ projectId, branch: BRANCH.name })

/** Writes over the preview's copy what a worker would, once it made it or failed to. */
async function copyWrites(
  host: SixbHost,
  changes: Parameters<HostedBranchStorage["updateCopy"]>[1]
) {
  const [copy] = await copiesOf(host)
  return host.storage.hostedBranches!.updateCopy(
    { projectId, name: copy!.name, at: new Date() },
    changes
  )
}

const jobOf = (host: SixbHost, copy: string) =>
  host.storage.jobs.get({ projectId, kind: "branch.copy", key: copy })

/** Takes every job out of the way, as the workers that did them. */
async function jobsDone(host: SixbHost) {
  for (;;) {
    const claimed = await host.storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })
    if (!claimed) return

    const { kind, key, execution } = claimed
    await host.storage.jobs.complete({ projectId, kind, key, executionToken: execution.token })
  }
}

const refusalOf = (asked: Promise<unknown>): Promise<string> =>
  asked.then(
    () => "It was not refused.",
    (error: unknown) => String(error)
  )

describe("sixb.branches", () => {
  // Guard check: hand `toBranchView` the row as it is (`branches/execution.ts`): the branch's key,
  // which lets anyone in, reaches whoever may list it.
  test("shows a branch once someone asked for a copy, and keeps its key to production", async () => {
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    expect(await branches.get(BRANCH.name)).toBeNull()

    const copy = await branches.copies.create(BRANCH.name)

    expect(await branches.get(BRANCH.name)).toEqual({
      name: BRANCH.name,
      createdBy: { type: "user", id: "usr_bo" },
      remoteCommit: null,
      deployment: null,
      previewUrl: null,
      copies: [copy],
    })
    expect(await rowOf(host)).toMatchObject({ namespace: branchNamespaceName(BRANCH.name) })
    expect((await rowOf(host))?.key).toHaveLength(43)
  })

  // Guard check: hand `list` every copy without the `copy.branch === branch.name` filter
  // (`branches/execution.ts`): each branch lists the other's.
  test("lists each branch with its own copies", async () => {
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    await branches.previews.create("feature/payroll")
    await branches.previews.create(BRANCH.name)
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

  // Guard check: drop the failed case from `copyData` (`branches/copy-execution.ts`): a failed copy
  // reads as on its way for good.
  test("says where a copy's data is", async () => {
    setSystemTime(NOW)
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    const dataOf = async () => (await branches.get(BRANCH.name))?.copies.map((copy) => copy.data)
    await branches.previews.create(BRANCH.name)
    expect(await dataOf()).toEqual([{ state: "copying", startedAt: null }])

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
  })

  // The row goes with its last copy, which a worker drops. Guard check: drop the loop over the
  // copies from `dropBranch` (`branches/rows.ts`): they stay, and so does the branch.
  test("deletes a branch by dropping everyone's copies", async () => {
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    const preview = await branches.previews.create(BRANCH.name)
    const mine = await branches.copies.create(BRANCH.name)
    await jobsDone(host)
    await copyWrites(host, { takenAt: NOW })

    await branches.delete(BRANCH.name)

    expect((await branches.get(BRANCH.name))?.copies.map((copy) => copy.data.state)).toEqual([
      "deleting",
      "deleting",
    ])
    for (const { name } of [preview, mine]) {
      expect(await jobOf(host, name)).toMatchObject({ state: "waiting", payload: { copy: name } })
    }

    expect(await refusalOf(branches.delete("missing"))).toContain("There is no branch 'missing'.")
  })

  // Asked for again before a worker dropped the last copy, the row is still there. Guard check:
  // drop `deployment: null` from `dropBranch` (`branches/rows.ts`): people are signed into a
  // preview whose data is gone.
  test("forgets a deleted branch's preview, even asked for again before it is gone", async () => {
    setSystemTime(NOW)
    const host = await deploy({ previewDomain: "shop-preview.dev" })
    const { branches } = as(host, ["staff"])
    await branches.previews.create(BRANCH.name)
    await copyWrites(host, { takenAt: NOW })
    await branches.previews.deployed(BRANCH.name, { commit: "9f2c1ab" })
    expect((await branches.get(BRANCH.name))?.previewUrl).not.toBeNull()

    await branches.delete(BRANCH.name)
    await branches.copies.create(BRANCH.name)

    expect(await branches.get(BRANCH.name)).toMatchObject({ deployment: null, previewUrl: null })
  })

  // Someone asked for a copy as the branch was being deleted: whoever does writes to its row. Guard
  // check: drop `if (!dropped) return null` from `dropBranch` (`branches/rows.ts`): it drops the
  // copies it can see, and says the branch is deleted while the new one keeps it.
  test("deletes a branch that moved on after it was read, once read again", async () => {
    const host = await deploy()
    const { branches } = as(host, ["staff"])
    await branches.previews.create(BRANCH.name)

    let attempts = 0
    const transaction = host.storage.transaction.bind(host.storage)
    host.storage.transaction = (run, options) => {
      attempts += 1
      if (attempts > 1) return transaction(run, options)

      return transaction((tx) => {
        const movedOn = { update: async () => null }
        const hostedBranches = Object.assign(Object.create(tx.hostedBranches!), movedOn)
        return run(Object.assign(Object.create(tx), { hostedBranches }))
      }, options)
    }
    await branches.delete(BRANCH.name)

    expect(attempts).toBe(2)
    expect((await copiesOf(host)).map((copy) => copy.wanted)).toEqual(["deleted"])
  })

  test("signs nobody into a branch with no deployed preview", async () => {
    const host = await deploy({ previewDomain: "shop-preview.dev" })
    const { branches } = as(host, ["staff"])
    await branches.previews.create(BRANCH.name)

    for (const signIn of [branches.signIn, branches.signInCli]) {
      expect(await refusalOf(signIn(BRANCH.name))).toContain(
        `'${BRANCH.name}' has no preview: deploy one with \`sixb deploy --preview ${BRANCH.name}\`.`
      )
    }
  })

  // Guard check: drop `assertMayManageBranches` from `managed` in `branches/execution.ts`.
  test("takes the console's grant", async () => {
    const host = await deploy()
    await as(host, ["staff"]).branches.previews.create(BRANCH.name)

    const { branches } = as(host, ["payroll"])
    for (const asked of [
      () => branches.list(),
      () => branches.get(BRANCH.name),
      () => branches.delete(BRANCH.name),
      () => branches.signIn(BRANCH.name),
    ]) {
      expect(await refusalOf(asked())).toContain("not allowed")
    }
    expect((await copiesOf(host)).map((copy) => copy.wanted)).toEqual(["kept"])
  })
})
