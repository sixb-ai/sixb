import { describe, expect, test } from "bun:test"
import type {
  AuthStorage,
  AuthStorageErrorCode,
  CompleteAuthSessionInput,
  CompleteMagicLinkSignInInput,
  CompleteSignInResult,
  ListAuthUsersInput,
  UpdateAuthUserResult,
  UserAttributeChanges,
  UserRecord,
  UserStatus,
} from "../storage/auth"
import { AuthStorageError } from "../storage/auth"

export interface AuthStorageContractSuiteOptions<TStorage extends AuthStorage = AuthStorage> {
  /** Factory that produces a fresh `AuthStorage` instance for each test case. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  /** Optional cleanup invoked after every test case. */
  readonly teardown?: (storage: TStorage) => void | Promise<void>
  /**
   * Locks a user's row as a concurrent writer would, for stores whose updates can run side by side.
   * Without it, concurrent updates run unforced, which is enough for a store that serializes them.
   */
  readonly holdUser?: (
    storage: TStorage,
    user: { readonly projectId: string; readonly id: string }
  ) => Promise<AuthUserHold>
}

export interface AuthUserHold {
  /** Resolves once `count` writers wait on the hold, or once `competing` settles without waiting. */
  readonly waitForWaiters: (count: number, competing: Promise<unknown>) => Promise<void>
  readonly release: () => Promise<void>
}

const projectId = "project-a"
const otherProjectId = "project-b"

function at(value: string): Date {
  return new Date(value)
}

function sessionInput(
  id: string,
  tokenHash = `${id}-hash`,
  absoluteExpiresAt?: Date
): CompleteAuthSessionInput {
  return {
    id,
    tokenHash,
    createdAt: at("2026-05-14T10:10:00.000Z"),
    expiresAt: at("2026-05-21T10:10:00.000Z"),
    absoluteExpiresAt,
  }
}

function bearerSessionInput(id: string) {
  return {
    id,
    projectId,
    userId: "usr_1",
    strategyId: "magic-link",
    tokenHash: "access-1",
    createdAt: at("2026-05-14T10:00:00.000Z"),
    expiresAt: at("2026-06-14T10:00:00.000Z"),
    bearer: {
      clientName: "sixb CLI",
      accessExpiresAt: at("2026-05-14T10:15:00.000Z"),
      refreshTokenHash: "refresh-1",
    },
  }
}

async function expectAuthError(
  promise: Promise<unknown>,
  code: AuthStorageErrorCode
): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AuthStorageError)
  await expect(promise).rejects.toMatchObject({ code })
}

async function createUser(
  storage: AuthStorage,
  input: {
    readonly id?: string
    readonly email?: string
    readonly status?: UserRecord["status"]
    readonly projectId?: string
  } = {}
): Promise<UserRecord> {
  return storage.users.create({
    id: input.id ?? "usr_1",
    projectId: input.projectId ?? projectId,
    email: input.email ?? "ava@acme.com",
    status: input.status,
    createdAt: at("2026-05-14T10:00:00.000Z"),
  })
}

async function completeOidcSignInForAva(
  storage: AuthStorage,
  directoryGroupIds: readonly string[] | undefined,
  attempt: string
): Promise<void> {
  await storage.oidcAuthorizationAttempts.create({
    id: `oidc_${attempt}`,
    projectId,
    strategyId: "entra",
    stateHash: `${attempt}-state`,
    nonceHash: "nonce-hash",
    codeVerifier: "verifier",
    createdAt: at("2026-05-14T10:00:00.000Z"),
    expiresAt: at("2026-05-14T10:10:00.000Z"),
  })
  await storage.completeOidcSignIn({
    projectId,
    oidcAuthorizationAttemptId: `oidc_${attempt}`,
    stateHash: `${attempt}-state`,
    completedAt: at("2026-05-14T10:01:00.000Z"),
    subject: "entra-ava",
    email: "ava@acme.com",
    directoryGroupIds,
    newUserId: "usr_unused",
    session: sessionInput(`ses_${attempt}`),
  })
}

// Someone the project added, who has not signed in yet.
function addPendingAva(storage: AuthStorage, id = "usr_ava"): Promise<UserRecord> {
  return storage.users.addPending({
    id,
    projectId,
    email: "Ava@Acme.com",
    displayName: "Ava Stone",
    attributes: { jobTitle: "Estimator", manager: { type: "user", id: "usr_boss" } },
    createdAt: at("2026-05-14T10:00:00.000Z"),
  })
}

async function inviteAva(storage: AuthStorage): Promise<void> {
  await storage.invitations.createOrUpdateActive({
    id: "inv_ava",
    projectId,
    email: "ava@acme.com",
    groupIds: ["finance"],
    createdAt: at("2026-05-14T10:00:00.000Z"),
    expiresAt: at("2026-05-21T10:00:00.000Z"),
  })
}

async function signInAvaByLink(
  storage: AuthStorage,
  input: Partial<CompleteMagicLinkSignInInput> = {}
): Promise<CompleteSignInResult> {
  const magicLinkId = input.magicLinkId ?? "ml_ava"
  await storage.magicLinks.create({
    id: magicLinkId,
    projectId,
    strategyId: "magic-link",
    email: "ava@acme.com",
    tokenHash: `${magicLinkId}-hash`,
    createdAt: at("2026-05-14T10:00:00.000Z"),
    expiresAt: at("2026-05-14T10:17:00.000Z"),
  })

  return storage.completeMagicLinkSignIn({
    projectId,
    magicLinkId,
    tokenHash: `${magicLinkId}-hash`,
    completedAt: at("2026-05-14T10:03:00.000Z"),
    newUserId: "usr_unused",
    session: sessionInput(`ses_${magicLinkId}`),
    ...input,
  })
}

// Signs Ava in through the "okta" provider with the profile it sends.
async function signInWithOidcProfile(
  storage: AuthStorage,
  input: {
    readonly attemptId: string
    readonly completedAt: string
    readonly displayName?: string
    readonly avatarUrl?: string
    readonly attributes?: UserAttributeChanges
  }
): Promise<CompleteSignInResult> {
  await storage.oidcAuthorizationAttempts.create({
    id: input.attemptId,
    projectId,
    strategyId: "okta",
    stateHash: `${input.attemptId}-state`,
    nonceHash: "nonce-hash",
    codeVerifier: "verifier",
    createdAt: at("2026-05-14T10:00:00.000Z"),
    expiresAt: at("2026-05-14T11:00:00.000Z"),
  })

  return storage.completeOidcSignIn({
    projectId,
    oidcAuthorizationAttemptId: input.attemptId,
    stateHash: `${input.attemptId}-state`,
    completedAt: at(input.completedAt),
    subject: "00u1",
    email: "ava@acme.com",
    displayName: input.displayName,
    avatarUrl: input.avatarUrl,
    attributes: input.attributes,
    newUserId: "usr_unused",
    session: sessionInput(`ses_${input.attemptId}`),
  })
}

/** Two concurrent updates of one user, in the order they committed: the later found the earlier. */
function inCommitOrder(
  a: UpdateAuthUserResult,
  b: UpdateAuthUserResult
): readonly [UpdateAuthUserResult, UpdateAuthUserResult] {
  return Bun.deepEquals(b.previousUser, a.user) ? [a, b] : [b, a]
}

/**
 * Runs the shared `AuthStorage` contract against any storage implementation.
 *
 * The suite is the storage-independent specification for Sixb auth state: users, identities,
 * sessions, invitations, group memberships, service accounts, access tokens,
 * magic links, OIDC attempts, and atomic sign-in completion.
 */
