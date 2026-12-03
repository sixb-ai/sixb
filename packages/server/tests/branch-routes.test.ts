import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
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
async function createApp({ withSandboxes = false } = {}) {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: [developers, operators, sales],
    roles,
    source: { repository: "acme/shop" },
    auth: { id: "test", kind: "dev" as const },
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    queues: new InMemoryQueues(),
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
    expect(await created.json()).toMatchObject({
      name,
      wanted: "stopped",
      createdBy: "usr_dev",
      data: { state: "copying" },
      claimed: false,
    })

    const started = await call(app, "/api/branches/start", "POST", headers, { name })
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({ wanted: "running" })

    // Production copied its data.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      { data: { takenAt: new Date(NOW.getTime() + 60_000) } }
    )
    const listed = (await (await call(app, "/api/branches", "GET", headers)).json()) as {
      branches: Record<string, unknown>[]
    }
    expect(listed.branches.map((branch) => branch.name)).toEqual([name])
    expect(listed.branches[0]).not.toHaveProperty("key")
    expect(listed.branches[0]?.data).toEqual({
      state: "ready",
      takenAt: "2026-11-30T08:01:00.000Z",
    })

    setSystemTime(new Date(NOW.getTime() + 120_000))
    const refreshed = await call(app, "/api/branches/refresh", "POST", headers, { name })
    expect(await refreshed.json()).toMatchObject({ data: { state: "copying" } })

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
  // security back: it refuses the token, 403. Drop the `openingPerson` check from `list` or `want`
  // (`branches/execution.ts`): the service account lists, starts, refreshes and stops. Throw a
  // plain `Error` there: who you are is refused with 400, where a missing grant answers 403.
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
    const service = await tokenHeaders(storage, { type: "serviceAccount", id: "sa_ci" })
    // Running and ready, so that signing in gets as far as asking who signs in.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      { wanted: "running", state: "ready", url: "http://127.0.0.1:1" }
    )
    const refused = [
      await call(app, "/api/branches", "GET", service),
      await call(app, "/api/branches", "POST", service, { name: "feature/other" }),
      await call(app, "/api/branches/start", "POST", service, { name }),
      await call(app, "/api/branches/refresh", "POST", service, { name }),
      await call(app, "/api/branches/stop", "POST", service, { name }),
      await call(app, "/api/branches/sign-in", "POST", service, { name }),
      await call(app, `/api/branches?name=${encodeURIComponent(name)}`, "DELETE", service),
    ]
    for (const answer of refused) {
      expect(answer.status).toBe(403)
      expect(((await answer.json()) as { error: string }).error).toMatch(
        /^\[Sixb\] (A person .+, not a service account: sign in as one|Only a person signs into a branch)\.$/
      )
    }

    const deleted = await call(
      app,
      `/api/branches?name=${encodeURIComponent(name)}`,
      "DELETE",
      person
    )
    expect(await deleted.json()).toMatchObject({ wanted: "deleted" })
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

  // A branch runs code nobody reviewed on its creator's data: who sees one stays a trusted set.
  // Guard checks: take `console.observe` again in `assertMayManageBranches`, or read the rows
  // through `hostedStorage()` rather than `store()` in `attach` or `renewAttachment`
  // (`branches/execution.ts`).
  test("refuse, on every route, whoever does not manage the project's source", async () => {
    const { app, storage } = await createApp()
    const developer = await signIn(storage, "usr_dev", "developers")
    await call(app, "/api/branches", "POST", developer, { name: "feature/invoices" })
    const name = "feature/invoices"

    for (const [userId, groupId] of [
      ["usr_ops", "operators"],
      ["usr_sales", "sales"],
    ] as const) {
      const headers = await signIn(storage, userId, groupId)

      // A machine's attach and renewal too. Its release takes no grant: a machine gives the
      // branch back whatever its person may still do.
      const machine = [
        await call(app, "/api/branches/attach", "POST", headers, { name, machine: "ops-laptop" }),
        await call(app, "/api/branches/attachments/renew", "POST", headers, {
          name,
          id: "att_1",
          secret: "sixb_attach_secret",
        }),
      ]
      expect(machine.map((answer) => answer.status)).toEqual([403, 403])

      const answers = [
        await call(app, "/api/branches", "GET", headers),
        await call(app, "/api/branches", "POST", headers, { name: "feature/other" }),
        await call(app, "/api/branches/start", "POST", headers, { name }),
        await call(app, "/api/branches/refresh", "POST", headers, { name }),
        await call(app, "/api/branches/stop", "POST", headers, { name }),
        await call(app, "/api/branches/sign-in", "POST", headers, { name }),
        await call(app, "/api/branches/cli-sign-in", "POST", headers, { name }),
        await call(app, `/api/branches?name=${encodeURIComponent(name)}`, "DELETE", headers),
      ]
      expect(answers.map((answer) => answer.status)).toEqual([
        403, 403, 403, 403, 403, 403, 403, 403,
      ])
    }

    expect((await storage.hostedBranches.list({ projectId })).map((row) => row.wanted)).toEqual([
      "stopped",
    ])
  })

  // `sixb dev --branch`: what the CLI asks for, and what it gets.
  test("attach a machine to a branch, renew its lease and release it", async () => {
    setSystemTime(NOW)
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    await call(app, "/api/branches", "POST", headers, { name })

    const waiting = await call(app, "/api/branches/attach", "POST", headers, {
      name,
      machine: "dev-laptop",
    })
    expect(waiting.status).toBe(202)
    expect(await waiting.json()).toMatchObject({
      status: "waiting",
      retryAfterMs: 3_000,
      branch: { name, wanted: "stopped", data: { state: "copying" }, attachment: null },
    })

    // Production copied its data.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      { data: { takenAt: new Date(NOW.getTime() + 60_000) } }
    )

    const answer = await call(app, "/api/branches/attach", "POST", headers, {
      name,
      machine: "dev-laptop",
    })
    expect(answer.status).toBe(200)
    const { attachment } = (await answer.json()) as {
      attachment: { id: string; secret: string } & Record<string, unknown>
    }
    // A lease, when the copy was taken, and who the machine lets in: nothing of production's data
    // or credentials.
    expect(attachment).toEqual({
      id: expect.stringMatching(/^att_/),
      secret: expect.stringMatching(/^sixb_attach_/),
      branch: name,
      userId: "usr_dev",
      person: {
        id: "usr_dev",
        email: "usr_dev@acme.com",
        displayName: null,
        groupIds: ["developers"],
      },
      expiresAt: expect.any(String),
      renewEveryMs: 20_000,
      copy: { takenAt: "2026-11-30T08:01:00.000Z" },
    })

    // The Console shows who runs it.
    const listed = (await (await call(app, "/api/branches", "GET", headers)).json()) as {
      branches: { attachment: unknown }[]
    }
    expect(listed.branches[0]?.attachment).toMatchObject({
      userId: "usr_dev",
      machine: "dev-laptop",
      attachedAt: expect.any(String),
      expiresAt: expect.any(String),
    })

    // Someone else's machine is refused, and told whose it is.
    const other = await signIn(storage, "usr_other", "developers")
    const taken = await call(app, "/api/branches/attach", "POST", other, {
      name,
      machine: "other-laptop",
    })
    expect(taken.status).toBe(409)
    expect(await taken.json()).toMatchObject({
      code: "branch.attached",
      error: expect.stringContaining("usr_dev@acme.com's machine (dev-laptop)"),
    })

    const lease = { name, id: attachment.id, secret: attachment.secret }
    const renewed = await call(app, "/api/branches/attachments/renew", "POST", headers, lease)
    expect(renewed.status).toBe(200)
    expect(await renewed.json()).toEqual({
      expiresAt: expect.any(String),
      remoteCommit: null,
      sandboxRuns: false,
    })

    const released = await call(app, "/api/branches/attachments/release", "POST", headers, lease)
    expect(await released.json()).toEqual({ released: true })

    const ended = await call(app, "/api/branches/attachments/renew", "POST", headers, lease)
    expect(ended.status).toBe(409)
    expect(await ended.json()).toMatchObject({ code: "branch.attachment_ended" })
  })

  // Guard check: renew through `hostedStorage()` instead of `store()` in `renewAttachment`.
  test("refuse to renew a lease once its person may manage branches no more", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"
    await call(app, "/api/branches", "POST", headers, { name })
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      {
        data: {
          takenAt: new Date(),
        },
      }
    )
    const { attachment } = (await (
      await call(app, "/api/branches/attach", "POST", headers, { name, machine: "dev-laptop" })
    ).json()) as { attachment: { id: string; secret: string } }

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
    const lease = { name, id: attachment.id, secret: attachment.secret }
    // Past the 5 s production trusts a resolved session for.
    setSystemTime(new Date(Date.now() + 6_000))

    expect(
      (await call(app, "/api/branches/attachments/renew", "POST", headers, lease)).status
    ).toBe(403)
    // Giving the branch back takes no grant.
    expect(
      (await call(app, "/api/branches/attachments/release", "POST", headers, lease)).status
    ).toBe(200)
    expect((await storage.hostedBranches.get({ projectId, name }))?.attachment).toBeNull()
  })
})
