import { MAX_EMAIL_LENGTH } from "../auth/member-changes"
import { assertAuthorized, assertPrivileged } from "../authorization"
import { compareStrings } from "../json"
import { type GroupRef, groupRef, groupReferenceProblem } from "../ontology/group-ref"
import { isUserRef, type UserRef } from "../ontology/user-ref"
import type { SixbRuntimeContext } from "../runtime/types"
import type { GroupReference } from "../security/types"
import type { UserRecord, UserStatus } from "../storage"
import type { UserAttributesInput } from "./attributes"
import type { UserProfile, UserProfileOf } from "./profile"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const MAX_SEARCH_LENGTH = 200

export interface ListUsersInput {
  /** Which members to list. Defaults to everyone but suspended members, pending ones included. */
  readonly status?: UserStatus | "all"
  /**
   * Keep members whose display name or email contains this text, ignoring case. At most 200
   * characters.
   */
  readonly search?: string
  /** Keep the members of one group: its definition, its id, or the value of a `ref.group()`. */
  readonly group?: GroupReference | GroupRef
  /** From 1 to 200. Defaults to 50. */
  readonly limit?: number
  readonly offset?: number
}

/** Someone to add to the project before they sign in. */
export interface AddUserInput {
  readonly email: string
  readonly displayName?: string
  readonly attributes?: UserAttributesInput
}

/** What to change on a member. Omitted fields stay unchanged, and `null` clears one. */
export interface UpdateUserInput {
  /** Another one only until they sign in: from then on, their email is their own. */
  readonly email?: string
  /** Another one only until they sign in: from then on, they or their identity provider set it. */
  readonly displayName?: string | null
  /** The values to set, by attribute id. */
  readonly attributes?: UserAttributesInput
}

/** The member `users.get` reads: by user reference, or by email, matched exactly but ignoring case. */
export type UserLookup = UserRef | { readonly email: string }

/** A group the project defines, as a picker or a property that names it shows it. */
export interface UserGroup {
  readonly id: string
  readonly label?: string
  readonly description?: string
}

/** One page of members, oldest first. */
export interface UsersPage {
  readonly users: readonly UserProfile[]
  readonly hasMore: boolean
  /** Every member matching the filters, across all pages. */
  readonly total: number
}

/** The project's member directory. Reading it requires `can.view(project.users)`. */
export interface UsersRuntime {
  /** The member's profile, suspended or not, or `null` when no member has this id or email. */
  get(user: UserLookup): Promise<UserProfile | null>
  list(input?: ListUsersInput): Promise<UsersPage>
  /**
   * Adds someone who has not signed in yet, so they can be assigned work and looked up right away.
   * They are `pending` until their first sign-in, which keeps the same member and the same id. It
   * gives them no access: they still need an invitation, or an identity provider that lets them in.
   *
   * The email of a member returns that member as they are, so adding someone twice is harmless.
   * Only trusted code, such as actions and workflows, may call it.
   */
  add(user: AddUserInput): Promise<UserProfile>
  /**
   * Sets a member's attributes, and until they sign in for the first time, their name and email.
   * An omitted field stays unchanged, and `null` clears one. Correcting an email revokes the
   * invitation sent to the old address. An attribute the identity provider sets is refused, because
   * the next sign-in would overwrite it. Only trusted code, such as actions and workflows, may call
   * it.
   */
  update(user: UserLookup, changes: UpdateUserInput): Promise<UserProfile>
  /** Every group the project defines in `security/groups/`, in the order of their ids. */
  listGroups(): Promise<readonly UserGroup[]>
  /**
   * Suspends a member: they can no longer sign in, their sessions end, and the connector
   * connections they made with their own accounts are revoked. A member the identity provider's
   * directory suspended stays suspended, and the directory no longer lifts it. Only trusted code,
   * such as actions and workflows, may call it.
   */
  suspend(user: UserLookup): Promise<UserProfile>
  /**
   * Reactivates a member, whoever suspended them. Their sessions stay ended, so they sign in
   * again; one who never signed in is pending again. Only trusted code, such as actions and
   * workflows, may call it.
   */
  reactivate(user: UserLookup): Promise<UserProfile>
}

/** The writes the project's auth makes for `users`. */
export interface MembersRuntime {
  addUser(input: AddUserInput): Promise<UserRecord>
  updateUser(userId: string, changes: UpdateUserInput): Promise<UserRecord>
  suspendUser(userId: string): Promise<UserRecord>
  reactivateUser(userId: string): Promise<UserRecord>
}

