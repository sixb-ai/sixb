import { describe, expect, spyOn, test } from "bun:test"
import {
  type AuthorizationContext,
  AuthorizationError,
  can,
  currentUser,
  defineGroup,
  defineMembershipPolicy,
  defineObjectType,
  defineRole,
  prop,
  ref,
  SixbHost,
  stringEnum,
  userRef,
} from "../src"
import type { AuthenticatedUserRequestSession, OidcAuthStrategy } from "../src/auth"
import { type AuthorizationContext as Context, emptyGrantIndex } from "../src/authorization"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const PROJECT_ID = "pending-members"
const owners = defineGroup("owners")
const admins = defineGroup("admins")
const finance = defineGroup("finance")
const legal = defineGroup("legal")

const Task = defineObjectType({
  id: "Task",
  name: "Task",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("assignee", ref.user(), { nullable: true, query: { searchable: true, filterable: true } }),
  ],
})

type Deps = ReturnType<typeof createTestRuntimeDeps>

/** Signs in whoever the test says, with the claims the provider sends about them. */
function oidcStrategy(): OidcAuthStrategy & { claims: Record<string, unknown> } {
  let attempts = 0

  return {
    id: "okta",
    kind: "oidc",
    claims: {},
    async startOidcSignIn(): Promise<never> {
      throw new Error("unused")
    },
    async deliverInvitation() {
      return { status: "sent" }
    },
    providerProfileFields: () => [],
    providerUserAttributes: (claims) => {
      if (claims.broken) throw new Error("claims.address is undefined")
      return {
        office: claims.office,
        startYear: claims.start_year,
        manager: claims.manager,
        ...(claims.shoe_size === undefined ? {} : { shoeSize: claims.shoe_size }),
      }
    },
    async completeOidcSignIn(input) {
      attempts += 1
      const id = `oidc_${attempts}`
      await input.authStorage.oidcAuthorizationAttempts.create({
        id,
        projectId: input.projectId,
        strategyId: "okta",
        stateHash: id,
        nonceHash: "nonce",
        codeVerifier: "verifier",
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      const result = await input.authStorage.completeOidcSignIn({
        projectId: input.projectId,
        oidcAuthorizationAttemptId: id,
        stateHash: id,
        completedAt: new Date(),
        subject: String(this.claims.email),
        email: String(this.claims.email),
        claims: this.claims,
        newUserId: `usr_new_${attempts}`,
        session: input.session,
      })
      return { ...result, returnTo: "/" }
    },
  }
}

function createProject() {
  const deps = createTestRuntimeDeps()
  const strategy = oidcStrategy()
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [Task],
    ...deps,
    groups: [owners, admins, finance, legal],
    roles: [defineRole("everyone", { grantedTo: [finance], grants: [can.view(Task)] })],
    membershipPolicies: [
      defineMembershipPolicy("finance-members", {
        grantedTo: [admins],
        scope: [finance],
        can: ["invite", "editProfiles", "assignGroups", "suspend"],
      }),
      defineMembershipPolicy("every-member", {
        grantedTo: [owners],
        scope: [owners, admins, finance, legal],
        can: ["editProfiles"],
      }),
    ],
    users: {
      attributes: {
        jobTitle: "string",
        manager: ref.user(),
        office: stringEnum(["Lyon", "Paris"]),
        startYear: "integer",
        remote: "boolean",
      },
    },
    auth: strategy,
  })

  const signIn = (email: string, claims: Record<string, unknown> = {}) => {
    strategy.claims = { email, ...claims }
    return host.auth.completeOidcSignIn({
      requestUrl: "http://localhost/auth/callback",
      requestOrigin: "http://localhost",
      session: {
        id: `ses_${Bun.randomUUIDv7()}`,
        tokenHash: "hash",
        createdAt: new Date(),
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    })
  }

  return { deps, host, sixb: createTestSixb(host), signIn }
}

/** The administrator of finance, signed in. */
async function administrator(deps: Deps): Promise<AuthenticatedUserRequestSession> {
  const { auth } = deps.storage
  const user = await auth.users.create({
    id: "usr_admin",
    projectId: PROJECT_ID,
    email: "admin@acme.com",
  })
  await auth.groupMemberships.upsert({
    projectId: PROJECT_ID,
    userId: user.id,
    groupId: "admins",
    source: "manual",
  })

  return {
    authenticated: true,
    credentialSource: "session",
    principal: { type: "user", id: user.id },
    user,
    session: await auth.sessions.create({
      id: "ses_admin",
      projectId: PROJECT_ID,
      userId: user.id,
      strategyId: "okta",
      tokenHash: "hash",
      createdAt: new Date(),
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    }),
    groupIds: ["admins"],
  }
}

const destination = { requestOrigin: "http://localhost", returnTo: "/" }

const eventTypes = async (host: SixbHost) =>
  (await host.events.read({ topics: ["users"] })).map((event) => event.type)

function memberContext(id: string): AuthorizationContext {
  return {
    principal: { type: "user", id },
    groupIds: ["finance"],
    roleIds: ["everyone"],
    grants: {
      ...emptyGrantIndex(),
      "view:users": true,
      "view:object": new Set(["Task"]),
    } as Context["grants"],
  }
}

describe("sixb.users.add", () => {
  test("adds someone work can be assigned to, and who keeps it once they sign in", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)

    const ava = await sixb.users.add({ email: " Ava@Acme.com ", displayName: "Ava Stone" })
    expect(ava).toEqual({
      id: expect.stringMatching(/^usr_/),
      email: "ava@acme.com",
      displayName: "Ava Stone",
      status: "pending",
      attributes: {},
    })
    await sixb.objects(Task).upsert({ properties: { id: "task-1", assignee: userRef(ava.id) } })

    await host.auth.invite(admin, { email: ava.email, groups: [finance] }, destination)
    const signedIn = await signIn(ava.email)
    expect(signedIn.user).toMatchObject({ id: ava.id, status: "active" })

    const mine = await createTestSixb(host, { authorization: memberContext(ava.id) })
      .objects(Task)
      .query()
      .where(({ p }) => p.assignee.eq(currentUser()))
      .list()
    expect(mine.objects.map((task) => task.primaryId)).toEqual(["task-1"])
  })

  test("returns a member the project already has as they are", async () => {
    const { sixb } = createProject()
    const ava = await sixb.users.add({ email: "ava@acme.com", displayName: "Ava Stone" })
    await sixb.users.suspend(userRef(ava.id))

    expect(await sixb.users.add({ email: "AVA@acme.com", displayName: "Someone else" })).toEqual({
      ...ava,
      status: "suspended",
    })
  })

  // Removal proof: let a pending user in where storage asks for an invitation.
  test("gives no access: signing in still takes an invitation", async () => {
    const { host, sixb, signIn } = createProject()
    const ava = await sixb.users.add({ email: "ava@acme.com" })

    const refusal = await signIn("ava@acme.com").catch((error: unknown) => error)
    expect(refusal).toMatchObject({ code: "user_creation_not_allowed" })
    expect(await sixb.users.get(userRef(ava.id))).toMatchObject({ status: "pending" })
    expect(await eventTypes(host)).toEqual([])
  })

  test("refuses an address that is none, and an attribute it cannot keep", async () => {
    const { sixb } = createProject()

    for (const email of ["", "ava", "ava@", "@acme.com", "ava stone@acme.com", "a@b@acme.com"]) {
      await expect(sixb.users.add({ email })).rejects.toThrow("is not an email address")
    }
    await expect(
      sixb.users.add({ email: "ava@acme.com", attributes: { shoeSize: 38 } })
    ).rejects.toThrow("[Sixb] Unknown user attribute 'shoeSize'.")
    expect(await sixb.users.list({ status: "all" })).toMatchObject({ total: 0 })
  })

  // Removal proof: drop `assertPrivileged` from `users.add` or from `requireMember`.
  test("no grant lets a person, or the agent acting for one, add or update a member", async () => {
    const { host, sixb } = createProject()
    const ava = await sixb.users.add({ email: "ava@acme.com" })
    const member = createTestSixb(host, { authorization: memberContext("usr_reader") })

    await expect(member.users.add({ email: "ben@acme.com" })).rejects.toBeInstanceOf(
      AuthorizationError
    )
    await expect(
      member.users.update(userRef(ava.id), { attributes: { jobTitle: "CEO" } })
    ).rejects.toBeInstanceOf(AuthorizationError)
  })
})

