import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  AuthorizationError,
  defineGroup,
  groupRef,
  SixbHost,
  userRef,
} from "../src"
import { emptyGrantIndex } from "../src/authorization"
import { createDelegatedRequestScope } from "../src/execution/scopes"
import type { Sixb } from "../src/runtime/sixb"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const PROJECT_ID = "users-runtime"
const support = defineGroup("support", { label: "Support", description: "Answers customers." })
const field = defineGroup("field")

function memberContext(grants: { readonly users?: boolean } = {}): AuthorizationContext {
  return {
    principal: { type: "user", id: "usr_reader" },
    groupIds: [],
    roleIds: [],
    grants: { ...emptyGrantIndex(), "view:users": grants.users ?? false },
  }
}

async function createHost(): Promise<SixbHost> {
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    groups: [support, field],
    ...createTestRuntimeDeps(),
  })
  const auth = host.storage.auth
  if (!auth) throw new Error("The in-memory storage has no auth store.")

  const people = [
    { id: "usr_ava", email: "ava@acme.com", displayName: "Ava Martin", avatarUrl: "https://a/ava" },
    { id: "usr_ben", email: "ben@acme.com", displayName: "Ben Okafor" },
    { id: "usr_cleo", email: "cleo@acme.com", status: "suspended" as const },
  ]
  for (const [index, person] of people.entries()) {
    await auth.users.create({
      ...person,
      projectId: PROJECT_ID,
      createdAt: new Date(`2026-05-14T10:0${index}:00.000Z`),
    })
  }

  return host
}

function ids(page: Awaited<ReturnType<Sixb["users"]["list"]>>): readonly string[] {
  return page.users.map((user) => user.id)
}

