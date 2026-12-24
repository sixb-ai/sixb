import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  type AuthorizablePrincipal,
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
import { InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// `sixb deploy --preview` asks production for the preview's copy, ships the branch's code itself,
// then says what it deployed. The project's CI does, with a service account's token. A branch worker
// makes the copy (`@sixb/branch-worker`): what it writes is written by hand here.

const projectId = "branch-previews"
const NAME = "feature/invoices"
const NAMESPACE = branchNamespaceName(NAME)
const NOW = new Date("2026-12-24T09:00:00.000Z")
const LOGIN = { user: "sixb_branch_ab12", password: "drawn-for-it" }

const ci = { type: "serviceAccount", id: "svc_ci" } as const
const bo = { type: "user", id: "usr_bo" } as const

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const roles = [
  defineRole("staff", {
    grantedTo: [defineGroup("staff")],
    grants: [can.view(Order), can.manage(project.source)],
  }),
  defineRole("sales", { grantedTo: [defineGroup("sales")], grants: [can.view(Order)] }),
]

afterEach(() => {
  setSystemTime()
})

async function deploy(overrides: Partial<SixbHostOptions> = {}) {
  setSystemTime(NOW)
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: groupsOf(roles),
    roles,
    ...createTestRuntimeDeps(),
    storage,
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    previewDomain: "shop-preview.dev",
    ...overrides,
  })

  await storage.auth.users.create({ projectId, id: bo.id, email: "bo@example.com" })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: bo.id,
    groupId: "staff",
    source: "manual",
  })
  return { host, storage }
}

/** `sixb.branches`, as this person or service account. */
function as(host: SixbHost, principal: AuthorizablePrincipal, groupId = "staff") {
  const authorization = resolveAuthorizationContext({
    principal,
    groupIds: [groupId],
    roles: host.definitions.security.listResolvedRoles(),
  })
  return createTestSixb(host, { authorization }).branches
}

const branchRow = (storage: InMemoryStorage) =>
  storage.hostedBranches.get({ projectId, name: NAME })

const previewCopy = async (storage: InMemoryStorage) =>
  (await storage.hostedBranches.listCopies({ projectId, branch: NAME })).find(
    (copy) => copy.holder.kind === "preview"
  )

const copyJob = async (storage: InMemoryStorage) =>
  storage.jobs.get({ projectId, kind: "branch.copy", key: (await previewCopy(storage))!.name })

/** Takes the job out of the way, as the worker that did it. */
async function workerDoesJob(storage: InMemoryStorage) {
  const claimed = await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })
  if (!claimed) throw new Error("No worker was asked for a copy.")

  const { kind, key, execution } = claimed
  await storage.jobs.complete({ projectId, kind, key, executionToken: execution.token })
}

/** Production's worker made the preview's copy. */
async function copyMade(storage: InMemoryStorage) {
  const copy = await previewCopy(storage)
  if (!copy) throw new Error("Nobody asked for the preview's copy.")
  await storage.hostedBranches.updateCopy(
    { projectId, name: copy.name, at: new Date() },
    { takenAt: new Date(), login: LOGIN }
  )
  return copy.name
}

/** A preview the project's CI deployed, on a copy of its own. */
async function deployedPreview(host: SixbHost, storage: InMemoryStorage) {
  await as(host, ci).previews.create(NAME)
  await copyMade(storage)
  await as(host, ci).previews.deployed(NAME, { commit: "9f2c1ab" })
}

const refusalOf = (asked: Promise<unknown>): Promise<string> =>
  asked.then(
    () => "It was not refused.",
    (error: unknown) => String(error)
  )