describe("sixb.users.list", () => {
  test("lists pending members with active ones, and on their own", async () => {
    const { deps, sixb } = createProject()
    await administrator(deps)
    await sixb.users.add({ email: "ava@acme.com" })
    await sixb.users.suspend(await addedRef(sixb, "gone@acme.com"))
    const emails = async (status?: "pending" | "active" | "all") =>
      (await sixb.users.list({ status })).users.map((user) => user.email).sort()

    expect(await emails()).toEqual(["admin@acme.com", "ava@acme.com"])
    expect(await emails("pending")).toEqual(["ava@acme.com"])
    expect(await emails("active")).toEqual(["admin@acme.com"])
    expect(await emails("all")).toHaveLength(3)
  })
})

const addedRef = async (sixb: ReturnType<typeof createProject>["sixb"], email: string) =>
  userRef((await sixb.users.add({ email })).id)

describe("sixb.users.update", () => {
  test("sets attributes, clears those set to null, and announces what changed", async () => {
    const { host, sixb } = createProject()
    const boss = await addedRef(sixb, "boss@acme.com")
    const ava = userRef(
      (await sixb.users.add({ email: "ava@acme.com", attributes: { remote: true } })).id
    )

    const updated = await sixb.users.update(ava, {
      attributes: { jobTitle: " Estimator ", manager: boss, remote: null },
    })
    expect(updated.attributes).toEqual({ jobTitle: "Estimator", manager: boss })

    // The values she has now: nothing changes, so nothing is announced.
    await sixb.users.update(ava, { attributes: { jobTitle: "Estimator" } })

    const [event, ...others] = await host.events.read({ topics: ["users"] })
    expect(others).toEqual([])
    expect(event).toMatchObject({ type: "user.profile.updated", payload: { user: updated } })
    expect(event?.payload).toHaveProperty("changes", {
      attributes: {
        jobTitle: { operation: "created", after: "Estimator" },
        manager: { operation: "created", after: boss },
        remote: { operation: "cleared", before: true, after: null },
      },
    })
    expect(event?.payload).not.toHaveProperty("requestedBy")
  })

  // Removal proof: test the name's truth before normalizing it; `""` is then kept as her name.
  test("a blank name clears it, as null does", async () => {
    const { sixb } = createProject()
    const ava = userRef((await sixb.users.add({ email: "ava@acme.com", displayName: "Ava" })).id)

    for (const displayName of ["", "  ", null]) {
      await sixb.users.update(ava, { displayName: "Ava" })
      expect(await sixb.users.update(ava, { displayName })).not.toHaveProperty("displayName")
    }
  })

  test("refuses a value of another type, and a user nobody can reference", async () => {
    const { sixb } = createProject()
    const ava = await addedRef(sixb, "ava@acme.com")
    const gone = await addedRef(sixb, "gone@acme.com")
    await sixb.users.suspend(gone)
    const refused = [
      [{ jobTitle: 3 }, "'jobTitle' must be a string"],
      [{ office: "Nice" }, `'office' must be one of "Lyon", "Paris"`],
      [{ startYear: 20.5 }, "'startYear' must be an integer"],
      [{ manager: "usr_boss" }, "'manager' must be a user reference"],
      [{ manager: userRef("usr_missing") }, "which does not exist"],
      [{ manager: gone }, "who is suspended"],
      [{ jobTitle: "a".repeat(1_001) }, "at most 1000 characters"],
    ] as const

    for (const [attributes, message] of refused) {
      await expect(sixb.users.update(ava, { attributes })).rejects.toThrow(message)
    }
    await expect(sixb.users.update(ava, {})).rejects.toThrow(
      "needs email, displayName or attributes"
    )
    expect((await sixb.users.get(ava))?.attributes).toEqual({})
  })

  test("keeps a manager who was suspended since", async () => {
    const { sixb } = createProject()
    const boss = await addedRef(sixb, "boss@acme.com")
    const ava = await addedRef(sixb, "ava@acme.com")
    await sixb.users.update(ava, { attributes: { manager: boss } })
    await sixb.users.suspend(boss)

    const updated = await sixb.users.update(ava, {
      attributes: { manager: boss, jobTitle: "Estimator" },
    })
    expect(updated.attributes).toEqual({ manager: boss, jobTitle: "Estimator" })
  })

  test("corrects a name and an email until they sign in, and the old invitation stops working", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)
    const ava = await addedRef(sixb, "avva@acme.com")
    await host.auth.invite(admin, { email: "avva@acme.com", groups: [finance] }, destination)

    expect(
      await sixb.users.update(ava, { email: "ava@acme.com", displayName: "Ava Stone" })
    ).toMatchObject({ id: ava.id, email: "ava@acme.com", displayName: "Ava Stone" })

    // Removal proof: drop `invitations.changeEmail` from `applyMemberChanges`.
    await expect(signIn("avva@acme.com")).rejects.toMatchObject({
      code: "user_creation_not_allowed",
    })

    await host.auth.invite(admin, { email: "ava@acme.com", groups: [finance] }, destination)
    expect((await signIn("ava@acme.com")).user.id).toBe(ava.id)

    // Removal proof: compare what was sent rather than what changed in `applyMemberChanges`. An
    // import sends the same name again at each run, whether they signed in or not.
    expect(
      await sixb.users.update(ava, {
        email: "Ava@acme.com",
        displayName: "Ava Stone",
        attributes: { jobTitle: "Estimator" },
      })
    ).toMatchObject({ status: "active", attributes: { jobTitle: "Estimator" } })

    // Removal proof: drop the `joinedAt` check from `applyMemberChanges`.
    for (const changes of [{ email: "other@acme.com" }, { displayName: "Someone else" }]) {
      await expect(sixb.users.update(ava, changes)).rejects.toThrow("has signed in")
    }
    expect(await sixb.users.get(ava)).toMatchObject({
      email: "ava@acme.com",
      displayName: "Ava Stone",
    })
  })
})

