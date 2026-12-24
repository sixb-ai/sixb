import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  project,
  prop,
  type SandboxFactory,
  SixbHost,
} from "@sixb/core"
import { createAccessTokenCredential, createSessionCredential } from "@sixb/core/internal/auth"
import { createSixbApi, SixbServer } from "../src/server"
import { branchable, createTestBrowserPolicy } from "./helpers"

const projectId = "test-project"
const NOW = new Date("2026-11-30T08:00:00.000Z")
const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const developers = defineGroup("developers")
const operators = defineGroup("operators")
const sales = defineGroup("sales")
const roles = [
  defineRole("developers", { grantedTo: [developers], grants: [can.manage(project.source)] }),
  defineRole("operators", { grantedTo: [operators], grants: [can.observe(project.console)] }),
  defineRole("sales", { grantedTo: [sales], grants: [can.view(Order)] }),
]

/** A provider that runs branches: the routes only say what is wanted, so nothing is created. */
const sandboxes: SandboxFactory = {
  runsBranches: true,
  supportsRequestCredentials: true,
  create: () => Promise.reject(new Error("The routes run no sandbox.")),
}

afterEach(() => {
  setSystemTime()
})

/**
 * Production, whose providers branch its data. It runs branches in sandboxes only with
 * `withSandboxes`: a branch exists and runs on a computer without them.
 */
async function createApp({
  withSandboxes = false,
  previewDomain,
}: {
  readonly withSandboxes?: boolean
  readonly previewDomain?: string
} = {}) {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: [developers, operators, sales],
    roles,
    source: { repository: "acme/shop" },
    previewDomain,
    auth: { id: "test", kind: "dev" as const },
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    ...(withSandboxes ? { sandboxes } : {}),
  })
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )

  return { app, storage }
}

async function signIn(storage: InMemoryStorage, userId: string, groupId: string) {
  const credential = createSessionCredential(`ses_${userId}`)
  await storage.auth.users.create({ id: userId, projectId, email: `${userId}@acme.com` })
  await storage.auth.groupMemberships.upsert({ projectId, userId, groupId, source: "manual" })
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId,
    userId,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-11-24T10:00:00.000Z"),
    expiresAt: new Date("2099-11-24T10:00:00.000Z"),
  })

  return {
    cookie: `sixb_session_app=${credential.cookieValue}; sixb_csrf_app=csrf_1`,
    "x-sixb-csrf": "csrf_1",
    "content-type": "application/json",
  }
}

/** A bearer access token of `subject`'s, with all its groups. */
async function tokenHeaders(
  storage: InMemoryStorage,
  subject: { readonly type: "user" | "serviceAccount"; readonly id: string }
) {
  const kind = subject.type === "user" ? "personal" : "serviceAccount"
  const credential = createAccessTokenCredential(kind)
  await storage.auth.accessTokens.create({
    id: credential.tokenId,
    projectId,
    name: `${subject.id}'s token`,
    kind,
    subject,
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-11-24T10:00:00.000Z"),
    expiresAt: new Date("2099-11-24T10:00:00.000Z"),
  })

  return { authorization: `Bearer ${credential.tokenValue}`, "content-type": "application/json" }
}

/** The project's CI, a service account whose group manages the project's code. */
async function ciHeaders(storage: InMemoryStorage) {
  await storage.auth.serviceAccounts.create({
    id: "sa_ci",
    projectId,
    name: "CI",
    status: "active",
    createdByPrincipal: { type: "user", id: "usr_dev" },
    createdAt: new Date("2026-11-24T10:00:00.000Z"),
    updatedAt: new Date("2026-11-24T10:00:00.000Z"),
  })
  await storage.auth.serviceAccountGroupMemberships.upsert({
    projectId,
    serviceAccountId: "sa_ci",
    groupId: "developers",
    source: "manual",
  })
  return tokenHeaders(storage, { type: "serviceAccount", id: "sa_ci" })
}

/** The database login each copy gets: of the routes, only the one that opens a copy tells it. */
const LOGIN = { user: "sixb_branch_ab12", password: "drawn-for-the-copy" }

