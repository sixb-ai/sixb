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
  SixbHost,
} from "@sixb/core"
import { createAccessTokenCredential, createSessionCredential } from "@sixb/core/internal/auth"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const projectId = "test-project"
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

afterEach(() => {
  setSystemTime()
})

async function createApp() {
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
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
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
  test("open, list, refresh, stop and delete a branch", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"

    const opened = await call(app, "/api/branches", "POST", headers, { name })
    expect(opened.status).toBe(202)
    expect(await opened.json()).toMatchObject({
      name,
      wanted: "running",
      createdBy: "usr_dev",
      data: null,
    })

    const listed = (await (await call(app, "/api/branches", "GET", headers)).json()) as {
      branches: Record<string, unknown>[]
    }
    expect(listed.branches.map((branch) => branch.name)).toEqual([name])
    expect(listed.branches[0]).not.toHaveProperty("key")

    const refreshed = await call(app, "/api/branches/refresh", "POST", headers, { name })
    expect(await refreshed.json()).toMatchObject({ refreshRequestedAt: expect.any(String) })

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
  // (`branches/execution.ts`): the service account lists, refreshes and stops. Throw a plain
  // `Error` there: who you are is refused with 400, where a missing grant answers 403.
  test("answer a person's access token, and refuse a service account's", async () => {
    const { app, storage } = await createApp()
    await signIn(storage, "usr_dev", "developers")
    const person = await tokenHeaders(storage, { type: "user", id: "usr_dev" })
    const name = "feature/invoices"

    expect((await call(app, "/api/branches", "POST", person, { name })).status).toBe(202)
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
    // Ready, so that signing in gets as far as asking who signs in.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      { state: "ready", url: "http://127.0.0.1:1" }
    )
    const refused = [
      await call(app, "/api/branches", "GET", service),
      await call(app, "/api/branches", "POST", service, { name: "feature/other" }),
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

  // The Console says what is missing before branches can run, rather than an error.
  test("say what production lacks to run branches", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")

    const listed = await call(app, "/api/branches", "GET", headers)
    expect(listed.status).toBe(200)
    // Nothing runs a branch here, not least for want of a sandbox factory: which of what it lacks
    // comes first is `branchesUnavailable`'s, tested in core.
    expect(await listed.json()).toMatchObject({
      branches: [],
      unavailable: { code: expect.any(String), message: expect.any(String) },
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
        await call(app, "/api/branches/refresh", "POST", headers, { name }),
        await call(app, "/api/branches/stop", "POST", headers, { name }),
        await call(app, "/api/branches/sign-in", "POST", headers, { name }),
        await call(app, `/api/branches?name=${encodeURIComponent(name)}`, "DELETE", headers),
      ]
      expect(answers.map((answer) => answer.status)).toEqual([403, 403, 403, 403, 403, 403])
    }

    expect((await storage.hostedBranches.list({ projectId })).map((row) => row.wanted)).toEqual([
      "running",
    ])
  })

  // `sixb dev --branch`: what the CLI asks for, and what it gets.
  test("attach a machine to a branch, renew its lease and release it", async () => {
    const { app, storage } = await createApp()
    const headers = await signIn(storage, "usr_dev", "developers")
    const name = "feature/invoices"

    const waiting = await call(app, "/api/branches/attach", "POST", headers, {
      name,
      machine: "dev-laptop",
    })
    expect(waiting.status).toBe(202)
    expect(await waiting.json()).toMatchObject({
      status: "waiting",
      retryAfterMs: 3_000,
      branch: { name, wanted: "running", attachment: null },
    })

    // Production copied its data.
    await storage.hostedBranches.update(
      { projectId, name, at: new Date() },
      {
        data: {
          takenAt: new Date("2026-11-30T08:00:00.000Z"),
        },
      }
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
      copy: { takenAt: "2026-11-30T08:00:00.000Z" },
    })

    // The Console shows who runs it; the preview is not theirs to open meanwhile.
    const listed = (await (await call(app, "/api/branches", "GET", headers)).json()) as {
      branches: { attachment: unknown }[]
    }
    expect(listed.branches[0]?.attachment).toMatchObject({
      userId: "usr_dev",
      machine: "dev-laptop",
      attachedAt: expect.any(String),
      expiresAt: expect.any(String),
    })
    const signIn2 = await call(app, "/api/branches/sign-in", "POST", headers, { name })
    expect(signIn2.status).toBe(409)
    expect(await signIn2.json()).toMatchObject({ code: "branch.attached" })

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
      remoteBranch: null,
      remoteCommit: null,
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
    await call(app, "/api/branches/attach", "POST", headers, { name, machine: "dev-laptop" })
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