describe("attributes the identity provider fills", () => {
  test("are set at each sign-in and refused from anyone else", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)
    await host.auth.invite(admin, { email: "ava@acme.com", groups: [finance] }, destination)

    const { user } = await signIn("ava@acme.com", { office: "Lyon" })
    const ava = userRef(user.id)
    expect((await sixb.users.get(ava))?.attributes).toEqual({ office: "Lyon" })

    await expect(sixb.users.update(ava, { attributes: { office: "Paris" } })).rejects.toThrow(
      "The identity provider manages office"
    )
    // The value the provider set is no change. Removal proof: refuse every managed attribute sent.
    await sixb.users.update(ava, { attributes: { office: "Lyon", jobTitle: "Estimator" } })

    await signIn("ava@acme.com", { office: "Paris" })
    expect((await sixb.users.get(ava))?.attributes).toEqual({
      office: "Paris",
      jobTitle: "Estimator",
    })
    const { members } = await host.auth.listMembers(admin)
    expect(members.find((member) => member.user.id === ava.id)?.managedAttributeIds).toEqual([
      "office",
    ])
  })

  // Removal proof: rethrow in `acceptedUserAttributes`; the sign-in then fails.
  test("never make a sign-in fail, whatever the provider sends", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)
    await host.auth.invite(admin, { email: "ava@acme.com", groups: [finance] }, destination)

    const { user } = await signIn("ava@acme.com", {
      office: "Nice",
      start_year: 2024,
      shoe_size: 38,
      manager: { type: "user", id: "usr_admin" },
    })

    expect((await sixb.users.get(userRef(user.id)))?.attributes).toEqual({ startYear: 2024 })

    // Nor whatever the project's own function does with the claims.
    await signIn("ava@acme.com", { broken: true, start_year: 2025 })
    expect((await sixb.users.get(userRef(user.id)))?.attributes).toEqual({ startYear: 2024 })
    expect((await host.auth.listMembers(admin)).total).toBe(1)
  })
})