describe("a deployed preview", () => {
  test("opens on its copy once production made it, for the project's CI", async () => {
    const { host, storage } = await deploy()
    const { previews, get } = as(host, ci)

    expect(await previews.create(NAME)).toMatchObject({
      name: expect.stringMatching(/^feature\/invoices@[0-9a-f]{8}$/),
      holder: { kind: "preview" },
      requestedBy: ci,
      data: { state: "copying", startedAt: null },
    })
    expect((await get(NAME))?.createdBy).toEqual(ci)
    expect(await previews.open(NAME)).toMatchObject({
      status: "waiting",
      copy: { data: { state: "copying" } },
      retryAfterMs: 3_000,
    })

    const copy = await copyMade(storage)
    expect(await previews.open(NAME)).toEqual({
      status: "open",
      opened: {
        copy,
        branch: NAME,
        takenAt: NOW,
        login: LOGIN,
        key: (await branchRow(storage))!.key,
        url: `https://${NAMESPACE}.shop-preview.dev`,
      },
    })
  })

  // A copy waits for its job, so the two are written together. Guard check: drop
  // `requestBranchCopyWork` from `askForBranchCopy` (`branches/rows.ts`): the deploy waits for a
  // copy nobody makes; run `inBranchTransaction` on `runtime.storage` without a transaction: the
  // create that failed leaves its rows and its job behind.
  test("asks a worker for its copy, with the rows or not at all", async () => {
    const { host, storage } = await deploy()
    const { previews } = as(host, ci)

    // Everything was written, and the transaction fails to commit.
    const transaction = storage.transaction.bind(storage)
    storage.transaction = (run, options) =>
      transaction(async (tx) => {
        await run(tx)
        throw new Error("The database went away.")
      }, options)
    expect(await refusalOf(previews.create(NAME))).toContain("The database went away.")
    storage.transaction = transaction

    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
    expect(await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })).toBeNull()

    const { name } = await previews.create(NAME)
    expect(await copyJob(storage)).toMatchObject({ state: "waiting", payload: { copy: name } })
  })

  // Every deploy asks for the copy: one it has keeps what the preview wrote, and one that failed is
  // taken again. Guard checks: drop `copy.error !== null` from what `askForBranchCopy` asks again
  // for (`branches/rows.ts`): the copy stays failed; ask whatever the copy: each deploy discards
  // what the preview wrote.
  test("keeps its copy from one deploy to the next, unless it failed", async () => {
    const { host, storage } = await deploy()
    const { previews } = as(host, ci)
    const { name } = await previews.create(NAME)
    await workerDoesJob(storage)
    await copyMade(storage)

    expect(await previews.create(NAME)).toMatchObject({
      name,
      data: { state: "ready", takenAt: NOW },
    })
    expect((await copyJob(storage))?.state).toBe("done")

    await storage.hostedBranches.updateCopy(
      { projectId, name, at: NOW },
      { takenAt: null, error: "The lake could not be copied." }
    )
    expect(await previews.create(NAME)).toMatchObject({ name, data: { state: "copying" } })
    expect((await copyJob(storage))?.state).toBe("waiting")
  })

  test("needs production to branch its data, and a git branch name", async () => {
    const { host, storage } = await deploy({ lakeStorage: new InMemoryLakeStorage() })
    expect(await refusalOf(as(host, ci).previews.create(NAME))).toContain(
      "[Sixb] Branches need production's lake storage to branch its datasets: @sixb/ducklake."
    )
    expect(await refusalOf(as(host, ci).previews.create("../x"))).toContain("Invalid branch name")
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })

  // A failed copy is asked for again by `create`, once: a deploy waiting on `open` reads why it
  // failed and stops. Guard check: have `open` ask for it as `create` does.
  test("says its copy failed, rather than asking for another", async () => {
    const { host, storage } = await deploy()
    await as(host, ci).previews.create(NAME)
    const copy = (await previewCopy(storage))!
    await storage.hostedBranches.updateCopy(
      { projectId, name: copy.name, at: NOW },
      { error: "The lake could not be copied." }
    )

    expect(await as(host, ci).previews.open(NAME)).toMatchObject({
      status: "waiting",
      copy: { data: { state: "failed", error: "The lake could not be copied." } },
    })
    expect((await previewCopy(storage))?.error).toBe("The lake could not be copied.")
  })

  test("is listed with what it serves, and where", async () => {
    const { host, storage } = await deploy()
    await deployedPreview(host, storage)

    expect(await as(host, bo).get(NAME)).toMatchObject({
      deployment: { commit: "9f2c1ab", deployedAt: NOW, deployedBy: ci },
      previewUrl: `https://${NAMESPACE}.shop-preview.dev`,
    })
  })

  test("signs people in on its own origin", async () => {
    const { host, storage } = await deploy()
    await deployedPreview(host, storage)

    const asked: Request[] = []
    const answer = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      asked.push(new Request(input as URL, init))
      return Response.json({ code: "once" })
    }
    const fetching = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch)
    try {
      const { url } = await as(host, bo).signIn(NAME)
      expect(new URL(url).origin).toBe(`https://${NAMESPACE}.shop-preview.dev`)
      expect(new URL(asked[0]!.url).origin).toBe(`https://${NAMESPACE}.shop-preview.dev`)
      expect(await as(host, bo).signInCli(NAME)).toEqual({
        origin: `https://${NAMESPACE}.shop-preview.dev`,
        code: "once",
      })
    } finally {
      fetching.mockRestore()
    }
  })

  test("closes with its copy, and leaves people's", async () => {
    const { host, storage } = await deploy()
    const mine = await as(host, bo).copies.create(NAME)
    await deployedPreview(host, storage)

    await as(host, ci).previews.close(NAME)

    const copies = await storage.hostedBranches.listCopies({ projectId, branch: NAME })
    expect(copies.map(({ holder, wanted }) => ({ holder, wanted }))).toContainEqual({
      holder: { kind: "preview" },
      wanted: "deleted",
    })
    expect(copies.find((copy) => copy.name === mine.name)?.wanted).toBe("kept")
    expect((await branchRow(storage))?.deployment).toBeNull()

    // Taken down twice, or once its branch is gone, there is nothing left to do.
    await as(host, ci).previews.close(NAME)
    await as(host, ci).previews.close("feature/unknown")
  })

  // The branch was deleted, or its preview closed, while its code was on its way: the copy it runs
  // on is gone. Guard check: drop the copy's check from `deployed` (`branches/previews.ts`).
  test("is not taken for deployed on a copy that went meanwhile", async () => {
    const { host, storage } = await deploy()
    await as(host, ci).previews.create(NAME)
    await copyMade(storage)
    await as(host, ci).previews.close(NAME)

    const reported = as(host, ci).previews.deployed(NAME, { commit: "9f2c1ab" })
    expect(await refusalOf(reported)).toContain(
      `The copy the preview of '${NAME}' was deployed on is gone: deploy it again.`
    )
    expect((await branchRow(storage))?.deployment).toBeNull()
  })

  test("needs production to say where previews are served", async () => {
    const { host } = await deploy({ previewDomain: undefined })
    await as(host, ci).previews.create(NAME)

    expect(await refusalOf(as(host, ci).previews.open(NAME))).toContain(
      "Production does not know where previews are served"
    )
  })

  // It gets the copy's login and the key that signs people in. Guard check: read the rows through
  // `keptBranches()` rather than `managed()` in `branches/previews.ts`.
  test("is only for whoever manages the project's code", async () => {
    const { host, storage } = await deploy()
    await deployedPreview(host, storage)

    const { previews } = as(host, { type: "serviceAccount", id: "svc_sales" }, "sales")
    for (const asked of [
      previews.create(NAME),
      previews.open(NAME),
      previews.deployed(NAME, { commit: "0000000" }),
      previews.close(NAME),
    ]) {
      expect(await refusalOf(asked)).toContain("AuthorizationError")
    }
    expect((await branchRow(storage))?.deployment?.commit).toBe("9f2c1ab")
  })
})