/** What a branch worker writes once production's providers made the copy. */
async function copyTaken(storage: InMemoryStorage, copy: string, takenAt = new Date()) {
  await storage.hostedBranches.updateCopy(
    { projectId, name: copy, at: new Date() },
    { takenAt, login: LOGIN, attempt: null, error: null }
  )
}

interface CopyJson extends Record<string, unknown> {
  readonly name: string
  readonly holder: Record<string, unknown>
  readonly data: Record<string, unknown>
  readonly runtime: Record<string, unknown> | null
}

interface OpenedJson extends Record<string, unknown> {
  readonly copy: string
  readonly runtime: string
}

/** The person's copy of `branch`, taken and open on `machine`: what keeps it open and closes it. */
async function openedCopy(
  { app, storage }: Awaited<ReturnType<typeof createApp>>,
  headers: Record<string, string>,
  branch: string,
  machine = "dev-laptop"
): Promise<OpenedJson> {
  const created = await call(app, "/api/branches/copies", "POST", headers, { name: branch })
  const copy = (await created.json()) as CopyJson
  if (copy.data.state === "copying") await copyTaken(storage, copy.name)

  const answer = await call(app, "/api/branches/copies/open", "POST", headers, {
    name: branch,
    machine,
  })
  const { opened } = (await answer.json()) as { opened: OpenedJson }
  return { copy: opened.copy, runtime: opened.runtime }
}

/** Where a copy is deleted: its name holds a `/` and an `@`. */
function copyPath(copy: string): string {
  return `/api/branches/copies?copy=${encodeURIComponent(copy)}`
}

async function listedCopies(
  app: ReturnType<typeof createSixbApi>,
  headers: Record<string, string>
): Promise<readonly CopyJson[]> {
  const answer = await call(app, "/api/branches", "GET", headers)
  const { branches } = (await answer.json()) as { branches: { copies: CopyJson[] }[] }
  return branches.flatMap((branch) => branch.copies)
}

function call(
  app: ReturnType<typeof createSixbApi>,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: unknown
) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  )
}

