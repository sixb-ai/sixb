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
  await as(host, ci).create(NAME)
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
    const { previews, create } = as(host, ci)

    expect(await create(NAME)).toMatchObject({ createdBy: ci, copies: [{ requestedBy: ci }] })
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

  // A failed copy is asked for again by `create`, once: a deploy waiting on `open` reads why it
  // failed and stops. Guard check: have `open` ask for it as `create` does.
  test("says its copy failed, rather than asking for another", async () => {
    const { host, storage } = await deploy()
    await as(host, ci).create(NAME)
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
      wanted: "stopped",
      deployment: { commit: "9f2c1ab", deployedAt: NOW, deployedBy: ci },
      previewUrl: `https://${NAMESPACE}.shop-preview.dev`,
    })
  })

  // Guard check: read `branch.url` in `servedPreview` (`branches/execution.ts`) whatever runs the
  // preview: a deployed one has none.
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

  // Its copy is the one its processes run on: taken again under them, they would lose it without a
  // deploy. Guard check: drop `refuseDeployed` from `refresh` (`branches/execution.ts`).
  test("starts and changes copies with its deploy only", async () => {
    const { host, storage } = await deploy()
    await deployedPreview(host, storage)

    expect(await refusalOf(as(host, bo).refresh(NAME))).toContain(
      `The preview of '${NAME}' is deployed: deploy it on a new copy with \`sixb deploy --preview ${NAME} --refresh\`.`
    )
    expect(await refusalOf(as(host, bo).start(NAME))).toContain("is deployed: it needs no start.")
    expect((await previewCopy(storage))?.takenAt).toEqual(NOW)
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
    await as(host, ci).create(NAME)
    await copyMade(storage)
    await as(host, ci).previews.close(NAME)

    const reported = as(host, ci).previews.deployed(NAME, { commit: "9f2c1ab" })
    expect(await refusalOf(reported)).toContain(
      `The copy the preview of '${NAME}' was deployed on is gone: deploy it again.`
    )
    expect((await branchRow(storage))?.deployment).toBeNull()
  })

  // Guard check: drop the `wanted` check from `open`: a sandbox and a deployment write to one copy.
  test("never shares its copy with a sandbox", async () => {
    const { host, storage } = await deploy()
    await as(host, ci).create(NAME)
    await copyMade(storage)
    await storage.hostedBranches.update({ projectId, name: NAME, at: NOW }, { wanted: "running" })

    expect(await refusalOf(as(host, ci).previews.open(NAME))).toContain(
      "runs in a sandbox, on the same copy: stop it first."
    )
  })

  test("needs production to say where previews are served", async () => {
    const { host } = await deploy({ previewDomain: undefined })
    await as(host, ci).create(NAME)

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
      previews.open(NAME),
      previews.deployed(NAME, { commit: "0000000" }),
      previews.close(NAME),
    ]) {
      expect(await refusalOf(asked)).toContain("AuthorizationError")
    }
    expect((await branchRow(storage))?.deployment?.commit).toBe("9f2c1ab")
  })
})