export function createUsersRuntime(
  runtime: SixbRuntimeContext,
  members: MembersRuntime,
  profileOf: UserProfileOf
): UsersRuntime {
  const assertReadable = () => assertAuthorized(runtime, { kind: "users.view" })

  const requireMember = async (operation: string, user: UserLookup): Promise<UserRecord> => {
    assertPrivileged(runtime, `users.${operation}`)
    const lookup = userLookup(user)
    const users = runtime.storage.auth?.users
    const record = !users
      ? null
      : "email" in lookup
        ? await users.getByEmail({ projectId: runtime.projectId, email: lookup.email })
        : await users.getById({ projectId: runtime.projectId, id: lookup.id })
    if (record) return record

    throw new Error(
      `[Sixb] users.${operation} found no member ${"email" in lookup ? `with email '${lookup.email}'` : `'${lookup.id}'`}.`
    )
  }

  return {
    get: async (user) => {
      assertReadable()
      const lookup = userLookup(user)

      const users = runtime.storage.auth?.users
      if (!users) return null

      const record =
        "email" in lookup
          ? await users.getByEmail({ projectId: runtime.projectId, email: lookup.email })
          : await users.getById({ projectId: runtime.projectId, id: lookup.id })
      return record ? profileOf(record) : null
    },

    list: async (input = {}) => {
      assertReadable()

      const limit = listLimit(input.limit)
      const offset = listOffset(input.offset)
      const search = listSearch(input.search)
      const groupId = input.group === undefined ? undefined : groupRef(input.group).id
      if (groupId !== undefined && !runtime.groups.getGroupById(groupId)) {
        throw new Error(groupReferenceProblem("users.list group", groupId))
      }

      const users = runtime.storage.auth?.users
      if (!users) return { users: [], hasMore: false, total: 0 }

      const page = await users.list({
        projectId: runtime.projectId,
        ...statusFilter(input.status),
        ...(search === undefined ? {} : { search }),
        ...(groupId === undefined ? {} : { groupId }),
        limit,
        offset,
        order: "asc",
      })

      return {
        users: page.users.map(profileOf),
        hasMore: page.hasMore,
        total: page.total,
      }
    },

    listGroups: async () => {
      assertReadable()

      return runtime.groups
        .listGroups()
        .map(({ id, label, description }) => ({
          id,
          ...(label === undefined ? {} : { label }),
          ...(description === undefined ? {} : { description }),
        }))
        .sort((left, right) => compareStrings(left.id, right.id))
    },

    add: async (user) => {
      assertPrivileged(runtime, "users.add")
      return profileOf(await members.addUser(user))
    },

    update: async (user, changes) => {
      const member = await requireMember("update", user)
      return profileOf(await members.updateUser(member.id, changes))
    },

    suspend: async (user) => {
      const member = await requireMember("suspend", user)
      return profileOf(await members.suspendUser(member.id))
    },

    reactivate: async (user) => {
      const member = await requireMember("reactivate", user)
      if (member.status !== "suspended") return profileOf(member)
      return profileOf(await members.reactivateUser(member.id))
    },
  }
}

function userLookup(user: UserLookup): UserLookup {
  if (isUserRef(user)) return user
  if (isEmailLookup(user)) {
    const email = user.email.trim()
    if (email && email.length <= MAX_EMAIL_LENGTH) return { email }

    throw new Error(
      `[Sixb] users.get email must be nonblank and at most ${MAX_EMAIL_LENGTH} characters.`
    )
  }

  throw new Error(
    '[Sixb] users.get expects a user reference, such as userRef(id), or { email: "ava@acme.com" }.'
  )
}

function isEmailLookup(value: unknown): value is { readonly email: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === "email" && typeof Reflect.get(value, "email") === "string"
}

function statusFilter(status: ListUsersInput["status"]): {
  readonly statuses?: readonly UserStatus[]
} {
  switch (status) {
    case undefined:
      return { statuses: ["pending", "active"] }
    case "all":
      return {}
    case "pending":
    case "active":
    case "suspended":
      return { statuses: [status] }
    default:
      throw new Error(
        `[Sixb] users.list status must be "pending", "active", "suspended", or "all".`
      )
  }
}

function listSearch(search: string | undefined): string | undefined {
  const trimmed = search?.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= MAX_SEARCH_LENGTH) return trimmed

  throw new Error(`[Sixb] users.list search must be at most ${MAX_SEARCH_LENGTH} characters.`)
}

function listLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT) return limit

  throw new Error(`[Sixb] users.list limit must be an integer from 1 to ${MAX_LIMIT}.`)
}

function listOffset(offset: number | undefined): number {
  if (offset === undefined) return 0
  if (Number.isInteger(offset) && offset >= 0) return offset

  throw new Error("[Sixb] users.list offset must be a non-negative integer.")
}