describe("branch routes", () => {
  test("create, start, list, refresh, stop and delete a branch", async () => {
    setSystemTime(NOW)
    const { app, storage } = await createApp({ withSandboxes: true })
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"

    const created = await call(app, "/api/branches", "POST", headers, { name })
    expect(created.status).toBe(202)
    const branch = (await created.json()) as { copies: CopyJson[] }
    expect(branch).toMatchObject({
      name,
      wanted: "stopped",
      createdBy: { type: "user", id: "usr_dev" },
      copies: [
        {
          branch: name,
          holder: { kind: "preview" },
          requestedBy: { type: "user", id: "usr_dev" },
          data: { state: "copying", startedAt: null },
          runtime: null,
        },
      ],
      claimed: false,
    })

    const started = await call(app, "/api/branches/start", "POST", headers, { name })
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({ wanted: "running" })

    // Production copied its data.
    await copyTaken(storage, branch.copies[0]?.name ?? "", new Date(NOW.getTime() + 60_000))
    const listed = (await (await call(app, "/api/branches", "GET", headers)).json()) as {
      branches: (Record<string, unknown> & { copies: CopyJson[] })[]
    }
    expect(listed.branches.map((branch) => branch.name)).toEqual([name])
    expect(listed.branches[0]).not.toHaveProperty("key")
    expect(listed.branches[0]?.copies.map((copy) => copy.data)).toEqual([
      { state: "ready", takenAt: "2026-11-30T08:01:00.000Z" },
    ])

    setSystemTime(new Date(NOW.getTime() + 120_000))
    const refreshed = await call(app, "/api/branches/refresh", "POST", headers, { name })
    expect(await refreshed.json()).toMatchObject({
      copies: [{ holder: { kind: "preview" }, data: { state: "copying" } }],
    })

    const stopped = await call(app, "/api/branches/stop", "POST", headers, { name })
    expect(await stopped.json()).toMatchObject({ wanted: "stopped" })

    const deleted = await call(
      app,
      `/api/branches?name=${encodeURIComponent(name)}`,
      "DELETE",
      headers
    )
    expect(await deleted.json()).toMatchObject({ wanted: "deleted" })
  })

  // `sixb branches` and `sixb preview` sign in with `sixb login`'s personal access token. Guard
  // checks: take a route out of `ACCESS_TOKEN_ROUTES` (`http/api-routes.ts`), with its session
  // security back: it refuses the token, 403. Drop the `branchPerson` check from `list`, `want`,
  // `start` or `refresh` (`branches/execution.ts`): the service account lists, stops, deletes,
  // starts or refreshes. Throw a plain `Error` there: who you are is refused with 400, where a missing
  // grant answers 403.
  test("answer a person's access token, and refuse a service account's", async () => {
    const { app, storage } = await createApp({ withSandboxes: true })
    await signIn(storage, "usr_dev", "developers")
    const person = await tokenHeaders(storage, { type: "user", id: "usr_dev" })
    const name = "feature/invoices"

    expect((await call(app, "/api/branches", "POST", person, { name })).status).toBe(202)
    expect((await call(app, "/api/branches/start", "POST", person, { name })).status).toBe(202)
    const listed = (await (await call(app, "/api/branches", "GET", person)).json()) as {
      branches: { name: string }[]
    }
    expect(listed.branches.map((branch) => branch.name)).toEqual([name])
    expect((await call(app, "/api/branches/refresh", "POST", person, { name })).status).toBe(202)
    expect((await call(app, "/api/branches/stop", "POST", person, { name })).status).toBe(202)

    // `sixb dev --branch` opens the person's own copy with the same token.
    const machine = "dev-laptop"
    const opened = await openedCopy({ app, storage }, person, name, machine)

    const service = await ciHeaders(storage)
    // Running and ready, so that signing in gets as far as asking who signs in.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      { wanted: "running", state: "ready", url: "http://127.0.0.1:1" }
    )
    const refused = [
      await call(app, "/api/branches", "GET", service),
      await call(app, "/api/branches/start", "POST", service, { name }),
      await call(app, "/api/branches/refresh", "POST", service, { name }),
      await call(app, "/api/branches/stop", "POST", service, { name }),
      await call(app, "/api/branches/sign-in", "POST", service, { name }),
      await call(app, `/api/branches?name=${encodeURIComponent(name)}`, "DELETE", service),
      await call(app, "/api/branches/copies", "POST", service, { name }),
      await call(app, "/api/branches/copies/open", "POST", service, { name, machine }),
      await call(app, "/api/branches/copies/keep-open", "POST", service, opened),
      await call(app, "/api/branches/copies/close", "POST", service, opened),
      await call(app, copyPath(opened.copy), "DELETE", service),
    ]
    for (const answer of refused) {
      expect(answer.status).toBe(403)
      expect(((await answer.json()) as { error: string }).error).toMatch(
        /^\[Sixb\] (A person .+, not a service account: sign in as one|Only a person signs into a branch)\.$/
      )
    }
    expect(
      (await storage.hostedBranches.getCopy({ projectId, name: opened.copy }))?.runtime?.id
    ).toBe(opened.runtime)

    const kept = await call(app, "/api/branches/copies/keep-open", "POST", person, opened)
    expect(kept.status).toBe(200)
    const deleted = await call(
      app,
      `/api/branches?name=${encodeURIComponent(name)}`,
      "DELETE",
      person
    )
    expect(await deleted.json()).toMatchObject({ wanted: "deleted" })
  })

  // `sixb deploy --preview`, from the project's CI. Guard check: answer a preview's route without
  // `no-store`, or add the key to `BranchSchema` and `toBranchView`: the listing tells it.
  test("deploy a preview with a service account's token", async () => {
    setSystemTime(NOW)
    const { app, storage } = await createApp({ previewDomain: "shop-preview.dev" })
    await signIn(storage, "usr_dev", "developers")
    const service = await ciHeaders(storage)
    const name = "feature/invoices"

    const created = await call(app, "/api/branches", "POST", service, { name })
    expect(created.status).toBe(202)
    const { copies } = (await created.json()) as { copies: CopyJson[] }

    const waiting = await call(app, "/api/branches/previews/open", "POST", service, { name })
    expect(waiting.status).toBe(202)
    expect(await waiting.json()).toEqual({
      status: "waiting",
      retryAfterMs: 3_000,
      copy: copies[0],
    })

    await copyTaken(storage, copies[0]!.name)
    const answer = await call(app, "/api/branches/previews/open", "POST", service, { name })
    expect(answer.status).toBe(200)
    expect(answer.headers.get("cache-control")).toBe("no-store")
    const branch = (await storage.hostedBranches.get({ projectId, name }))!
    const url = `https://${branch.namespace}.shop-preview.dev`
    expect(await answer.json()).toEqual({
      status: "open",
      opened: {
        copy: copies[0]!.name,
        branch: name,
        takenAt: NOW.toISOString(),
        login: LOGIN,
        key: branch.key,
        url,
      },
    })

    const deployed = await call(app, "/api/branches/previews/deployed", "POST", service, {
      name,
      commit: "9f2c1ab",
    })
    expect(await deployed.json()).toMatchObject({
      deployment: {
        commit: "9f2c1ab",
        deployedAt: NOW.toISOString(),
        deployedBy: { type: "serviceAccount", id: "sa_ci" },
      },
      previewUrl: url,
    })

    const person = await tokenHeaders(storage, { type: "user", id: "usr_dev" })
    const listing = await (await call(app, "/api/branches", "GET", person)).text()
    expect(listing).toContain(url)
    expect(listing).not.toContain(branch.key)

    const path = `/api/branches/previews?name=${encodeURIComponent(name)}`
    const closed = await call(app, path, "DELETE", service)
    expect(closed.status).toBe(202)
    expect(await storage.hostedBranches.get({ projectId, name })).toMatchObject({
      deployment: null,
    })
  })

  // Production branches its data, but runs no sandbox: a branch is created, and runs on a
  // computer (`sixb dev --branch`); starting it is refused, and the Console says why beforehand.
  // Guard checks: answer `branches.start` on `POST /api/branches` (`routes/hosted-branches.ts`):
  // nothing is created; drop `sandboxUnavailable` from the list there; drop the sandbox's
  // requirement from `start` (`branches/execution.ts`): the branch is wanted running.
  test("create a branch without a sandbox, and refuse to start it, saying why", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"

    const created = await call(app, "/api/branches", "POST", headers, { name })
    expect(created.status).toBe(202)
    expect(await created.json()).toMatchObject({ name, wanted: "stopped" })

    const started = await call(app, "/api/branches/start", "POST", headers, { name })
    expect(started.status).toBe(400)
    expect(await started.json()).toMatchObject({
      error:
        "[Sixb] A branch's preview needs a sandbox factory: pass one to createSixb({ sandboxes }).",
    })
    expect((await storage.hostedBranches.get({ projectId, name }))?.wanted).toBe("stopped")

    const listed = await call(app, "/api/branches", "GET", headers)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({
      branches: [{ name }],
      unavailable: null,
      sandboxUnavailable: {
        code: "sandboxes",
        message: "a sandbox factory: pass one to createSixb({ sandboxes })",
      },
      now: expect.any(String),
    })
  })

  // A branch runs code nobody reviewed on production's data: who reaches one stays a trusted set.
  // Guard checks: take `console.observe` again in `assertMayManageBranches`
  // (`branches/people.ts`); or read the rows through `keptBranches()` rather than `managed()` in
  // `create`, `open`, `keepOpen` or `delete` (`branches/copy-execution.ts`).
  test("refuse, on every route, whoever does not manage the project's source", async () => {
    const { app, storage } = await createApp()
    const developer = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    await call(app, "/api/branches", "POST", developer, { name })
    const opened = await openedCopy({ app, storage }, developer, name)

    for (const [userId, groupId] of [
      ["usr_ops", "operators"],
      ["usr_sales", "sales"],
    ] as const) {
      const headers = await signIn(storage, userId, groupId)

      const answers = [
        await call(app, "/api/branches", "GET", headers),
        await call(app, "/api/branches", "POST", headers, { name: "feature/other" }),
        await call(app, "/api/branches/start", "POST", headers, { name }),
        await call(app, "/api/branches/refresh", "POST", headers, { name }),
        await call(app, "/api/branches/stop", "POST", headers, { name }),
        await call(app, "/api/branches/sign-in", "POST", headers, { name }),
        await call(app, "/api/branches/cli-sign-in", "POST", headers, { name }),
        await call(app, `/api/branches?name=${encodeURIComponent(name)}`, "DELETE", headers),
        await call(app, "/api/branches/previews/open", "POST", headers, { name }),
        await call(app, "/api/branches/previews/deployed", "POST", headers, { name, commit: "0" }),
        await call(
          app,
          `/api/branches/previews?name=${encodeURIComponent(name)}`,
          "DELETE",
          headers
        ),
        await call(app, "/api/branches/copies", "POST", headers, { name }),
        await call(app, "/api/branches/copies/open", "POST", headers, { name, machine: "ops" }),
        await call(app, "/api/branches/copies/keep-open", "POST", headers, opened),
        await call(app, copyPath(opened.copy), "DELETE", headers),
      ]
      expect(answers.map((answer) => answer.status)).toEqual(answers.map(() => 403))

      // Leaving a copy takes no grant, and leaves only one's own.
      const closed = await call(app, "/api/branches/copies/close", "POST", headers, opened)
      expect(closed.status).toBe(200)
    }

    expect((await storage.hostedBranches.list({ projectId })).map((row) => row.wanted)).toEqual([
      "stopped",
    ])
    const copies = await storage.hostedBranches.listCopies({ projectId })
    expect(copies.map((copy) => copy.holder.kind).sort()).toEqual(["person", "preview"])
    expect(copies.map((copy) => copy.wanted)).toEqual(["kept", "kept"])
    expect(copies.find((copy) => copy.name === opened.copy)?.runtime?.id).toBe(opened.runtime)
  })

  // `sixb dev --branch`: what the CLI asks for, and what it gets.
  test("create your copy of production, open it, keep it open and close it", async () => {
    setSystemTime(NOW)
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    const machine = "dev-laptop"

    // A copy needs no preview: the branch gets its row, and nothing else.
    const created = await call(app, "/api/branches/copies", "POST", headers, { name })
    expect(created.status).toBe(202)
    const copy = (await created.json()) as CopyJson
    expect(copy).toEqual({
      name: expect.stringMatching(/^feature\/invoices@[0-9a-f]{8}$/),
      branch: name,
      holder: { kind: "person", userId: "usr_dev" },
      requestedBy: { type: "user", id: "usr_dev" },
      data: { state: "copying", startedAt: null },
      runtime: null,
      createdAt: NOW.toISOString(),
      lastUsedAt: NOW.toISOString(),
    })

    const waiting = await call(app, "/api/branches/copies/open", "POST", headers, { name, machine })
    expect(waiting.status).toBe(202)
    expect(await waiting.json()).toEqual({ status: "waiting", retryAfterMs: 3_000, copy })

    await copyTaken(storage, copy.name, new Date(NOW.getTime() + 60_000))
    const answer = await call(app, "/api/branches/copies/open", "POST", headers, { name, machine })
    expect(answer.status).toBe(200)
    expect(answer.headers.get("cache-control")).toBe("no-store")
    const { status, opened } = (await answer.json()) as { status: string; opened: OpenedJson }
    expect(status).toBe("open")
    // The copy, its own login, how to keep it, and who the runtime lets in: nothing of production's
    // data or credentials.
    expect(opened).toEqual({
      copy: copy.name,
      branch: name,
      takenAt: "2026-11-30T08:01:00.000Z",
      login: LOGIN,
      runtime: expect.stringMatching(/^run_/),
      keepOpenEveryMs: 20_000,
      person: {
        id: "usr_dev",
        email: "usr_dev@acme.com",
        displayName: null,
        groupIds: ["developers"],
      },
    })

    // Whoever manages the project's code sees every copy, and no login but their own copy's. Guard
    // check: add `login` to `toBranchCopyView` (`branches/copy-execution.ts`) and to
    // `BranchCopySchema`: the listing tells it.
    const listing = await call(app, "/api/branches", "GET", headers)
    expect(await listing.text()).not.toContain(LOGIN.password)

    // The Console shows who runs it, and where: never what keeps it open.
    expect(await listedCopies(app, headers)).toMatchObject([
      { name: copy.name, data: { state: "ready", takenAt: "2026-11-30T08:01:00.000Z" } },
    ])
    expect((await listedCopies(app, headers))[0]?.runtime).toEqual({
      userId: "usr_dev",
      machine,
      openedAt: NOW.toISOString(),
    })

    const runtime = { copy: opened.copy, runtime: opened.runtime }
    const kept = await call(app, "/api/branches/copies/keep-open", "POST", headers, runtime)
    expect(kept.status).toBe(200)
    expect(await kept.json()).toEqual({ open: true })

    const closed = await call(app, "/api/branches/copies/close", "POST", headers, runtime)
    expect(closed.status).toBe(200)
    expect(await closed.json()).toEqual({ closed: true })
    expect((await listedCopies(app, headers))[0]?.runtime).toBeNull()

    const late = await call(app, "/api/branches/copies/keep-open", "POST", headers, runtime)
    expect(late.status).toBe(409)
    expect(await late.json()).toMatchObject({
      code: "branch.copy_closed",
      error: expect.stringContaining("it was closed."),
    })
  })

  // Guard check: drop `"branch.copy_open"` from `HTTP_STATUS_BY_ERROR_CODE` (`utils/http.ts`).
  test("refuse your copy to a second machine and to a refresh while a runtime is on it", async () => {
    const lab = await createApp()
    const { app, storage } = lab
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    const opened = await openedCopy(lab, headers, name)

    const refused = [
      await call(app, "/api/branches/copies/open", "POST", headers, { name, machine: "dev-tower" }),
      await call(app, "/api/branches/copies", "POST", headers, { name, refresh: true }),
    ]
    for (const answer of refused) {
      expect(answer.status).toBe(409)
      expect(await answer.json()).toMatchObject({
        code: "branch.copy_open",
        error: expect.stringContaining("usr_dev@acme.com runs 'feature/invoices' on dev-laptop"),
      })
    }

    // Once it is closed, a refresh takes a new copy under the same name.
    await call(app, "/api/branches/copies/close", "POST", headers, opened)
    const refreshed = await call(app, "/api/branches/copies", "POST", headers, {
      name,
      refresh: true,
    })
    expect(refreshed.status).toBe(202)
    expect(await refreshed.json()).toMatchObject({
      name: opened.copy,
      data: { state: "copying" },
    })
  })

  // Two people work on a branch at once, each on a copy of their own, beside its preview. Guard
  // check: answer one holder for everyone in `callingHolder` (`branches/people.ts`).
  test("give each person their own copy, apart from the preview's", async () => {
    const lab = await createApp()
    const { app, storage } = lab
    const headers = await signIn(storage, "usr_dev", "developers")
    const other = await signIn(storage, "usr_other", "developers")
    const name = "feature/invoices"
    await call(app, "/api/branches", "POST", headers, { name })

    const mine = await openedCopy(lab, headers, name)
    const theirs = await openedCopy(lab, other, name, "other-laptop")

    expect(theirs.copy).not.toBe(mine.copy)
    const copies = await listedCopies(app, headers)
    expect(copies.map((copy) => copy.holder)).toHaveLength(3)
    expect(copies.map((copy) => copy.holder)).toEqual(
      expect.arrayContaining([
        { kind: "preview" },
        { kind: "person", userId: "usr_dev" },
        { kind: "person", userId: "usr_other" },
      ])
    )
    // Naming someone's runtime keeps nothing open: it is theirs.
    const kept = await call(app, "/api/branches/copies/keep-open", "POST", headers, theirs)
    expect(kept.status).toBe(409)
  })

  test("say a copy is to be created first, and that one failed until it is asked for again", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    const open = () =>
      call(app, "/api/branches/copies/open", "POST", headers, { name, machine: "dev-laptop" })

    const missing = await open()
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({
      error: "[Sixb] You have no copy of production for 'feature/invoices': create it first.",
    })

    const created = await call(app, "/api/branches/copies", "POST", headers, { name })
    const copy = (await created.json()) as CopyJson
    await storage.hostedBranches.updateCopy(
      { projectId, name: copy.name, at: new Date() },
      { error: "The lake could not be branched." }
    )
    const failed = await open()
    expect(failed.status).toBe(202)
    expect(await failed.json()).toMatchObject({
      status: "waiting",
      copy: { data: { state: "failed", error: "The lake could not be branched." } },
    })

    const again = await call(app, "/api/branches/copies", "POST", headers, { name })
    expect(await again.json()).toMatchObject({ name: copy.name, data: { state: "copying" } })
  })

  // Whoever manages branches cleans up after someone who left. The preview's copy goes with its
  // branch: dropped alone, a running preview would lose its data. Guard check: drop the `preview`
  // refusal from `delete` (`branches/copy-execution.ts`).
  test("delete anyone's copy, never the preview's, and tell the runtime on it", async () => {
    const lab = await createApp()
    const { app, storage } = lab
    const headers = await signIn(storage, "usr_dev", "developers")
    const other = await signIn(storage, "usr_other", "developers")
    const name = "feature/invoices"
    await call(app, "/api/branches", "POST", headers, { name })
    const theirs = await openedCopy(lab, other, name)

    const deleted = await call(app, copyPath(theirs.copy), "DELETE", headers)
    expect(deleted.status).toBe(202)
    expect(await deleted.json()).toEqual({ deleted: true })

    const ended = await call(app, "/api/branches/copies/keep-open", "POST", other, theirs)
    expect(ended.status).toBe(409)
    expect(await ended.json()).toMatchObject({
      code: "branch.copy_closed",
      error: expect.stringContaining("it was deleted."),
    })

    const copies = await listedCopies(app, headers)
    expect(copies.find((copy) => copy.name === theirs.copy)?.data).toEqual({
      state: "deleting",
      error: null,
    })
    const preview = copies.find((copy) => copy.holder.kind === "preview")
    const kept = await call(app, copyPath(preview?.name ?? ""), "DELETE", headers)
    expect(kept.status).toBe(400)
    expect(await kept.json()).toMatchObject({ error: expect.stringContaining("delete the branch") })

    const unknown = await call(app, copyPath("feature/other@00000000"), "DELETE", headers)
    expect(unknown.status).toBe(400)
  })

  // Guard check: read the copy through `keptBranches()` instead of `managed()` in `keepOpen`
  // (`branches/copy-execution.ts`).
  test("refuse to keep a copy open once its person may manage branches no more", async () => {
    const lab = await createApp()
    const { app, storage } = lab
    const headers = await signIn(storage, "usr_dev", "developers")
    const opened = await openedCopy(lab, headers, "feature/invoices")

    // They move to sales.
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: "usr_dev",
      groupId: "sales",
      source: "manual",
    })
    await storage.auth.groupMemberships.remove({
      projectId,
      userId: "usr_dev",
      groupId: "developers",
    })
    // Past the 5 s production trusts a resolved session for.
    setSystemTime(new Date(Date.now() + 6_000))

    const kept = await call(app, "/api/branches/copies/keep-open", "POST", headers, opened)
    expect(kept.status).toBe(403)

    // Leaving the copy takes no grant.
    const closed = await call(app, "/api/branches/copies/close", "POST", headers, opened)
    expect(closed.status).toBe(200)
    expect(
      (await storage.hostedBranches.getCopy({ projectId, name: opened.copy }))?.runtime
    ).toBeNull()
  })
})