describe("members administration", () => {
  test("inviting someone adds them, and they join as that member", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)

    await host.auth.invite(admin, { email: "ava@acme.com", groups: [finance] }, destination)
    const ava = await sixb.users.get({ email: "ava@acme.com" })
    expect(ava).toMatchObject({ status: "pending" })

    expect((await signIn("ava@acme.com")).user.id).toBe(ava?.id as string)
    // One `user.joined`, though the member was there before: it tells of the first sign-in.
    expect(await eventTypes(host)).toEqual(["user.invited", "user.joined"])
  })

  // Removal proof: return `heldGroupIds` from `placingGroupIds` for a pending member, or read only
  // the invitation that still works.
  test("a pending member shows only to those who manage the groups they are invited to", async () => {
    const { deps, host, sixb } = createProject()
    const admin = await administrator(deps)
    const hidden = await sixb.users.add({ email: "lea@acme.com" })
    await deps.storage.auth.invitations.createOrUpdateActive({
      id: "inv_lea",
      projectId: PROJECT_ID,
      email: "lea@acme.com",
      groupIds: ["legal"],
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })
    await sixb.users.add({ email: "ava@acme.com" })

    const emails = async () =>
      (await host.auth.listMembers(admin)).members.map((member) => member.user.email)
    expect(await emails()).toContain("ava@acme.com")
    expect(await emails()).not.toContain("lea@acme.com")

    // Nor once the invitation no longer works: she is still legal's to manage.
    await deps.storage.auth.invitations.revoke({
      projectId: PROJECT_ID,
      id: "inv_lea",
      revokedAt: new Date(),
    })
    expect(await emails()).not.toContain("lea@acme.com")
    // Nor once legal corrected her address.
    await sixb.users.update(userRef(hidden.id), { email: "lea.roy@acme.com" })
    expect(await emails()).not.toContain("lea.roy@acme.com")
    await expect(
      host.auth.updateMember(admin, { userId: hidden.id, displayName: "Lea" })
    ).rejects.toMatchObject({ code: "missing_user" })
  })

  // Removal proof: read a member's groups, invitation, sessions or identities inside a loop of
  // `listMembers`.
  test("listing members takes as many reads for two people as for twenty", async () => {
    const { deps, host, sixb, signIn } = createProject()
    const admin = await administrator(deps)
    const { users, groupMemberships, invitations, identities, sessions } = deps.storage.auth

    const invite = async (name: string) => {
      const email = `${name}@acme.com`
      await host.auth.invite(admin, { email, groups: [finance] }, destination)
      return email
    }
    const reads = async () => {
      let count = 0
      const spies = [users, groupMemberships, invitations, identities, sessions].flatMap((store) =>
        Object.getOwnPropertyNames(Object.getPrototypeOf(store))
          .filter((method) => method !== "constructor")
          .map((method) => {
            const read = Reflect.get(store, method)
            return spyOn(store, method as never).mockImplementation(((...args: unknown[]) => {
              count += 1
              return Reflect.apply(read, store, args)
            }) as never)
          })
      )
      const { total } = await host.auth.listMembers(admin)
      for (const spy of spies) spy.mockRestore()
      return { count, total }
    }

    await invite("ava")
    await signIn(await invite("ben"))
    const few = await reads()

    for (let index = 0; index < 9; index++) {
      await invite(`pending-${index}`)
      await signIn(await invite(`joined-${index}`))
    }
    await sixb.users.add({ email: "added@acme.com" })

    expect(few).toEqual({ count: 5, total: 2 })
    expect(await reads()).toEqual({ count: 5, total: 21 })
  })

  test("editProfiles lets an administrator edit a member, and the event says who did", async () => {
    const { deps, host, sixb } = createProject()
    const admin = await administrator(deps)
    const ava = await sixb.users.add({ email: "ava@acme.com" })

    const { user } = await host.auth.updateMember(admin, {
      userId: ava.id,
      displayName: "Ava Stone",
      attributes: { jobTitle: "Estimator" },
    })

    expect(user).toMatchObject({ displayName: "Ava Stone", attributes: { jobTitle: "Estimator" } })
    const [event] = await host.events.read({ topics: ["users"] })
    expect(event?.payload).toMatchObject({ requestedBy: { type: "user", id: "usr_admin" } })

    // Without the operation, an administrator of the same group sees nobody to edit.
    const other = { ...admin, groupIds: ["finance"] }
    await expect(
      host.auth.updateMember(other, { userId: ava.id, displayName: "Ava" })
    ).rejects.toMatchObject({ code: "missing_user" })
  })

  // Whoever holds the address signs in as this member. Removal proof: drop the `canChangeEmails`
  // check from `updateMember`; the finance administrator then takes over a member legal invited, by
  // inviting them again, and one the project's code added.
  test("only an administrator of every group changes the email of a pending member", async () => {
    const { deps, host, sixb } = createProject()
    const admin = await administrator(deps)
    const owner = { ...admin, groupIds: ["owners"] }
    const lea = await sixb.users.add({ email: "lea@acme.com" })
    await deps.storage.auth.invitations.createOrUpdateActive({
      id: "inv_lea",
      projectId: PROJECT_ID,
      email: "lea@acme.com",
      groupIds: ["legal"],
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })
    await host.auth.invite(admin, { email: "lea@acme.com", groups: [finance] }, destination)
    const ceo = await sixb.users.add({ email: "ceo@acme.com" })

    const changeable = async (caller: AuthenticatedUserRequestSession) =>
      (await host.auth.listMembers(caller)).members
        .filter((member) => member.capabilities.changeEmail)
        .map((member) => member.user.email)
        .sort()
    expect(await changeable(admin)).toEqual([])
    expect(await changeable(owner)).toEqual(["ceo@acme.com", "lea@acme.com"])

    for (const { id: userId } of [lea, ceo]) {
      await host.auth.updateMember(admin, { userId, displayName: "Someone" })
      await expect(
        host.auth.updateMember(admin, { userId, email: "mallory@acme.com" })
      ).rejects.toMatchObject({ code: "authorization_denied" })
    }

    const { user } = await host.auth.updateMember(owner, {
      userId: ceo.id,
      email: "chief@acme.com",
    })
    expect(user).toMatchObject({ id: ceo.id, email: "chief@acme.com" })
  })
})