describe("sixb.users", () => {
  test("lists members oldest first, with only their profile fields", async () => {
    const sixb = createTestSixb(await createHost())

    const page = await sixb.users.list()

    expect(page).toEqual({
      users: [
        {
          id: "usr_ava",
          email: "ava@acme.com",
          displayName: "Ava Martin",
          avatarUrl: "https://a/ava",
          status: "active",
          attributes: {},
        },
        {
          id: "usr_ben",
          email: "ben@acme.com",
          displayName: "Ben Okafor",
          status: "active",
          attributes: {},
        },
      ],
      hasMore: false,
      total: 2,
    })
  })

  test("filters by status and search, and pages", async () => {
    const sixb = createTestSixb(await createHost())

    expect(ids(await sixb.users.list({ status: "suspended" }))).toEqual(["usr_cleo"])
    expect(ids(await sixb.users.list({ status: "all" }))).toEqual([
      "usr_ava",
      "usr_ben",
      "usr_cleo",
    ])
    expect(ids(await sixb.users.list({ search: "  okafor " }))).toEqual(["usr_ben"])
    expect(ids(await sixb.users.list({ search: "   " }))).toEqual(["usr_ava", "usr_ben"])

    const page = await sixb.users.list({ status: "all", limit: 2, offset: 1 })
    expect(ids(page)).toEqual(["usr_ben", "usr_cleo"])
    expect(page).toMatchObject({ hasMore: false, total: 3 })
  })

  test("lists the members of a group, by definition, id or reference", async () => {
    const host = await createHost()
    const join = (userId: string, groupId: string) =>
      host.storage.auth?.groupMemberships.upsert({
        projectId: PROJECT_ID,
        userId,
        groupId,
        source: "manual",
      })
    await join("usr_ben", "support")
    await join("usr_cleo", "support")
    await join("usr_ava", "field")
    const sixb = createTestSixb(host)

    for (const group of [support, "support", groupRef(support)]) {
      expect(ids(await sixb.users.list({ group }))).toEqual(["usr_ben"])
    }
    expect(await sixb.users.list({ group: support, status: "all", limit: 1 })).toMatchObject({
      users: [{ id: "usr_ben" }],
      hasMore: true,
      total: 2,
    })
    expect(ids(await sixb.users.list({ group: field, search: "okafor" }))).toEqual([])

    // An empty page would read as a group with no members.
    const unknown = await sixb.users.list({ group: "suport" }).catch((error: unknown) => error)
    expect(String(unknown)).toContain(
      "[Sixb] users.list group references group 'suport', which this project does not define."
    )
  })

  test("lists the groups the project defines", async () => {
    const sixb = createTestSixb(await createHost())

    expect(await sixb.users.listGroups()).toEqual([
      { id: "field" },
      { id: "support", label: "Support", description: "Answers customers." },
    ])
  })

  test("gets a member by reference, suspended or not", async () => {
    const sixb = createTestSixb(await createHost())

    expect(await sixb.users.get(userRef("usr_cleo"))).toEqual({
      id: "usr_cleo",
      email: "cleo@acme.com",
      status: "suspended",
      attributes: {},
    })
    expect(await sixb.users.get(userRef("usr_missing"))).toBeNull()
  })

  test("gets a member by exact email, ignoring case", async () => {
    const sixb = createTestSixb(await createHost())

    expect(await sixb.users.get({ email: " Cleo@ACME.com " })).toEqual({
      id: "usr_cleo",
      email: "cleo@acme.com",
      status: "suspended",
      attributes: {},
    })
    // Exact, unlike `list({ search })`: part of an address finds no one.
    expect(await sixb.users.get({ email: "cleo@acme" })).toBeNull()
    expect(await sixb.users.get({ email: "dan@acme.com" })).toBeNull()
  })

  test("rejects input it cannot read", async () => {
    const sixb = createTestSixb(await createHost())
    const get = sixb.users.get as (user: unknown) => Promise<unknown>

    for (const user of ["usr_ava", { email: "ava@acme.com", id: "usr_ava" }, { email: 1 }]) {
      await expect(get(user)).rejects.toThrow(
        '[Sixb] users.get expects a user reference, such as userRef(id), or { email: "ava@acme.com" }.'
      )
    }
    for (const email of ["  ", `${"a".repeat(312)}@acme.com`]) {
      await expect(get({ email })).rejects.toThrow(
        "[Sixb] users.get email must be nonblank and at most 320 characters."
      )
    }
    for (const limit of [0, 201, 1.5]) {
      await expect(sixb.users.list({ limit })).rejects.toThrow(
        "[Sixb] users.list limit must be an integer from 1 to 200."
      )
    }
    await expect(sixb.users.list({ search: "a".repeat(201) })).rejects.toThrow(
      "[Sixb] users.list search must be at most 200 characters."
    )
    await expect(sixb.users.list({ offset: -1 })).rejects.toThrow(
      "[Sixb] users.list offset must be a non-negative integer."
    )
    await expect(sixb.users.list({ status: "invited" as "all" })).rejects.toThrow(
      '[Sixb] users.list status must be "pending", "active", "suspended", or "all".'
    )
  })

  test("a member needs can.view(project.users)", async () => {
    // Removal proof: drop `assertReadable()` from either method and this test fails.
    const host = await createHost()
    const without = createTestSixb(host, { authorization: memberContext() })
    const granted = createTestSixb(host, { authorization: memberContext({ users: true }) })

    await expect(without.users.list()).rejects.toBeInstanceOf(AuthorizationError)
    await expect(without.users.list()).rejects.toThrow(
      "[Sixb] Principal 'usr_reader' is not allowed to view the member directory."
    )
    // Denied before the lookup, so an unknown id reveals nothing either.
    await expect(without.users.get(userRef("usr_missing"))).rejects.toBeInstanceOf(
      AuthorizationError
    )
    await expect(without.users.get({ email: "dan@acme.com" })).rejects.toBeInstanceOf(
      AuthorizationError
    )

    expect(ids(await granted.users.list())).toEqual(["usr_ava", "usr_ben"])
    expect(await granted.users.get(userRef("usr_ben"))).toMatchObject({ id: "usr_ben" })
  })

  test("a shared session never reads the directory", async () => {
    const host = await createHost()
    const shared = host.withScope(
      createDelegatedRequestScope({
        projectId: PROJECT_ID,
        requestId: "shared-request",
        correlationId: "shared-correlation",
        objectRead: {
          selection: { kind: "selected", roots: [] },
          limits: { maxTraversalFacts: 10, maxOutputJsonBytes: 1_024 },
        },
        actionApply: [],
      })
    )

    await expect(shared.users.list()).rejects.toBeInstanceOf(AuthorizationError)
    await expect(shared.users.get(userRef("usr_ava"))).rejects.toBeInstanceOf(AuthorizationError)
  })

  test("trusted code suspends and reactivates a member, by reference or email", async () => {
    const host = await createHost()
    const sixb = createTestSixb(host)
    await host.storage.auth?.sessions.create({
      id: "ses_ava",
      projectId: PROJECT_ID,
      userId: "usr_ava",
      strategyId: "magic-link",
      tokenHash: "hash",
      createdAt: new Date("2026-05-14T10:00:00.000Z"),
      expiresAt: new Date("2099-05-14T10:00:00.000Z"),
    })

    expect(await sixb.users.suspend(userRef("usr_ava"))).toMatchObject({ status: "suspended" })
    expect(await sixb.users.suspend({ email: "AVA@acme.com" })).toMatchObject({
      status: "suspended",
    })
    await expect(
      host.storage.auth?.sessions.getById({ projectId: PROJECT_ID, id: "ses_ava" })
    ).resolves.toMatchObject({ revokedAt: expect.any(Date) })
    await expect(
      host.storage.auth?.users.getById({ projectId: PROJECT_ID, id: "usr_ava" })
    ).resolves.toMatchObject({ suspensionSource: "manual" })

    expect(await sixb.users.reactivate(userRef("usr_ava"))).toMatchObject({ status: "active" })
    expect(await sixb.users.reactivate(userRef("usr_ava"))).toMatchObject({ status: "active" })

    // Nobody asked, so neither event says who did, and repeating a change announces nothing.
    const events = await host.events.read({ topics: ["users"] })
    expect(events.map(({ type, payload }) => [type, payload])).toEqual([
      ["user.suspended", { user: expect.objectContaining({ id: "usr_ava" }) }],
      ["user.reactivated", { user: expect.objectContaining({ id: "usr_ava" }) }],
    ])

    await expect(sixb.users.suspend(userRef("usr_missing"))).rejects.toThrow(
      "[Sixb] users.suspend found no member 'usr_missing'."
    )
  })

  // Removal proof: drop `assertPrivileged` from `requireMember`; the member then suspends Ben.
  test("no grant lets a person, or the agent acting for one, suspend a member", async () => {
    const host = await createHost()
    const member = createTestSixb(host, { authorization: memberContext({ users: true }) })

    await expect(member.users.suspend(userRef("usr_ben"))).rejects.toBeInstanceOf(
      AuthorizationError
    )
    await expect(member.users.reactivate(userRef("usr_cleo"))).rejects.toBeInstanceOf(
      AuthorizationError
    )
    await expect(
      host.storage.auth?.users.getById({ projectId: PROJECT_ID, id: "usr_ben" })
    ).resolves.toMatchObject({ status: "active" })
  })

  // Removal proof: return early from `users.suspend` for a suspended member; Ben then stays the
  // directory's to lift.
  test("suspending someone the directory suspended keeps them suspended", async () => {
    const host = await createHost()
    await host.storage.auth?.applyDirectoryVerdict({
      projectId: PROJECT_ID,
      userId: "usr_ben",
      verdict: { status: "inactive" },
      appliedAt: new Date(),
    })

    await createTestSixb(host).users.suspend(userRef("usr_ben"))

    await expect(
      host.storage.auth?.users.getById({ projectId: PROJECT_ID, id: "usr_ben" })
    ).resolves.toMatchObject({ status: "suspended", suspensionSource: "manual" })
    expect(await host.events.read({ topics: ["users"] })).toEqual([])
  })
})