export function runAuthStorageContractSuite<TStorage extends AuthStorage>(
  label: string,
  options: AuthStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.teardown?.(storage)
    }
  }

  /**
   * Runs two updates of usr_1 at once. With a hold, both wait behind it, the first queued first,
   * so each reads only after the other could have written.
   */
  const race = async (
    storage: TStorage,
    first: () => Promise<UpdateAuthUserResult>,
    second: () => Promise<UpdateAuthUserResult>
  ): Promise<UpdateAuthUserResult[]> => {
    const hold = await options.holdUser?.(storage, { projectId, id: "usr_1" })
    if (!hold) return Promise.all([first(), second()])

    let updates: Promise<UpdateAuthUserResult>[] = []
    try {
      const a = first()
      updates = [a]
      await hold.waitForWaiters(1, a)

      const b = second()
      updates = [a, b]
      await hold.waitForWaiters(2, b)
    } finally {
      await hold.release()
    }
    return Promise.all(updates)
  }

  describe(label, () => {
    test("creates users with normalized email and isolates projects", async () => {
      await withStorage(async (storage) => {
        const user = await createUser(storage, {
          email: " Ava@Acme.COM ",
        })

        expect(user.email).toBe("ava@acme.com")
        await expectAuthError(
          storage.users.create({
            id: "usr_duplicate",
            projectId,
            email: "ava@acme.com",
            createdAt: at("2026-05-14T10:01:00.000Z"),
          }),
          "duplicate_user"
        )

        await expect(
          storage.users.create({
            id: "usr_other",
            projectId: otherProjectId,
            email: "ava@acme.com",
            createdAt: at("2026-05-14T10:02:00.000Z"),
          })
        ).resolves.toMatchObject({
          projectId: otherProjectId,
          email: "ava@acme.com",
        })

        const page = await storage.users.list({ projectId, statuses: ["active"] })
        expect(page.users.map((row) => row.id)).toEqual(["usr_1"])
      })
    })

    test("reads users by id in one call, skipping unknown ids and other projects", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { id: "usr_ava", email: "ava@acme.com" })
        await createUser(storage, { id: "usr_ben", email: "ben@acme.com", status: "suspended" })
        await createUser(storage, {
          id: "usr_other",
          email: "cleo@acme.com",
          projectId: otherProjectId,
        })

        const users = await storage.users.getByIds({
          projectId,
          ids: ["usr_ben", "usr_missing", "usr_ava", "usr_other", "usr_ava"],
        })

        const byId = [...users].sort((a, b) => a.id.localeCompare(b.id))
        expect(byId.map((user) => [user.id, user.email, user.status])).toEqual([
          ["usr_ava", "ava@acme.com", "active"],
          ["usr_ben", "ben@acme.com", "suspended"],
        ])
        expect(byId[0]?.createdAt).toEqual(at("2026-05-14T10:00:00.000Z"))

        expect(await storage.users.getByIds({ projectId, ids: [] })).toEqual([])
      })
    })

    test("searches users by display name or email, ignoring case", async () => {
      await withStorage(async (storage) => {
        const people = [
          { id: "usr_ava", email: "ava@acme.com", displayName: "Ava Martin" },
          { id: "usr_ben", email: "ben@martin-family.org", displayName: "Ben Okafor" },
          { id: "usr_cleo", email: "cleo@acme.com", status: "suspended" as const },
          { id: "usr_dan", email: "dan@acme.com", displayName: "Dan 100%_sure" },
          { id: "usr_emilie", email: "emilie@roy.fr", displayName: "Émilie Roy" },
        ]
        for (const [index, person] of people.entries()) {
          await storage.users.create({
            ...person,
            projectId,
            createdAt: at(`2026-05-14T10:0${index}:00.000Z`),
          })
        }
        await storage.users.create({
          id: "usr_other",
          projectId: otherProjectId,
          email: "martin@acme.com",
          createdAt: at("2026-05-14T10:09:00.000Z"),
        })

        const ids = async (input: Omit<ListAuthUsersInput, "projectId">) => {
          const page = await storage.users.list({ projectId, order: "asc", ...input })
          return page.users.map((row) => row.id)
        }

        // A name, an email, either side of the match, and no other project.
        expect(await ids({ search: "MARTIN" })).toEqual(["usr_ava", "usr_ben"])
        expect(await ids({ search: "@acme" })).toEqual(["usr_ava", "usr_cleo", "usr_dan"])
        expect(await ids({ search: "Cleo" })).toEqual(["usr_cleo"])
        expect(await ids({ search: "cleo", statuses: ["active"] })).toEqual([])

        // Text outside ASCII matches as typed, on every provider.
        expect(await ids({ search: "Émilie" })).toEqual(["usr_emilie"])
        expect(await ids({ search: "milie R" })).toEqual(["usr_emilie"])

        // Wildcard characters are plain text.
        expect(await ids({ search: "%" })).toEqual(["usr_dan"])
        expect(await ids({ search: "0%_s" })).toEqual(["usr_dan"])
        expect(await ids({ search: "_" })).toEqual(["usr_dan"])

        const page = await storage.users.list({ projectId, search: "acme", limit: 2, order: "asc" })
        expect(page.users.map((row) => row.id)).toEqual(["usr_ava", "usr_cleo"])
        expect(page.total).toBe(3)
        expect(page.hasMore).toBe(true)
      })
    })

    test("lists the members of a group, with the other filters and their counts", async () => {
      await withStorage(async (storage) => {
        const people = [
          { id: "usr_ava", email: "ava@acme.com" },
          { id: "usr_ben", email: "ben@acme.com", status: "suspended" as const },
          { id: "usr_cleo", email: "cleo@acme.com" },
          { id: "usr_dan", email: "dan@acme.com" },
        ]
        for (const [index, person] of people.entries()) {
          await storage.users.create({
            ...person,
            projectId,
            createdAt: at(`2026-05-14T10:0${index}:00.000Z`),
          })
        }
        // The same ids in another project, where Dan is in the group.
        await createUser(storage, {
          id: "usr_dan",
          email: "dan@acme.com",
          projectId: otherProjectId,
        })

        const join = (userId: string, groupId: string, project = projectId) =>
          storage.groupMemberships.upsert({ projectId: project, userId, groupId, source: "manual" })
        await join("usr_ava", "support")
        await join("usr_ava", "field")
        await join("usr_ben", "support")
        await join("usr_cleo", "support")
        await join("usr_dan", "field")
        await join("usr_dan", "support", otherProjectId)

        const list = async (input: Omit<ListAuthUsersInput, "projectId">) => {
          const page = await storage.users.list({ projectId, order: "asc", ...input })
          return { ids: page.users.map((row) => row.id), total: page.total, hasMore: page.hasMore }
        }

        expect(await list({ groupId: "support" })).toEqual({
          ids: ["usr_ava", "usr_ben", "usr_cleo"],
          total: 3,
          hasMore: false,
        })
        expect(
          await list({ groupId: "support", statuses: ["active"], search: "acme", limit: 1 })
        ).toEqual({ ids: ["usr_ava"], total: 2, hasMore: true })
        expect(await list({ groupId: "nobody" })).toEqual({ ids: [], total: 0, hasMore: false })
      })
    })

    test("upserts identities without mutating canonical user email", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { id: "usr_oidc", email: "ava@acme.com" })

        await storage.identities.upsert({
          projectId,
          strategyId: "okta",
          subject: "00u1",
          userId: "usr_oidc",
          claims: { email: "ava@acme.com" },
          createdAt: at("2026-05-14T10:01:00.000Z"),
        })
        const updated = await storage.identities.upsert({
          projectId,
          strategyId: "okta",
          subject: "00u1",
          userId: "usr_oidc",
          claims: { email: "ava.renamed@acme.com" },
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })

        expect(updated.claims).toEqual({ email: "ava.renamed@acme.com" })
        await expect(storage.users.getById({ projectId, id: "usr_oidc" })).resolves.toMatchObject({
          email: "ava@acme.com",
        })
      })
    })

    // To see this fail, write both columns from the input as given.
    test("updates only the profile fields given, and clears one set to null", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava.png",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const renamed = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava King",
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(renamed.user).toMatchObject({
          displayName: "Ava King",
          avatarUrl: "https://images.acme.com/ava.png",
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })

        const cleared = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          avatarUrl: null,
          updatedAt: at("2026-05-14T10:03:00.000Z"),
        })
        expect(cleared.user.displayName).toBe("Ava King")
        expect(cleared.user.avatarUrl).toBeUndefined()
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toEqual(
          cleared.user
        )

        await expectAuthError(
          storage.users.updateProfile({ projectId, id: "usr_missing", displayName: "Nobody" }),
          "missing_user"
        )
      })
    })

    // To see this fail, return the user as updated in place of the user before the update.
    test("returns the user as a profile update found them", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        const named = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava Lovelace",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
        expect(named.previousUser).toMatchObject({
          id: "usr_1",
          updatedAt: at("2026-05-14T10:00:00.000Z"),
        })
        expect(named.previousUser.displayName).toBeUndefined()

        const renamed = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava King",
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(renamed.previousUser).toEqual(named.user)
      })
    })

    // To see this fail, write the profile even when the values it is given are the stored ones.
    test("leaves a profile alone when an update gives it the values it has", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        const named = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava Lovelace",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const unchanged = await storage.users.updateProfile({
          projectId,
          id: "usr_1",
          displayName: "Ava Lovelace",
          avatarUrl: null,
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })

        expect(unchanged).toEqual({ user: named.user, previousUser: named.user })
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toEqual(named.user)
      })
    })

    // To see this fail, return the updated user as the previous one.
    test("returns the user as a status change found them", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)

        const suspended = await storage.users.updateStatus({
          projectId,
          id: "usr_1",
          status: "suspended",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
        expect(suspended.user).toMatchObject({
          status: "suspended",
          suspensionSource: "manual",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
        expect(suspended.previousUser).toEqual(ava)

        const reactivated = await storage.users.updateStatus({
          projectId,
          id: "usr_1",
          status: "active",
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(reactivated.previousUser).toEqual(suspended.user)
        expect(reactivated.user).toEqual({ ...ava, updatedAt: at("2026-05-14T10:02:00.000Z") })

        await expectAuthError(
          storage.users.updateStatus({ projectId, id: "usr_missing", status: "active" }),
          "missing_user"
        )
      })
    })

    // To see this fail on PostgreSQL, pass `forUpdate: false` to `getUserRowById` in
    // `updateStatus` (`storage/pg/src/auth-storage/users.ts`): both changes then report Ava active.
    test("chains the previous users of concurrent status changes", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)

        const [a, b] = await race(
          storage,
          () =>
            storage.users.updateStatus({
              projectId,
              id: "usr_1",
              status: "suspended",
              updatedAt: at("2026-05-14T10:01:00.000Z"),
            }),
          () =>
            storage.users.updateStatus({
              projectId,
              id: "usr_1",
              status: "active",
              updatedAt: at("2026-05-14T10:02:00.000Z"),
            })
        )

        const [first, second] = inCommitOrder(a, b)
        expect(first.previousUser).toEqual(ava)
        expect(second.previousUser).toEqual(first.user)
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toEqual(
          second.user
        )
      })
    })

    // To see this fail on PostgreSQL, pass `forUpdate: false` to `getUserRowById` in
    // `updateProfile` (`storage/pg/src/auth-storage/users.ts`): the second update then reports
    // Ava unnamed.
    test("chains the previous users of concurrent profile updates, keeping both fields", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)

        const [a, b] = await race(
          storage,
          () =>
            storage.users.updateProfile({
              projectId,
              id: "usr_1",
              displayName: "Ava Lovelace",
              updatedAt: at("2026-05-14T10:01:00.000Z"),
            }),
          () =>
            storage.users.updateProfile({
              projectId,
              id: "usr_1",
              avatarUrl: "https://acme.com/ava.png",
              updatedAt: at("2026-05-14T10:02:00.000Z"),
            })
        )

        const [first, second] = inCommitOrder(a, b)
        expect(first.previousUser).toEqual(ava)
        expect(second.previousUser).toEqual(first.user)
        expect(second.user).toMatchObject({
          displayName: "Ava Lovelace",
          avatarUrl: "https://acme.com/ava.png",
        })
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toEqual(
          second.user
        )
      })
    })

    test("adds a pending user once, however many times and at once", async () => {
      await withStorage(async (storage) => {
        // To see this fail on PostgreSQL, drop the advisory lock in `addPending`
        // (`storage/pg/src/auth-storage/users.ts`): the losers then fail as duplicates.
        const [ava, ...others] = await Promise.all(
          Array.from({ length: 8 }, (_, index) => addPendingAva(storage, `usr_${index}`))
        )

        for (const other of others) expect(other).toEqual(ava)
        expect(ava).toMatchObject({
          email: "ava@acme.com",
          displayName: "Ava Stone",
          attributes: { jobTitle: "Estimator", manager: { type: "user", id: "usr_boss" } },
          status: "pending",
        })
        expect(ava).not.toHaveProperty("joinedAt")

        // A user the project already has is returned as they are, whatever their status.
        const ben = await createUser(storage, {
          id: "usr_ben",
          email: "ben@acme.com",
          status: "suspended",
        })
        await expect(
          storage.users.addPending({ id: "usr_other", projectId, email: "BEN@acme.com" })
        ).resolves.toEqual(ben)
      })
    })

    test("lists pending users apart from active ones", async () => {
      await withStorage(async (storage) => {
        await addPendingAva(storage)
        await createUser(storage, { id: "usr_ben", email: "ben@acme.com" })
        await createUser(storage, { id: "usr_cleo", email: "cleo@acme.com", status: "suspended" })
        const ids = async (statuses?: readonly UserStatus[]) => {
          const page = await storage.users.list({ projectId, statuses, order: "asc" })
          expect(page.total).toBe(page.users.length)
          return page.users.map((user) => user.id)
        }

        expect(await ids(["pending"])).toEqual(["usr_ava"])
        expect(await ids(["active"])).toEqual(["usr_ben"])
        expect(await ids(["pending", "active"])).toEqual(["usr_ava", "usr_ben"])
        expect(await ids(["suspended"])).toEqual(["usr_cleo"])
        expect(await ids()).toEqual(["usr_ava", "usr_ben", "usr_cleo"])
      })
    })

    // To see this fail, make every reactivation leave the user `active`: Ava could then sign in
    // without the invitation nobody sent.
    test("reactivating a user who never signed in makes them pending again", async () => {
      await withStorage(async (storage) => {
        await addPendingAva(storage)
        const update = (status: "active" | "suspended", joinedAt?: Date) =>
          storage.users.updateStatus({ projectId, id: "usr_ava", status, joinedAt })

        expect((await update("suspended")).user.status).toBe("suspended")
        expect((await update("active")).user.status).toBe("pending")

        await storage.suspendUserAndRevokeSessions({
          projectId,
          userId: "usr_ava",
          suspendedAt: at("2026-05-14T10:01:00.000Z"),
        })
        expect((await update("active")).user.status).toBe("pending")

        // Someone let in elsewhere counts as having signed in, the first time only.
        const joinedAt = at("2026-05-14T10:02:00.000Z")
        expect((await update("active", joinedAt)).user).toMatchObject({
          status: "active",
          joinedAt,
        })
        expect((await update("active", at("2026-05-15T10:00:00.000Z"))).user.joinedAt).toEqual(
          joinedAt
        )
      })
    })

    test("changes the attributes given, clears those set to null, and keeps the others", async () => {
      await withStorage(async (storage) => {
        const ava = await addPendingAva(storage)

        const { user, previousUser } = await storage.users.updateProfile({
          projectId,
          id: "usr_ava",
          attributes: { jobTitle: "Lead estimator", manager: null, remote: true },
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })

        expect(previousUser).toEqual(ava)
        expect(user).toEqual({
          ...ava,
          attributes: { jobTitle: "Lead estimator", remote: true },
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
        await expect(storage.users.getById({ projectId, id: "usr_ava" })).resolves.toEqual(user)

        const unchanged = await storage.users.updateProfile({
          projectId,
          id: "usr_ava",
          attributes: { remote: true, manager: null },
        })
        expect(unchanged).toEqual({ user, previousUser: user })
      })
    })

    test("changes an email to one no other user has", async () => {
      await withStorage(async (storage) => {
        await addPendingAva(storage)
        await createUser(storage, { id: "usr_ben", email: "ben@acme.com" })

        const { user } = await storage.users.updateProfile({
          projectId,
          id: "usr_ava",
          email: "Ava.Stone@Acme.com",
        })
        expect(user.email).toBe("ava.stone@acme.com")
        await expect(
          storage.users.getByEmail({ projectId, email: "ava@acme.com" })
        ).resolves.toBeNull()

        await expectAuthError(
          storage.users.updateProfile({ projectId, id: "usr_ava", email: "ben@acme.com" }),
          "duplicate_user"
        )
      })
    })

    test("keeps multiple concurrent sessions per user and never extends expiry on touch", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        const first = await storage.sessions.create({
          id: "ses_1",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-1",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        const second = await storage.sessions.create({
          id: "ses_2",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-2",
          createdAt: at("2026-05-14T10:05:00.000Z"),
          expiresAt: at("2026-05-21T10:05:00.000Z"),
        })

        // Creating a second session no longer revokes the
        // first: both stay active and authenticate independently.
        expect(first.revokedAt).toBeUndefined()
        expect(second.revokedAt).toBeUndefined()
        const storedFirst = await storage.sessions.getById({ projectId, id: "ses_1" })
        expect(storedFirst?.revokedAt).toBeUndefined()

        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_1",
            tokenHash: "hash-1",
            now: at("2026-05-14T10:06:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "ses_1" })
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_2",
            tokenHash: "hash-2",
            now: at("2026-05-14T10:06:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "ses_2" })
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_2",
            tokenHash: "wrong",
            now: at("2026-05-14T10:06:00.000Z"),
          })
        ).resolves.toBeNull()

        const touched = await storage.sessions.touch({
          projectId,
          id: second.id,
          lastSeenAt: at("2026-05-15T10:00:00.000Z"),
        })
        expect(touched.lastSeenAt?.toISOString()).toBe("2026-05-15T10:00:00.000Z")
        expect(touched.expiresAt.toISOString()).toBe("2026-05-21T10:05:00.000Z")

        // Revoking a single session leaves the user's other sessions active.
        await storage.sessions.revoke({
          projectId,
          id: "ses_1",
          revokedAt: at("2026-05-14T10:08:00.000Z"),
        })
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_1",
            tokenHash: "hash-1",
            now: at("2026-05-14T10:09:00.000Z"),
          })
        ).resolves.toBeNull()
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_2",
            tokenHash: "hash-2",
            now: at("2026-05-14T10:09:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "ses_2" })

        // "Sign out everywhere": revokeActiveForUser clears every remaining
        // active session for the user.
        const revoked = await storage.sessions.revokeActiveForUser({
          projectId,
          userId: "usr_1",
          revokedAt: at("2026-05-14T10:10:00.000Z"),
        })
        expect(revoked.map((entry) => entry.id).sort()).toEqual(["ses_2"])
        await expect(
          storage.sessions.listActiveByUserId({
            projectId,
            userId: "usr_1",
            now: at("2026-05-14T10:11:00.000Z"),
          })
        ).resolves.toEqual([])
      })
    })

    test("lists all of a user's sessions, revoked and expired ones too, newest first", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await createUser(storage, { id: "usr_2", email: "ben@acme.com" })

        const session = (id: string, createdAt: string, userId = "usr_1") =>
          storage.sessions.create({
            id,
            projectId,
            userId,
            strategyId: "magic-link",
            tokenHash: `hash-${id}`,
            createdAt: at(createdAt),
            expiresAt: at("2026-05-15T10:00:00.000Z"),
          })

        await session("ses_oldest", "2026-05-14T10:00:00.000Z")
        await session("ses_revoked", "2026-05-14T10:01:00.000Z")
        // Created at the same instant as the one above: the cursor skips within the tie.
        await session("ses_also", "2026-05-14T10:01:00.000Z")
        await session("ses_newest", "2026-05-14T10:02:00.000Z")
        await session("ses_other", "2026-05-14T10:03:00.000Z", "usr_2")
        await storage.sessions.revoke({
          projectId,
          id: "ses_revoked",
          revokedAt: at("2026-05-14T10:05:00.000Z"),
        })

        const first = await storage.sessions.listByUserId({ projectId, userId: "usr_1", limit: 2 })
        expect(first.hasMore).toBe(true)
        expect(first.sessions.map((entry) => entry.id)).toEqual(["ses_newest", "ses_revoked"])
        expect(first.sessions[1]?.revokedAt?.toISOString()).toBe("2026-05-14T10:05:00.000Z")

        const rest = await storage.sessions.listByUserId({
          projectId,
          userId: "usr_1",
          limit: 2,
          before: { createdAt: at("2026-05-14T10:01:00.000Z"), skip: 1 },
        })
        expect(rest.hasMore).toBe(false)
        expect(rest.sessions.map((entry) => entry.id)).toEqual(["ses_also", "ses_oldest"])
        await expect(
          storage.sessions.listByUserId({ projectId: otherProjectId, userId: "usr_1", limit: 2 })
        ).resolves.toEqual({ sessions: [], hasMore: false })
      })
    })

    test("persists and enforces an optional absolute session deadline", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        const capped = await storage.sessions.create({
          id: "ses_capped",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-capped",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
          absoluteExpiresAt: at("2026-05-16T10:00:00.000Z"),
        })
        const uncapped = await storage.sessions.create({
          id: "ses-uncapped",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-uncapped",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-21T10:01:00.000Z"),
        })

        expect(capped.absoluteExpiresAt?.toISOString()).toBe("2026-05-16T10:00:00.000Z")
        expect(uncapped.absoluteExpiresAt).toBeUndefined()
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: capped.id,
            tokenHash: "hash-capped",
            now: at("2026-05-16T09:59:59.999Z"),
          })
        ).resolves.toMatchObject({ id: capped.id })
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: capped.id,
            tokenHash: "hash-capped",
            now: at("2026-05-16T10:00:00.000Z"),
          })
        ).resolves.toBeNull()
        const active = await storage.sessions.listActiveByUserId({
          projectId,
          userId: "usr_1",
          now: at("2026-05-16T10:00:00.000Z"),
        })
        expect(active.map((session) => session.id)).toEqual([uncapped.id])
        // A session past its absolute deadline is no longer active, so there is nothing to revoke.
        const revoked = await storage.sessions.revokeActiveForUser({
          projectId,
          userId: "usr_1",
          revokedAt: at("2026-05-16T10:00:00.000Z"),
        })
        expect(revoked.map((session) => session.id)).toEqual([uncapped.id])
      })
    })

    test("atomically renews valid sessions without exceeding the absolute deadline", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.sessions.create({
          id: "ses_renew",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-renew",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-15T10:00:00.000Z"),
          absoluteExpiresAt: at("2026-05-20T10:00:00.000Z"),
        })

        const renewed = await storage.sessions.renewIfValid({
          projectId,
          id: "ses_renew",
          tokenHash: "hash-renew",
          now: at("2026-05-14T11:00:00.000Z"),
          expiresAt: at("2026-05-25T10:00:00.000Z"),
        })
        expect(renewed?.expiresAt.toISOString()).toBe("2026-05-20T10:00:00.000Z")
        expect(renewed?.lastSeenAt?.toISOString()).toBe("2026-05-14T11:00:00.000Z")

        const monotonic = await storage.sessions.renewIfValid({
          projectId,
          id: "ses_renew",
          tokenHash: "hash-renew",
          now: at("2026-05-14T12:00:00.000Z"),
          expiresAt: at("2026-05-18T10:00:00.000Z"),
        })
        expect(monotonic?.expiresAt.toISOString()).toBe("2026-05-20T10:00:00.000Z")

        await expect(
          storage.sessions.renewIfValid({
            projectId,
            id: "ses_renew",
            tokenHash: "wrong-hash",
            now: at("2026-05-14T13:00:00.000Z"),
            expiresAt: at("2026-05-19T10:00:00.000Z"),
          })
        ).resolves.toBeNull()
        await expect(
          storage.sessions.renewIfValid({
            projectId,
            id: "ses_renew",
            tokenHash: "hash-renew",
            now: at("2026-05-20T10:00:00.000Z"),
            expiresAt: at("2026-05-21T10:00:00.000Z"),
          })
        ).resolves.toBeNull()

        await storage.sessions.create({
          id: "ses_concurrent",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-concurrent",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-15T10:00:00.000Z"),
        })
        await Promise.all([
          storage.sessions.renewIfValid({
            projectId,
            id: "ses_concurrent",
            tokenHash: "hash-concurrent",
            now: at("2026-05-14T11:00:00.000Z"),
            expiresAt: at("2026-05-18T10:00:00.000Z"),
          }),
          storage.sessions.renewIfValid({
            projectId,
            id: "ses_concurrent",
            tokenHash: "hash-concurrent",
            now: at("2026-05-14T11:00:00.000Z"),
            expiresAt: at("2026-05-19T10:00:00.000Z"),
          }),
        ])
        const concurrent = await storage.sessions.getById({ projectId, id: "ses_concurrent" })
        expect(concurrent?.expiresAt.toISOString()).toBe("2026-05-19T10:00:00.000Z")
      })
    })

    test("persists best-effort device metadata on a session", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        const withDevice = await storage.sessions.create({
          id: "ses_device",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-device",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
          userAgent: "Mozilla/5.0 (iPhone)",
          ipAddress: "203.0.113.7",
        })
        expect(withDevice.userAgent).toBe("Mozilla/5.0 (iPhone)")
        expect(withDevice.ipAddress).toBe("203.0.113.7")
        await expect(
          storage.sessions.getById({ projectId, id: "ses_device" })
        ).resolves.toMatchObject({
          userAgent: "Mozilla/5.0 (iPhone)",
          ipAddress: "203.0.113.7",
        })

        // Device metadata is optional; omitting it round-trips as undefined.
        const withoutDevice = await storage.sessions.create({
          id: "ses_plain",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-plain",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-21T10:01:00.000Z"),
        })
        expect(withoutDevice.userAgent).toBeUndefined()
        expect(withoutDevice.ipAddress).toBeUndefined()
      })
    })

    test("lists a user's active sessions, newest activity first", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        await storage.sessions.create({
          id: "ses_a",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-a",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.sessions.create({
          id: "ses_b",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-b",
          createdAt: at("2026-05-14T10:05:00.000Z"),
          expiresAt: at("2026-05-21T10:05:00.000Z"),
        })

        // Revoked sessions are excluded.
        await storage.sessions.create({
          id: "ses_revoked",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-revoked",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-21T10:01:00.000Z"),
        })
        await storage.sessions.revoke({
          projectId,
          id: "ses_revoked",
          revokedAt: at("2026-05-14T10:02:00.000Z"),
        })

        // Another user's session must not leak in.
        await createUser(storage, { id: "usr_2", email: "bo@acme.com" })
        await storage.sessions.create({
          id: "ses_other",
          projectId,
          userId: "usr_2",
          strategyId: "magic-link",
          tokenHash: "hash-other",
          createdAt: at("2026-05-14T10:03:00.000Z"),
          expiresAt: at("2026-05-21T10:03:00.000Z"),
        })

        // ses_a is older than ses_b but has more recent activity, so it sorts first.
        await storage.sessions.touch({
          projectId,
          id: "ses_a",
          lastSeenAt: at("2026-05-15T10:00:00.000Z"),
        })

        const active = await storage.sessions.listActiveByUserId({
          projectId,
          userId: "usr_1",
          now: at("2026-05-15T11:00:00.000Z"),
        })
        expect(active.map((session) => session.id)).toEqual(["ses_a", "ses_b"])
      })
    })

    test("keeps one active invitation per normalized email", async () => {
      await withStorage(async (storage) => {
        const first = await storage.invitations.createOrUpdateActive({
          id: "inv_1",
          projectId,
          email: " Ava@Acme.COM ",
          groupIds: ["commercial"],
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        const updated = await storage.invitations.createOrUpdateActive({
          id: "inv_2",
          projectId,
          email: "ava@acme.com",
          groupIds: ["finance"],
          updatedAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-22T10:00:00.000Z"),
        })

        expect(updated.id).toBe(first.id)
        expect(updated.groupIds).toEqual(["finance"])
        await expect(
          storage.invitations.getActiveByEmail({
            projectId,
            email: "ava@acme.com",
            now: at("2026-05-14T10:02:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "inv_1" })

        await storage.invitations.revoke({
          projectId,
          id: "inv_1",
          revokedAt: at("2026-05-14T10:03:00.000Z"),
        })
        await expect(
          storage.invitations.getActiveByEmail({
            projectId,
            email: "ava@acme.com",
            now: at("2026-05-14T10:04:00.000Z"),
          })
        ).resolves.toBeNull()
      })
    })

    test("moves someone's invitations to their corrected email, and revokes the pending one", async () => {
      await withStorage(async (storage) => {
        const invite = (id: string, email: string) =>
          storage.invitations.createOrUpdateActive({
            id,
            projectId,
            email,
            groupIds: ["finance"],
            createdAt: at("2026-05-14T10:00:00.000Z"),
            expiresAt: at("2026-05-21T10:00:00.000Z"),
          })
        const changedAt = at("2026-05-14T11:00:00.000Z")
        await invite("inv_old", "avva@acme.com")
        const accepted = await storage.invitations.accept({
          projectId,
          id: "inv_old",
          acceptedAt: at("2026-05-14T10:30:00.000Z"),
        })
        const pending = await invite("inv_new", "avva@acme.com")
        const other = await invite("inv_ben", "ben@acme.com")

        await storage.invitations.changeEmail({
          projectId,
          from: " Avva@Acme.com ",
          to: "Ava@Acme.com",
          changedAt,
        })

        const get = (id: string) => storage.invitations.getById({ projectId, id })
        expect(await get("inv_old")).toEqual({
          ...accepted,
          email: "ava@acme.com",
          updatedAt: changedAt,
        })
        expect(await get("inv_new")).toEqual({
          ...pending,
          email: "ava@acme.com",
          status: "revoked",
          revokedAt: changedAt,
          updatedAt: changedAt,
        })
        expect(await get("inv_ben")).toEqual(other)
      })
    })

    test("upserts group memberships idempotently, preserves source, and requires the user", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        await storage.groupMemberships.upsert({
          projectId,
          userId: "usr_1",
          groupId: "commercial",
          source: "invitation",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })
        const repeated = await storage.groupMemberships.upsert({
          projectId,
          userId: "usr_1",
          groupId: "commercial",
          source: "manual",
          createdAt: at("2026-05-14T10:01:00.000Z"),
        })

        expect(repeated.source).toBe("invitation")
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_1" })
        ).resolves.toHaveLength(1)

        await expectAuthError(
          storage.groupMemberships.upsert({
            projectId,
            userId: "usr_missing",
            groupId: "commercial",
            source: "manual",
            createdAt: at("2026-05-14T10:00:00.000Z"),
          }),
          "missing_user"
        )
      })
    })

    test("reads what a list of members shows in one call each", async () => {
      await withStorage(async (storage) => {
        const userIds = ["usr_1", "usr_2", "usr_3", "usr_missing"]
        for (const id of userIds.slice(0, 3))
          await createUser(storage, { id, email: `${id}@acme.com` })
        await createUser(storage, { projectId: "other", email: "usr_1@acme.com" })

        const join = (userId: string, groupId: string, project = projectId) =>
          storage.groupMemberships.upsert({ projectId: project, userId, groupId, source: "manual" })
        await join("usr_2", "sales")
        await join("usr_1", "sales")
        await join("usr_1", "legal")
        await join("usr_1", "finance", "other")
        const memberships = await storage.groupMemberships.listForUsers({ projectId, userIds })
        expect(memberships.map(({ userId, groupId }) => [userId, groupId])).toEqual([
          ["usr_1", "legal"],
          ["usr_1", "sales"],
          ["usr_2", "sales"],
        ])

        for (const [subject, userId] of [
          ["okta_1", "usr_1"],
          ["okta_2", "usr_2"],
          ["okta_3", "usr_3"],
        ] as const) {
          await storage.identities.upsert({ projectId, strategyId: "okta", subject, userId })
        }
        const identities = await storage.identities.listForUsers({
          projectId,
          userIds: ["usr_1", "usr_3"],
        })
        expect(identities.map(({ subject }) => subject).sort()).toEqual(["okta_1", "okta_3"])

        // The session used last counts, though a newer one was never used again and it has ended.
        const createSession = (id: string, userId: string, createdAt: string) =>
          storage.sessions.create({
            id,
            projectId,
            userId,
            strategyId: "okta",
            tokenHash: id,
            createdAt: at(createdAt),
            expiresAt: at("2026-06-14T10:00:00.000Z"),
          })
        await createSession("ses_used", "usr_1", "2026-05-14T10:00:00.000Z")
        await createSession("ses_newer", "usr_1", "2026-05-15T10:00:00.000Z")
        await createSession("ses_other", "usr_2", "2026-05-13T10:00:00.000Z")
        const lastSeenAt = at("2026-05-16T10:00:00.000Z")
        await storage.sessions.touch({ projectId, id: "ses_used", lastSeenAt })
        await storage.sessions.revoke({ projectId, id: "ses_used", revokedAt: lastSeenAt })
        const lastActive = await storage.sessions.lastActiveByUserIds({ projectId, userIds })
        expect([...lastActive].sort()).toEqual([
          ["usr_1", lastSeenAt],
          ["usr_2", at("2026-05-13T10:00:00.000Z")],
        ])

        const invite = (id: string, email: string, createdAt: string, groupIds: string[]) =>
          storage.invitations.createOrUpdateActive({
            id,
            projectId,
            email,
            groupIds,
            createdAt: at(createdAt),
            expiresAt: at("2099-01-01T00:00:00.000Z"),
          })
        await invite("inv_old", "ava@acme.com", "2026-05-14T10:00:00.000Z", ["sales"])
        await storage.invitations.revoke({ projectId, id: "inv_old", revokedAt: lastSeenAt })
        await invite("inv_new", "ava@acme.com", "2026-05-15T10:00:00.000Z", ["legal", "finance"])
        await storage.invitations.revoke({ projectId, id: "inv_new", revokedAt: lastSeenAt })
        await invite("inv_ben", "ben@acme.com", "2026-05-14T10:00:00.000Z", ["sales"])
        await invite("inv_zoe", "zoe@acme.com", "2026-05-14T10:00:00.000Z", ["sales"])
        const latest = await storage.invitations.listLatestByEmails({
          projectId,
          emails: ["Ava@acme.com", "ben@acme.com", "nobody@acme.com"],
        })
        expect(latest.map(({ id, groupIds }) => [id, groupIds]).sort()).toEqual([
          ["inv_ben", ["sales"]],
          ["inv_new", ["legal", "finance"]],
        ])

        const nobody = { projectId, userIds: [] }
        expect(await storage.groupMemberships.listForUsers(nobody)).toEqual([])
        expect(await storage.identities.listForUsers(nobody)).toEqual([])
        expect((await storage.sessions.lastActiveByUserIds(nobody)).size).toBe(0)
        expect(await storage.invitations.listLatestByEmails({ projectId, emails: [] })).toEqual([])
      })
    })

    test("removes group memberships and is idempotent for missing rows and users", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        await storage.groupMemberships.upsert({
          projectId,
          userId: "usr_1",
          groupId: "commercial",
          source: "manual",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })

        const removed = await storage.groupMemberships.remove({
          projectId,
          userId: "usr_1",
          groupId: "commercial",
        })
        expect(removed).toMatchObject({
          projectId,
          userId: "usr_1",
          groupId: "commercial",
          source: "manual",
        })
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_1" })
        ).resolves.toHaveLength(0)

        // Removing an already-removed membership, or one of a missing user, returns null.
        await expect(
          storage.groupMemberships.remove({ projectId, userId: "usr_1", groupId: "commercial" })
        ).resolves.toBeNull()
        await expect(
          storage.groupMemberships.remove({
            projectId,
            userId: "usr_missing",
            groupId: "commercial",
          })
        ).resolves.toBeNull()
      })
    })

    test("manages service accounts and their group memberships", async () => {
      await withStorage(async (storage) => {
        const serviceAccount = await storage.serviceAccounts.create({
          id: "svc_ingest",
          projectId,
          name: "Ingest worker",
          description: "Reads source data into Sixb.",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })
        expect(serviceAccount).toMatchObject({
          id: "svc_ingest",
          name: "Ingest worker",
          status: "active",
        })

        const membership = await storage.serviceAccountGroupMemberships.upsert({
          projectId,
          serviceAccountId: "svc_ingest",
          groupId: "commercial",
          source: "manual",
          createdAt: at("2026-05-14T10:01:00.000Z"),
        })
        expect(membership.groupId).toBe("commercial")
        const repeated = await storage.serviceAccountGroupMemberships.upsert({
          projectId,
          serviceAccountId: "svc_ingest",
          groupId: "commercial",
          source: "invitation",
          createdAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(repeated.source).toBe("manual")

        await expect(
          storage.serviceAccountGroupMemberships.listForServiceAccount({
            projectId,
            serviceAccountId: "svc_ingest",
          })
        ).resolves.toHaveLength(1)
        await expect(
          storage.serviceAccountGroupMemberships.listForGroup({
            projectId,
            groupId: "commercial",
          })
        ).resolves.toMatchObject([{ serviceAccountId: "svc_ingest" }])

        const updated = await storage.serviceAccounts.update({
          projectId,
          id: "svc_ingest",
          name: "Ingest worker v2",
          status: "suspended",
          updatedAt: at("2026-05-14T10:03:00.000Z"),
        })
        expect(updated).toMatchObject({
          name: "Ingest worker v2",
          description: "Reads source data into Sixb.",
          status: "suspended",
        })
        await expect(
          storage.serviceAccounts.update({
            projectId,
            id: "svc_ingest",
            description: "Imports source data into Sixb.",
            updatedAt: at("2026-05-14T10:04:00.000Z"),
          })
        ).resolves.toMatchObject({
          name: "Ingest worker v2",
          description: "Imports source data into Sixb.",
          status: "suspended",
        })
        await expect(
          storage.serviceAccounts.list({ projectId, statuses: ["suspended"] })
        ).resolves.toMatchObject({
          serviceAccounts: [{ id: "svc_ingest" }],
          total: 1,
        })
        await expectAuthError(
          storage.serviceAccountGroupMemberships.upsert({
            projectId,
            serviceAccountId: "svc_missing",
            groupId: "commercial",
            source: "manual",
            createdAt: at("2026-05-14T10:00:00.000Z"),
          }),
          "missing_service_account"
        )
      })
    })

    test("reconciles agent-managed service account memberships", async () => {
      await withStorage(async (storage) => {
        await storage.serviceAccounts.create({
          id: "svc_agent_ops",
          projectId,
          name: "Ops agent",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })
        await storage.serviceAccountGroupMemberships.upsert({
          projectId,
          serviceAccountId: "svc_agent_ops",
          groupId: "manual-extra",
          source: "manual",
          createdAt: at("2026-05-14T10:01:00.000Z"),
        })
        await storage.serviceAccountGroupMemberships.upsert({
          projectId,
          serviceAccountId: "svc_agent_ops",
          groupId: "stale-agent",
          source: "agent",
          createdAt: at("2026-05-14T10:02:00.000Z"),
        })

        const first = await storage.serviceAccountGroupMemberships.reconcileForServiceAccount({
          projectId,
          serviceAccountId: "svc_agent_ops",
          groupIds: ["agent-runtime", "agent-runtime", "ops"],
          source: "agent",
          updatedAt: at("2026-05-14T10:03:00.000Z"),
        })
        expect(first.map((membership) => [membership.groupId, membership.source])).toEqual([
          ["agent-runtime", "agent"],
          ["manual-extra", "manual"],
          ["ops", "agent"],
        ])

        const second = await storage.serviceAccountGroupMemberships.reconcileForServiceAccount({
          projectId,
          serviceAccountId: "svc_agent_ops",
          groupIds: ["ops"],
          source: "agent",
          updatedAt: at("2026-05-14T10:04:00.000Z"),
        })
        expect(second.map((membership) => [membership.groupId, membership.source])).toEqual([
          ["manual-extra", "manual"],
          ["ops", "agent"],
        ])
      })
    })

    test("creates, resolves, touches, lists, and revokes access tokens", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.serviceAccounts.create({
          id: "svc_ingest",
          projectId,
          name: "Ingest worker",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })

        const personal = await storage.accessTokens.create({
          id: "tok_personal",
          projectId,
          name: "Local CLI",
          kind: "personal",
          subject: { type: "user", id: "usr_1" },
          tokenHash: "hash-personal",
          groupIds: ["commercial", "commercial", "finance"],
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-21T10:01:00.000Z"),
        })
        expect(personal.groupIds).toEqual(["commercial", "finance"])
        await expect(
          storage.accessTokens.findValidByTokenHash({
            projectId,
            id: "tok_personal",
            kind: "personal",
            tokenHash: "hash-personal",
            now: at("2026-05-14T10:02:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "tok_personal" })
        await expect(
          storage.accessTokens.findValidByTokenHash({
            projectId,
            id: "tok_personal",
            kind: "personal",
            tokenHash: "wrong",
            now: at("2026-05-14T10:02:00.000Z"),
          })
        ).resolves.toBeNull()

        const touched = await storage.accessTokens.touch({
          projectId,
          id: "tok_personal",
          lastUsedAt: at("2026-05-14T10:03:00.000Z"),
          userAgent: "sixb-cli/0.1",
          ipAddress: "203.0.113.10",
        })
        expect(touched.lastUsedAt?.toISOString()).toBe("2026-05-14T10:03:00.000Z")
        expect(touched.lastUsedUserAgent).toBe("sixb-cli/0.1")

        await storage.accessTokens.create({
          id: "tok_service",
          projectId,
          name: "Sandbox agent",
          kind: "serviceAccount",
          subject: { type: "serviceAccount", id: "svc_ingest" },
          tokenHash: "hash-service",
          createdAt: at("2026-05-14T10:04:00.000Z"),
          expiresAt: at("2026-05-21T10:04:00.000Z"),
        })
        await expect(
          storage.accessTokens.list({
            projectId,
            subject: { type: "serviceAccount", id: "svc_ingest" },
          })
        ).resolves.toMatchObject({
          accessTokens: [{ id: "tok_service" }],
          total: 1,
        })

        await storage.accessTokens.revoke({
          projectId,
          id: "tok_personal",
          revokedAt: at("2026-05-14T10:05:00.000Z"),
        })
        await expect(
          storage.accessTokens.findValidByTokenHash({
            projectId,
            id: "tok_personal",
            kind: "personal",
            tokenHash: "hash-personal",
            now: at("2026-05-14T10:06:00.000Z"),
          })
        ).resolves.toBeNull()
      })
    })

    test("round-trips the creator principal for service accounts and access tokens", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { id: "usr_creator", email: "creator@acme.com" })
        await storage.serviceAccounts.create({
          id: "svc_creator",
          projectId,
          name: "Creator service account",
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })
        await storage.sessions.create({
          id: "ses_creator",
          projectId,
          userId: "usr_creator",
          strategyId: "magic-link",
          tokenHash: "hash-creator",
          createdAt: at("2026-05-14T10:00:30.000Z"),
          expiresAt: at("2026-05-21T10:00:30.000Z"),
        })

        const principals = [
          { type: "user", id: "usr_creator" },
          { type: "serviceAccount", id: "svc_creator" },
          { type: "system", id: "scheduler" },
        ] as const

        for (const [index, principal] of principals.entries()) {
          const accountId = `svc_by_${principal.type}`
          const createdAccount = await storage.serviceAccounts.create({
            id: accountId,
            projectId,
            name: `Service account by ${principal.type}`,
            createdByPrincipal: principal,
            createdBySessionId: "ses_creator",
            createdAt: at(`2026-05-14T10:1${index}:00.000Z`),
          })
          expect(createdAccount.createdByPrincipal).toEqual(principal)
          expect(createdAccount.createdBySessionId).toBe("ses_creator")
          await expect(
            storage.serviceAccounts.getById({ projectId, id: accountId })
          ).resolves.toMatchObject({
            createdByPrincipal: principal,
            createdBySessionId: "ses_creator",
          })

          const tokenId = `tok_by_${principal.type}`
          const createdToken = await storage.accessTokens.create({
            id: tokenId,
            projectId,
            name: `Token by ${principal.type}`,
            kind: "personal",
            subject: { type: "user", id: "usr_creator" },
            tokenHash: `hash-${tokenId}`,
            createdByPrincipal: principal,
            createdBySessionId: "ses_creator",
            createdAt: at(`2026-05-14T10:2${index}:00.000Z`),
            expiresAt: at(`2026-05-21T10:2${index}:00.000Z`),
          })
          expect(createdToken.createdByPrincipal).toEqual(principal)
          expect(createdToken.createdBySessionId).toBe("ses_creator")
          await expect(
            storage.accessTokens.getById({ projectId, id: tokenId })
          ).resolves.toMatchObject({
            createdByPrincipal: principal,
            createdBySessionId: "ses_creator",
          })
        }

        // Omitting the creator round-trips as undefined on every backend.
        const anonymous = await storage.serviceAccounts.create({
          id: "svc_anonymous",
          projectId,
          name: "Anonymous service account",
          createdAt: at("2026-05-14T10:30:00.000Z"),
        })
        expect(anonymous.createdByPrincipal).toBeUndefined()
        expect(anonymous.createdBySessionId).toBeUndefined()
        await expect(
          storage.serviceAccounts.getById({ projectId, id: "svc_anonymous" })
        ).resolves.toMatchObject({ id: "svc_anonymous" })
      })
    })

    test("touch preserves prior access-token metadata when omitted", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.accessTokens.create({
          id: "tok_touch",
          projectId,
          name: "Touch token",
          kind: "personal",
          subject: { type: "user", id: "usr_1" },
          tokenHash: "hash-touch",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })

        const first = await storage.accessTokens.touch({
          projectId,
          id: "tok_touch",
          lastUsedAt: at("2026-05-14T10:01:00.000Z"),
          userAgent: "sixb-cli/0.1",
          ipAddress: "203.0.113.10",
        })
        expect(first.lastUsedUserAgent).toBe("sixb-cli/0.1")
        expect(first.lastUsedIpAddress).toBe("203.0.113.10")

        // A later touch without metadata advances lastUsedAt but keeps the
        // previously captured user agent and IP address.
        const second = await storage.accessTokens.touch({
          projectId,
          id: "tok_touch",
          lastUsedAt: at("2026-05-14T10:05:00.000Z"),
        })
        expect(second.lastUsedAt?.toISOString()).toBe("2026-05-14T10:05:00.000Z")
        expect(second.lastUsedUserAgent).toBe("sixb-cli/0.1")
        expect(second.lastUsedIpAddress).toBe("203.0.113.10")
        await expect(
          storage.accessTokens.getById({ projectId, id: "tok_touch" })
        ).resolves.toMatchObject({
          lastUsedUserAgent: "sixb-cli/0.1",
          lastUsedIpAddress: "203.0.113.10",
        })
      })
    })

    test("lists access tokens with revoked, order, and pagination parity", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        const ids = ["tok_a", "tok_b", "tok_c", "tok_d"]
        for (const [index, id] of ids.entries()) {
          await storage.accessTokens.create({
            id,
            projectId,
            name: `Token ${id}`,
            kind: "personal",
            subject: { type: "user", id: "usr_1" },
            tokenHash: `hash-${id}`,
            createdAt: at(`2026-05-14T10:0${index}:00.000Z`),
            expiresAt: at(`2026-05-21T10:0${index}:00.000Z`),
          })
        }
        await storage.accessTokens.revoke({
          projectId,
          id: "tok_b",
          revokedAt: at("2026-05-14T11:00:00.000Z"),
        })

        // includeRevoked defaults to false: the revoked token is hidden.
        const active = await storage.accessTokens.list({ projectId })
        expect(active.accessTokens.map((token) => token.id)).toEqual(["tok_a", "tok_c", "tok_d"])
        expect(active.total).toBe(3)
        expect(active.hasMore).toBe(false)

        // includeRevoked: true surfaces it again, default order is ascending.
        const all = await storage.accessTokens.list({ projectId, includeRevoked: true })
        expect(all.accessTokens.map((token) => token.id)).toEqual([
          "tok_a",
          "tok_b",
          "tok_c",
          "tok_d",
        ])
        expect(all.total).toBe(4)

        // order: "desc" reverses by createdAt.
        const descending = await storage.accessTokens.list({
          projectId,
          includeRevoked: true,
          order: "desc",
        })
        expect(descending.accessTokens.map((token) => token.id)).toEqual([
          "tok_d",
          "tok_c",
          "tok_b",
          "tok_a",
        ])

        // First page reports hasMore at the page boundary.
        const firstPage = await storage.accessTokens.list({
          projectId,
          includeRevoked: true,
          limit: 2,
        })
        expect(firstPage.accessTokens.map((token) => token.id)).toEqual(["tok_a", "tok_b"])
        expect(firstPage.total).toBe(4)
        expect(firstPage.hasMore).toBe(true)

        // Second page exhausts the result set.
        const secondPage = await storage.accessTokens.list({
          projectId,
          includeRevoked: true,
          limit: 2,
          offset: 2,
        })
        expect(secondPage.accessTokens.map((token) => token.id)).toEqual(["tok_c", "tok_d"])
        expect(secondPage.hasMore).toBe(false)

        // A page that exactly consumes the remainder reports no more.
        const exactBoundary = await storage.accessTokens.list({
          projectId,
          includeRevoked: true,
          limit: 4,
        })
        expect(exactBoundary.accessTokens.map((token) => token.id)).toEqual(ids)
        expect(exactBoundary.hasMore).toBe(false)
      })
    })

    test("lists service accounts with pagination parity", async () => {
      await withStorage(async (storage) => {
        const ids = ["svc_a", "svc_b", "svc_c"]
        for (const [index, id] of ids.entries()) {
          await storage.serviceAccounts.create({
            id,
            projectId,
            name: `Service account ${id}`,
            createdAt: at(`2026-05-14T10:0${index}:00.000Z`),
          })
        }

        // Default order is ascending by createdAt across every backend.
        const all = await storage.serviceAccounts.list({ projectId })
        expect(all.serviceAccounts.map((account) => account.id)).toEqual(ids)
        expect(all.total).toBe(3)
        expect(all.hasMore).toBe(false)

        const firstPage = await storage.serviceAccounts.list({ projectId, limit: 2 })
        expect(firstPage.serviceAccounts.map((account) => account.id)).toEqual(["svc_a", "svc_b"])
        expect(firstPage.total).toBe(3)
        expect(firstPage.hasMore).toBe(true)

        const secondPage = await storage.serviceAccounts.list({
          projectId,
          limit: 2,
          offset: 2,
        })
        expect(secondPage.serviceAccounts.map((account) => account.id)).toEqual(["svc_c"])
        expect(secondPage.hasMore).toBe(false)
      })
    })

    test("rejects invalid access token subjects", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        await expectAuthError(
          storage.accessTokens.create({
            id: "tok_bad_kind",
            projectId,
            name: "Bad kind",
            kind: "serviceAccount",
            subject: { type: "user", id: "usr_1" },
            tokenHash: "hash",
            createdAt: at("2026-05-14T10:00:00.000Z"),
            expiresAt: at("2026-05-21T10:00:00.000Z"),
          }),
          "invalid_input"
        )
        await expectAuthError(
          storage.accessTokens.create({
            id: "tok_missing_subject",
            projectId,
            name: "Missing subject",
            kind: "serviceAccount",
            subject: { type: "serviceAccount", id: "svc_missing" },
            tokenHash: "hash",
            createdAt: at("2026-05-14T10:00:00.000Z"),
            expiresAt: at("2026-05-21T10:00:00.000Z"),
          }),
          "missing_service_account"
        )
      })
    })

    test("creates one active magic link per email and consumes it once", async () => {
      await withStorage(async (storage) => {
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "hash-1",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:15:00.000Z"),
        })
        await storage.magicLinks.create({
          id: "ml_2",
          projectId,
          strategyId: "magic-link",
          email: " ava@acme.com ",
          tokenHash: "hash-2",
          returnTo: "/dashboard",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:16:00.000Z"),
        })

        await expect(storage.magicLinks.getById({ projectId, id: "ml_1" })).resolves.toMatchObject({
          revokedAt: at("2026-05-14T10:01:00.000Z"),
        })
        await expectAuthError(
          storage.magicLinks.consume({
            projectId,
            id: "ml_2",
            tokenHash: "wrong",
            consumedAt: at("2026-05-14T10:02:00.000Z"),
          }),
          "invalid_magic_link"
        )

        await expect(
          storage.magicLinks.consume({
            projectId,
            id: "ml_2",
            tokenHash: "hash-2",
            consumedAt: at("2026-05-14T10:02:00.000Z"),
          })
        ).resolves.toMatchObject({
          returnTo: "/dashboard",
          consumedAt: at("2026-05-14T10:02:00.000Z"),
        })
        await expectAuthError(
          storage.magicLinks.consume({
            projectId,
            id: "ml_2",
            tokenHash: "hash-2",
            consumedAt: at("2026-05-14T10:03:00.000Z"),
          }),
          "invalid_magic_link"
        )
      })
    })

    test("stores OIDC attempts with one-time state consumption", async () => {
      await withStorage(async (storage) => {
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_1",
          projectId,
          strategyId: "okta",
          stateHash: "state-hash",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          returnTo: "/objects",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        await expectAuthError(
          storage.oidcAuthorizationAttempts.consume({
            projectId,
            id: "oidc_1",
            stateHash: "wrong",
            consumedAt: at("2026-05-14T10:01:00.000Z"),
          }),
          "invalid_oidc_attempt"
        )
        await expect(
          storage.oidcAuthorizationAttempts.consume({
            projectId,
            id: "oidc_1",
            stateHash: "state-hash",
            consumedAt: at("2026-05-14T10:01:00.000Z"),
          })
        ).resolves.toMatchObject({
          codeVerifier: "verifier",
          consumedAt: at("2026-05-14T10:01:00.000Z"),
        })
        await expectAuthError(
          storage.oidcAuthorizationAttempts.consume({
            projectId,
            id: "oidc_1",
            stateHash: "state-hash",
            consumedAt: at("2026-05-14T10:02:00.000Z"),
          }),
          "invalid_oidc_attempt"
        )
      })
    })

    test("authorizes a device and atomically starts its bearer session", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.sessions.create({
          id: "ses_browser",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "session-hash",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.deviceAuthorizations.create({
          id: "dva_1",
          projectId,
          deviceCodeHash: "device-code-hash",
          userCode: "BCDF-HJKM",
          clientName: "sixb CLI",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        await expect(
          storage.deviceAuthorizations.getByUserCode({ projectId, userCode: "BCDF-HJKM" })
        ).resolves.toMatchObject({ id: "dva_1", status: "pending", clientName: "sixb CLI" })
        await storage.deviceAuthorizations.approve({
          projectId,
          id: "dva_1",
          userId: "usr_1",
          sessionId: "ses_browser",
          approvedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const complete = (id: string) =>
          storage.completeDeviceAuthorization({
            projectId,
            id: "dva_1",
            deviceCodeHash: "device-code-hash",
            completedAt: at("2026-05-14T10:02:00.000Z"),
            session: bearerSessionInput(id),
          })
        const completed = await complete("ses_cli")

        expect(completed.authorization).toMatchObject({ status: "consumed" })
        expect(completed.session).toMatchObject({
          id: "ses_cli",
          userId: "usr_1",
          bearer: { clientName: "sixb CLI", refreshTokenHash: "refresh-1" },
        })
        await expectAuthError(complete("ses_cli_2"), "invalid_device_authorization")
        await expect(storage.sessions.getById({ projectId, id: "ses_cli_2" })).resolves.toBeNull()
      })
    })

    test("starts a cookie session for a browser that another one approves", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.sessions.create({
          ...bearerSessionInput("ses_browser"),
          tokenHash: "session-hash",
          bearer: undefined,
        })
        await storage.deviceAuthorizations.create({
          id: "dva_1",
          projectId,
          deviceCodeHash: "device-code-hash",
          userCode: "BCDF-HJKM",
          clientName: "Acme viewer",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })
        await storage.deviceAuthorizations.approve({
          projectId,
          id: "dva_1",
          userId: "usr_1",
          sessionId: "ses_browser",
          approvedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const completed = await storage.completeDeviceAuthorization({
          projectId,
          id: "dva_1",
          deviceCodeHash: "device-code-hash",
          completedAt: at("2026-05-14T10:02:00.000Z"),
          session: {
            ...bearerSessionInput("ses_viewer"),
            tokenHash: "viewer-hash",
            bearer: undefined,
          },
        })

        expect(completed.authorization).toMatchObject({ status: "consumed" })
        expect(completed.session).toMatchObject({ id: "ses_viewer", userId: "usr_1" })
        expect(completed.session.bearer).toBeUndefined()
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_viewer",
            tokenHash: "viewer-hash",
            now: at("2026-05-14T10:05:00.000Z"),
          })
        ).resolves.toMatchObject({ id: "ses_viewer" })
      })
    })

    test("keeps bearer and cookie session credentials apart", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.sessions.create(bearerSessionInput("ses_cli"))
        await storage.sessions.create({
          ...bearerSessionInput("ses_cookie"),
          tokenHash: "cookie-hash",
          bearer: undefined,
        })
        const now = at("2026-05-14T10:05:00.000Z")

        await expect(
          storage.sessions.findValidByAccessTokenHash({
            projectId,
            id: "ses_cli",
            tokenHash: "access-1",
            now,
          })
        ).resolves.toMatchObject({ id: "ses_cli" })
        // A bearer access token never works as a cookie secret, and a cookie never as a token.
        await expect(
          storage.sessions.findValidByTokenHash({
            projectId,
            id: "ses_cli",
            tokenHash: "access-1",
            now,
          })
        ).resolves.toBeNull()
        await expect(
          storage.sessions.findValidByAccessTokenHash({
            projectId,
            id: "ses_cookie",
            tokenHash: "cookie-hash",
            now,
          })
        ).resolves.toBeNull()
        // The access token expires before its session.
        await expect(
          storage.sessions.findValidByAccessTokenHash({
            projectId,
            id: "ses_cli",
            tokenHash: "access-1",
            now: at("2026-05-14T10:15:00.000Z"),
          })
        ).resolves.toBeNull()
      })
    })

    test("rotates refresh tokens, tolerates a lost response, and revokes on reuse", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.sessions.create({
          ...bearerSessionInput("ses_cli"),
          absoluteExpiresAt: at("2026-06-20T00:00:00.000Z"),
        })
        const rotate = (refreshTokenHash: string, now: string, generation: number) =>
          storage.sessions.rotateRefreshToken({
            projectId,
            id: "ses_cli",
            refreshTokenHash,
            now: at(now),
            reuseGraceMs: 60_000,
            next: {
              tokenHash: `access-${generation}`,
              accessExpiresAt: new Date(at(now).getTime() + 15 * 60_000),
              refreshTokenHash: `refresh-${generation}`,
              expiresAt: at("2026-07-01T00:00:00.000Z"),
            },
          })

        const rotated = await rotate("refresh-1", "2026-05-15T10:00:00.000Z", 2)
        expect(rotated).toMatchObject({
          status: "rotated",
          session: {
            tokenHash: "access-2",
            bearer: { refreshTokenHash: "refresh-2", previousRefreshTokenHash: "refresh-1" },
          },
        })
        // The idle deadline moves, but never past the absolute one.
        expect(rotated.status === "rotated" && rotated.session.expiresAt.toISOString()).toBe(
          "2026-06-20T00:00:00.000Z"
        )
        // The response was lost; the client retries with the token it still has.
        await expect(rotate("refresh-1", "2026-05-15T10:00:30.000Z", 3)).resolves.toMatchObject({
          status: "rotated",
          session: { bearer: { refreshTokenHash: "refresh-3" } },
        })
        // An unknown token fails without touching the session.
        await expect(rotate("guess", "2026-05-15T10:01:00.000Z", 4)).resolves.toEqual({
          status: "invalid",
        })
        expect((await storage.sessions.getById({ projectId, id: "ses_cli" }))?.revokedAt).toBe(
          undefined
        )
        // A replaced token after the grace window means a copy is in use: end the session.
        await expect(rotate("refresh-2", "2026-05-15T10:05:00.000Z", 4)).resolves.toEqual({
          status: "reused",
        })
        await expect(rotate("refresh-3", "2026-05-15T10:05:01.000Z", 5)).resolves.toEqual({
          status: "invalid",
        })
        const session = await storage.sessions.getById({ projectId, id: "ses_cli" })
        expect(session?.revokedAt).toBeInstanceOf(Date)
      })
    })

    test("completes magic-link sign-in for an existing user", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)
        await storage.sessions.create({
          id: "ses_old",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "old-hash",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:16:00.000Z"),
        })

        const result = await storage.completeMagicLinkSignIn({
          projectId,
          magicLinkId: "ml_1",
          tokenHash: "link-hash",
          completedAt: at("2026-05-14T10:02:00.000Z"),
          newUserId: "usr_unused",
          session: sessionInput("ses_new", "session-hash", at("2026-06-21T10:10:00.000Z")),
        })

        expect(result.user.id).toBe("usr_1")
        expect(result.previousUser).toEqual(ava)
        expect(result.session).toMatchObject({
          id: "ses_new",
          strategyId: "magic-link",
          tokenHash: "session-hash",
          absoluteExpiresAt: at("2026-06-21T10:10:00.000Z"),
        })
        // Signing in again keeps the user's existing session active; concurrent
        // sessions are allowed.
        const oldSession = await storage.sessions.getById({ projectId, id: "ses_old" })
        expect(oldSession?.revokedAt).toBeUndefined()
        await expectAuthError(
          storage.completeMagicLinkSignIn({
            projectId,
            magicLinkId: "ml_1",
            tokenHash: "link-hash",
            completedAt: at("2026-05-14T10:03:00.000Z"),
            newUserId: "usr_unused_2",
            session: sessionInput("ses_replay"),
          }),
          "invalid_magic_link"
        )
      })
    })

    // To see this fail, let `completeMagicLinkSignIn` or `completeOidcSignIn` refuse only a user who
    // does not exist: adding someone would then let them in.
    test("a pending user signs in only with an invitation, as someone new does", async () => {
      await withStorage(async (storage) => {
        await addPendingAva(storage)

        await expectAuthError(signInAvaByLink(storage), "user_creation_not_allowed")
        await expectAuthError(
          signInWithOidcProfile(storage, {
            attemptId: "oidc_refused",
            completedAt: "2026-05-14T10:01:00.000Z",
          }),
          "user_creation_not_allowed"
        )
        await expect(storage.users.getById({ projectId, id: "usr_ava" })).resolves.toMatchObject({
          status: "pending",
        })
      })
    })

    test("a pending user joins as the same user, by link", async () => {
      await withStorage(async (storage) => {
        const ava = await addPendingAva(storage)
        await inviteAva(storage)

        const joined = await signInAvaByLink(storage, { newUserDisplayName: "Someone else" })

        // The name the project gave them stays.
        expect(joined.user).toEqual({
          ...ava,
          status: "active",
          joinedAt: at("2026-05-14T10:03:00.000Z"),
          updatedAt: at("2026-05-14T10:03:00.000Z"),
        })
        expect(joined.previousUser).toEqual(ava)
        expect(joined.invitation).toMatchObject({ id: "inv_ava", status: "accepted" })
        expect(joined.groupMemberships.map((membership) => membership.groupId)).toEqual(["finance"])

        // The next sign-in needs no invitation and changes nothing.
        const again = await signInAvaByLink(storage, { magicLinkId: "ml_again" })
        expect(again.user).toEqual(joined.user)
        expect(again.previousUser).toEqual(joined.user)
      })
    })

    test("a pending user without a name takes the one they give at their first sign-in", async () => {
      await withStorage(async (storage) => {
        await storage.users.addPending({ id: "usr_ava", projectId, email: "ava@acme.com" })
        await inviteAva(storage)

        const { user } = await signInAvaByLink(storage, { newUserDisplayName: "Ava Stone" })

        expect(user).toMatchObject({ id: "usr_ava", displayName: "Ava Stone", status: "active" })
      })
    })

    test("OIDC sets the attributes the provider sends, on new and known users", async () => {
      await withStorage(async (storage) => {
        await addPendingAva(storage)
        await inviteAva(storage)

        const joined = await signInWithOidcProfile(storage, {
          attemptId: "oidc_1",
          completedAt: "2026-05-14T10:01:00.000Z",
          displayName: "Ava King",
          attributes: { jobTitle: "Director", office: "Lyon" },
        })
        expect(joined.user).toMatchObject({
          id: "usr_ava",
          status: "active",
          displayName: "Ava King",
          attributes: {
            jobTitle: "Director",
            office: "Lyon",
            manager: { type: "user", id: "usr_boss" },
          },
        })

        const cleared = await signInWithOidcProfile(storage, {
          attemptId: "oidc_2",
          completedAt: "2026-05-14T10:02:00.000Z",
          attributes: { office: null },
        })
        expect(cleared.user.attributes).toEqual({
          jobTitle: "Director",
          manager: { type: "user", id: "usr_boss" },
        })
      })
    })

    test("creates invited users through magic-link completion and applies groups once", async () => {
      await withStorage(async (storage) => {
        await storage.invitations.createOrUpdateActive({
          id: "inv_1",
          projectId,
          email: "ava@acme.com",
          groupIds: ["commercial", "finance"],
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:02:00.000Z"),
          expiresAt: at("2026-05-14T10:17:00.000Z"),
        })

        const result = await storage.completeMagicLinkSignIn({
          projectId,
          magicLinkId: "ml_1",
          tokenHash: "link-hash",
          completedAt: at("2026-05-14T10:03:00.000Z"),
          newUserId: "usr_new",
          manualGroupIds: ["security-admins"],
          session: sessionInput("ses_new"),
        })

        expect(result.invitation).toMatchObject({
          id: "inv_1",
          status: "accepted",
        })
        expect(result.previousUser).toBeNull()
        const memberships = await storage.groupMemberships.listForUser({
          projectId,
          userId: "usr_new",
        })
        expect(memberships.map((membership) => [membership.groupId, membership.source])).toEqual([
          ["commercial", "invitation"],
          ["finance", "invitation"],
          ["security-admins", "manual"],
        ])
      })
    })

    test("preserves existing membership source when accepting an invitation", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { id: "usr_existing", email: "ava@acme.com" })
        await storage.invitations.createOrUpdateActive({
          id: "inv_1",
          projectId,
          email: "ava@acme.com",
          groupIds: ["commercial", "finance"],
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.groupMemberships.upsert({
          projectId,
          userId: "usr_existing",
          groupId: "commercial",
          source: "manual",
          createdAt: at("2026-05-14T10:01:00.000Z"),
        })
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:02:00.000Z"),
          expiresAt: at("2026-05-14T10:17:00.000Z"),
        })

        await storage.completeMagicLinkSignIn({
          projectId,
          magicLinkId: "ml_1",
          tokenHash: "link-hash",
          completedAt: at("2026-05-14T10:03:00.000Z"),
          newUserId: "usr_unused",
          session: sessionInput("ses_existing"),
        })

        const memberships = await storage.groupMemberships.listForUser({
          projectId,
          userId: "usr_existing",
        })
        expect(memberships.map((membership) => [membership.groupId, membership.source])).toEqual([
          ["commercial", "manual"],
          ["finance", "invitation"],
        ])
      })
    })

    test("does not create missing users when invitation eligibility disappeared", async () => {
      await withStorage(async (storage) => {
        await storage.invitations.createOrUpdateActive({
          id: "inv_1",
          projectId,
          email: "ava@acme.com",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:16:00.000Z"),
        })
        await storage.invitations.revoke({
          projectId,
          id: "inv_1",
          revokedAt: at("2026-05-14T10:02:00.000Z"),
        })

        await expectAuthError(
          storage.completeMagicLinkSignIn({
            projectId,
            magicLinkId: "ml_1",
            tokenHash: "link-hash",
            completedAt: at("2026-05-14T10:03:00.000Z"),
            newUserId: "usr_new",
            session: sessionInput("ses_new"),
          }),
          "user_creation_not_allowed"
        )
        await expect(
          storage.users.getByEmail({ projectId, email: "ava@acme.com" })
        ).resolves.toBeNull()
        await expect(storage.magicLinks.getById({ projectId, id: "ml_1" })).resolves.toMatchObject({
          consumedAt: at("2026-05-14T10:03:00.000Z"),
        })
      })
    })

    test("allows explicit bootstrap creation through magic-link completion", async () => {
      await withStorage(async (storage) => {
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "founder@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:16:00.000Z"),
        })

        const result = await storage.completeMagicLinkSignIn({
          projectId,
          magicLinkId: "ml_1",
          tokenHash: "link-hash",
          completedAt: at("2026-05-14T10:03:00.000Z"),
          newUserId: "usr_founder",
          allowUserCreationWithoutInvitation: true,
          manualGroupIds: ["security-admins"],
          session: sessionInput("ses_founder"),
        })

        expect(result.user).toMatchObject({
          id: "usr_founder",
          email: "founder@acme.com",
        })
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_founder" })
        ).resolves.toMatchObject([{ groupId: "security-admins", source: "manual" }])
      })
    })

    test("consumes valid magic links when an existing user is suspended", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { status: "suspended" })
        await storage.magicLinks.create({
          id: "ml_1",
          projectId,
          strategyId: "magic-link",
          email: "ava@acme.com",
          tokenHash: "link-hash",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:16:00.000Z"),
        })

        await expectAuthError(
          storage.completeMagicLinkSignIn({
            projectId,
            magicLinkId: "ml_1",
            tokenHash: "link-hash",
            completedAt: at("2026-05-14T10:02:00.000Z"),
            newUserId: "usr_unused",
            session: sessionInput("ses_new"),
          }),
          "suspended_user"
        )
        await expect(storage.magicLinks.getById({ projectId, id: "ml_1" })).resolves.toMatchObject({
          consumedAt: at("2026-05-14T10:02:00.000Z"),
        })
      })
    })

    test("completes OIDC sign-in through an existing identity", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage, { id: "usr_oidc", email: "ava@acme.com" })
        await storage.identities.upsert({
          projectId,
          strategyId: "okta",
          subject: "00u1",
          userId: "usr_oidc",
          claims: { email: "ava@acme.com" },
          createdAt: at("2026-05-14T10:00:00.000Z"),
        })
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_1",
          projectId,
          strategyId: "okta",
          stateHash: "state-hash",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-14T10:11:00.000Z"),
        })

        const result = await storage.completeOidcSignIn({
          projectId,
          oidcAuthorizationAttemptId: "oidc_1",
          stateHash: "state-hash",
          completedAt: at("2026-05-14T10:02:00.000Z"),
          subject: "00u1",
          email: "renamed@acme.com",
          claims: { email: "renamed@acme.com" },
          newUserId: "usr_unused",
          session: sessionInput("ses_oidc"),
        })

        expect(result.previousUser).toEqual(ava)
        expect(result.identity).toMatchObject({
          strategyId: "okta",
          subject: "00u1",
          userId: "usr_oidc",
          claims: { email: "renamed@acme.com" },
        })
        await expect(storage.users.getById({ projectId, id: "usr_oidc" })).resolves.toMatchObject({
          email: "ava@acme.com",
        })
      })
    })

    test("links a new OIDC identity to the existing user with its email", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { id: "usr_existing", email: "ava@acme.com" })
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_1",
          projectId,
          strategyId: "okta",
          stateHash: "state-hash",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        const result = await storage.completeOidcSignIn({
          projectId,
          oidcAuthorizationAttemptId: "oidc_1",
          stateHash: "state-hash",
          completedAt: at("2026-05-14T10:01:00.000Z"),
          subject: "00u1",
          email: "ava@acme.com",
          newUserId: "usr_unused",
          session: sessionInput("ses_oidc"),
        })

        expect(result.user.id).toBe("usr_existing")
        expect(result.identity).toMatchObject({ subject: "00u1", userId: "usr_existing" })
        await expect(storage.users.getById({ projectId, id: "usr_unused" })).resolves.toBeNull()
      })
    })

    // To see these fail, return the stored user unchanged from the storage's OIDC sign-in.
    test("refreshes the profile the provider sends on every OIDC sign-in", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)

        // The first sign-in links Ava by her email, the second finds her identity.
        const { user: linked } = await signInWithOidcProfile(storage, {
          attemptId: "oidc_1",
          completedAt: "2026-05-14T10:01:00.000Z",
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava-1.png",
        })
        expect(linked).toMatchObject({
          id: "usr_1",
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava-1.png",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const refreshed = await signInWithOidcProfile(storage, {
          attemptId: "oidc_2",
          completedAt: "2026-05-14T10:02:00.000Z",
          displayName: "Ava King",
          avatarUrl: "https://images.acme.com/ava-2.png",
        })
        // The sign-in also says what it changed: it returns the user as it found them.
        expect(refreshed.previousUser).toEqual(linked)
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toMatchObject({
          displayName: "Ava King",
          avatarUrl: "https://images.acme.com/ava-2.png",
          updatedAt: at("2026-05-14T10:02:00.000Z"),
        })
      })
    })

    test("keeps the profile fields the provider leaves out", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await signInWithOidcProfile(storage, {
          attemptId: "oidc_1",
          completedAt: "2026-05-14T10:01:00.000Z",
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava.png",
        })

        const { user } = await signInWithOidcProfile(storage, {
          attemptId: "oidc_2",
          completedAt: "2026-05-14T10:02:00.000Z",
        })

        expect(user).toMatchObject({
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava.png",
        })
      })
    })

    test("leaves updatedAt alone when the provider sends the same profile", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        const profile = {
          displayName: "Ava Lovelace",
          avatarUrl: "https://images.acme.com/ava.png",
        }
        await signInWithOidcProfile(storage, {
          attemptId: "oidc_1",
          completedAt: "2026-05-14T10:01:00.000Z",
          ...profile,
        })

        const { user } = await signInWithOidcProfile(storage, {
          attemptId: "oidc_2",
          completedAt: "2026-05-14T10:02:00.000Z",
          ...profile,
        })

        expect(user.updatedAt).toEqual(at("2026-05-14T10:01:00.000Z"))
        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toMatchObject({
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
      })
    })

    test("leaves a suspended user's profile alone when their OIDC sign-in is refused", async () => {
      await withStorage(async (storage) => {
        await createUser(storage, { status: "suspended" })

        await expectAuthError(
          signInWithOidcProfile(storage, {
            attemptId: "oidc_1",
            completedAt: "2026-05-14T10:01:00.000Z",
            displayName: "Ava Lovelace",
            avatarUrl: "https://images.acme.com/ava.png",
          }),
          "suspended_user"
        )

        const user = await storage.users.getById({ projectId, id: "usr_1" })
        expect(user?.displayName).toBeUndefined()
        expect(user?.avatarUrl).toBeUndefined()
        expect(user?.updatedAt).toEqual(at("2026-05-14T10:00:00.000Z"))
      })
    })

    test("creates new OIDC users through active invitations and applies groups", async () => {
      await withStorage(async (storage) => {
        await storage.invitations.createOrUpdateActive({
          id: "inv_oidc",
          projectId,
          email: "ava@acme.com",
          groupIds: ["commercial"],
          createdAt: at("2026-05-14T09:59:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_1",
          projectId,
          strategyId: "okta",
          stateHash: "state-hash",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        const result = await storage.completeOidcSignIn({
          projectId,
          oidcAuthorizationAttemptId: "oidc_1",
          stateHash: "state-hash",
          completedAt: at("2026-05-14T10:01:00.000Z"),
          subject: "00u1",
          email: "ava@acme.com",
          displayName: "Ava Chen",
          newUserId: "usr_oidc",
          session: sessionInput("ses_oidc"),
        })

        expect(result.user).toMatchObject({
          id: "usr_oidc",
          email: "ava@acme.com",
          displayName: "Ava Chen",
        })
        expect(result.previousUser).toBeNull()
        expect(result.invitation).toMatchObject({
          id: "inv_oidc",
          status: "accepted",
        })
        expect(result.identity).toMatchObject({
          strategyId: "okta",
          subject: "00u1",
          userId: "usr_oidc",
        })
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_oidc" })
        ).resolves.toMatchObject([{ groupId: "commercial", source: "invitation" }])
      })
    })

    test("does not create new OIDC users without invitation or bootstrap eligibility", async () => {
      await withStorage(async (storage) => {
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_1",
          projectId,
          strategyId: "okta",
          stateHash: "state-hash",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        await expectAuthError(
          storage.completeOidcSignIn({
            projectId,
            oidcAuthorizationAttemptId: "oidc_1",
            stateHash: "state-hash",
            completedAt: at("2026-05-14T10:01:00.000Z"),
            subject: "00u1",
            email: "ava@acme.com",
            newUserId: "usr_oidc",
            session: sessionInput("ses_oidc"),
          }),
          "user_creation_not_allowed"
        )
        await expect(
          storage.users.getByEmail({ projectId, email: "ava@acme.com" })
        ).resolves.toBeNull()
      })
    })

    test("allows OIDC bootstrap user creation with manual groups", async () => {
      await withStorage(async (storage) => {
        await storage.oidcAuthorizationAttempts.create({
          id: "oidc_bootstrap",
          projectId,
          strategyId: "okta",
          stateHash: "bootstrap-state",
          nonceHash: "nonce-hash",
          codeVerifier: "verifier",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-14T10:10:00.000Z"),
        })

        const result = await storage.completeOidcSignIn({
          projectId,
          oidcAuthorizationAttemptId: "oidc_bootstrap",
          stateHash: "bootstrap-state",
          completedAt: at("2026-05-14T10:01:00.000Z"),
          subject: "00u1",
          email: "founder@acme.com",
          allowUserCreationWithoutInvitation: true,
          manualGroupIds: ["security-admins"],
          newUserId: "usr_founder",
          session: sessionInput("ses_oidc_bootstrap"),
        })

        expect(result.user).toMatchObject({
          id: "usr_founder",
          email: "founder@acme.com",
        })
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_founder" })
        ).resolves.toMatchObject([{ groupId: "security-admins", source: "manual" }])
      })
    })

    test("syncs directory memberships to exactly the groups the provider grants", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        for (const [groupId, source] of [
          ["security-admins", "manual"],
          ["commercial", "invitation"],
          ["legacy-team", "directory"],
        ] as const) {
          await storage.groupMemberships.upsert({ projectId, userId: "usr_1", groupId, source })
        }
        const memberships = () =>
          storage.groupMemberships.listForUser({ projectId, userId: "usr_1" })

        await completeOidcSignInForAva(storage, ["security-admins", "field-ops"], "granted")
        // legacy-team is no longer granted; security-admins keeps its manual source.
        const granted = [
          { groupId: "commercial", source: "invitation" },
          { groupId: "field-ops", source: "directory" },
          { groupId: "security-admins", source: "manual" },
        ]
        await expect(memberships()).resolves.toMatchObject(granted)

        // A sign-in that syncs no groups leaves directory memberships alone.
        await completeOidcSignInForAva(storage, undefined, "unsynced")
        await expect(memberships()).resolves.toMatchObject(granted)

        // A provider that grants no groups removes every directory membership.
        await completeOidcSignInForAva(storage, [], "none")
        await expect(memberships()).resolves.toMatchObject([
          { groupId: "commercial", source: "invitation" },
          { groupId: "security-admins", source: "manual" },
        ])
      })
    })

    // To see this fail, return the suspended user as the previous one.
    test("suspends users and revokes active sessions immediately", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)
        await storage.sessions.create({
          id: "ses_1",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-1",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })
        await storage.sessions.create({
          id: "ses_app",
          projectId,
          userId: "usr_1",
          strategyId: "magic-link",
          tokenHash: "hash-app",
          createdAt: at("2026-05-14T10:01:00.000Z"),
          expiresAt: at("2026-05-21T10:01:00.000Z"),
        })

        const suspended = await storage.suspendUserAndRevokeSessions({
          projectId,
          userId: "usr_1",
          suspendedAt: at("2026-05-14T10:05:00.000Z"),
        })

        expect(suspended.user).toMatchObject({ status: "suspended", suspensionSource: "manual" })
        expect(suspended.previousUser).toEqual(ava)
        await expect(storage.sessions.getById({ projectId, id: "ses_1" })).resolves.toMatchObject({
          revokedAt: at("2026-05-14T10:05:00.000Z"),
        })
        await expect(storage.sessions.getById({ projectId, id: "ses_app" })).resolves.toMatchObject(
          {
            revokedAt: at("2026-05-14T10:05:00.000Z"),
          }
        )
      })
    })

    test("lists the identities one strategy linked, in subject order", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await createUser(storage, { id: "usr_2", email: "ben@acme.com" })
        const link = (strategyId: string, subject: string, userId: string) =>
          storage.identities.upsert({
            projectId,
            strategyId,
            subject,
            userId,
            claims: { oid: subject },
            createdAt: at("2026-05-14T10:01:00.000Z"),
          })
        await link("oidc", "sub-b", "usr_2")
        await link("oidc", "sub-a", "usr_1")
        await link("magic-link", "sub-c", "usr_1")

        const identities = await storage.identities.listForStrategy({
          projectId,
          strategyId: "oidc",
        })
        expect(identities.map(({ subject, userId }) => ({ subject, userId }))).toEqual([
          { subject: "sub-a", userId: "usr_1" },
          { subject: "sub-b", userId: "usr_2" },
        ])
        expect(identities[0]?.claims).toEqual({ oid: "sub-a" })
        await expect(
          storage.identities.listForStrategy({ projectId: otherProjectId, strategyId: "oidc" })
        ).resolves.toEqual([])
      })
    })

    // To see this fail, skip the session revocation in `applyDirectoryVerdict`.
    test("an inactive directory verdict suspends the user and revokes their sessions", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)
        await storage.sessions.create({
          id: "ses_1",
          projectId,
          userId: "usr_1",
          strategyId: "oidc",
          tokenHash: "hash-1",
          createdAt: at("2026-05-14T10:00:00.000Z"),
          expiresAt: at("2026-05-21T10:00:00.000Z"),
        })

        const suspended = await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_1",
          verdict: { status: "inactive" },
          appliedAt: at("2026-05-14T10:05:00.000Z"),
        })
        expect(suspended.previousUser).toEqual(ava)
        expect(suspended.user).toEqual({
          ...ava,
          status: "suspended",
          suspensionSource: "directory",
          updatedAt: at("2026-05-14T10:05:00.000Z"),
        })
        await expect(storage.sessions.getById({ projectId, id: "ses_1" })).resolves.toMatchObject({
          revokedAt: at("2026-05-14T10:05:00.000Z"),
        })

        // The same verdict again changes nothing.
        const again = await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_1",
          verdict: { status: "inactive" },
          appliedAt: at("2026-05-14T11:05:00.000Z"),
        })
        expect(again).toEqual({ user: suspended.user, previousUser: suspended.user })

        await expectAuthError(
          storage.applyDirectoryVerdict({
            projectId,
            userId: "usr_missing",
            verdict: { status: "inactive" },
            appliedAt: at("2026-05-14T10:05:00.000Z"),
          }),
          "missing_user"
        )
      })
    })

    // To see this fail, drop the `manual` check at the top of `applyDirectoryVerdict`.
    test("the directory lifts only its own suspensions", async () => {
      await withStorage(async (storage) => {
        const ava = await createUser(storage)
        const ben = await createUser(storage, { id: "usr_2", email: "ben@acme.com" })
        await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_1",
          verdict: { status: "inactive" },
          appliedAt: at("2026-05-14T10:01:00.000Z"),
        })
        const benSuspended = await storage.suspendUserAndRevokeSessions({
          projectId,
          userId: "usr_2",
          suspendedAt: at("2026-05-14T10:01:00.000Z"),
        })

        const active = { status: "active", groupIds: ["members"] } as const
        const avaBack = await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_1",
          verdict: active,
          appliedAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(avaBack.user).toEqual({ ...ava, updatedAt: at("2026-05-14T10:02:00.000Z") })

        const benStill = await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_2",
          verdict: active,
          appliedAt: at("2026-05-14T10:02:00.000Z"),
        })
        expect(benStill).toEqual({ user: benSuspended.user, previousUser: benSuspended.user })
        expect(benSuspended.user).toEqual({
          ...ben,
          status: "suspended",
          suspensionSource: "manual",
          updatedAt: at("2026-05-14T10:01:00.000Z"),
        })
        // A manual suspension also keeps the directory away from the user's groups.
        await expect(
          storage.groupMemberships.listForUser({ projectId, userId: "usr_2" })
        ).resolves.toEqual([])

        // Neither does an inactive verdict turn a manual suspension into the directory's.
        await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_2",
          verdict: { status: "inactive" },
          appliedAt: at("2026-05-14T10:03:00.000Z"),
        })
        await expect(storage.users.getById({ projectId, id: "usr_2" })).resolves.toEqual(
          benSuspended.user
        )
      })
    })

    test("an active directory verdict syncs only directory memberships", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        const grant = (groupId: string, source: "manual" | "directory") =>
          storage.groupMemberships.upsert({
            projectId,
            userId: "usr_1",
            groupId,
            source,
            createdAt: at("2026-05-14T10:00:00.000Z"),
          })
        await grant("security-admins", "manual")
        await grant("members", "directory")
        await grant("finance", "directory")
        const memberships = async () =>
          (await storage.groupMemberships.listForUser({ projectId, userId: "usr_1" }))
            .map(({ groupId, source }) => ({ groupId, source }))
            .sort((a, b) => a.groupId.localeCompare(b.groupId))
        const apply = (groupIds?: readonly string[]) =>
          storage.applyDirectoryVerdict({
            projectId,
            userId: "usr_1",
            verdict: groupIds ? { status: "active", groupIds } : { status: "active" },
            appliedAt: at("2026-05-14T10:05:00.000Z"),
          })

        const unchanged = await apply(["members", "security-admins", "operations"])
        expect(unchanged.user).toEqual(unchanged.previousUser)
        await expect(memberships()).resolves.toEqual([
          { groupId: "members", source: "directory" },
          { groupId: "operations", source: "directory" },
          { groupId: "security-admins", source: "manual" },
        ])

        // A verdict that knows no groups leaves them alone.
        await apply()
        await expect(memberships()).resolves.toHaveLength(3)

        await apply([])
        await expect(memberships()).resolves.toEqual([
          { groupId: "security-admins", source: "manual" },
        ])
      })
    })

    // On PostgreSQL, the `sessions` advisory lock and the row lock in `applyDirectoryVerdict` each
    // prevent this. To see it fail, drop both: the directory then reactivates Ava over the manual
    // suspension.
    test("never lifts a manual suspension that races a directory reactivation", async () => {
      await withStorage(async (storage) => {
        await createUser(storage)
        await storage.applyDirectoryVerdict({
          projectId,
          userId: "usr_1",
          verdict: { status: "inactive" },
          appliedAt: at("2026-05-14T10:01:00.000Z"),
        })

        // The suspension queues first, so a reactivation that read Ava without waiting for it
        // would write over it.
        await race(
          storage,
          () =>
            storage.suspendUserAndRevokeSessions({
              projectId,
              userId: "usr_1",
              suspendedAt: at("2026-05-14T10:02:00.000Z"),
            }),
          () =>
            storage.applyDirectoryVerdict({
              projectId,
              userId: "usr_1",
              verdict: { status: "active" },
              appliedAt: at("2026-05-14T10:02:00.000Z"),
            })
        )

        await expect(storage.users.getById({ projectId, id: "usr_1" })).resolves.toMatchObject({
          status: "suspended",
          suspensionSource: "manual",
        })
      })
    })
  })
}
