import { paginate } from "../../pagination"
import { AuthStorageError } from "../errors"
import type {
  AddPendingAuthUserInput,
  AuthUserStore,
  CreateAuthUserInput,
  ListAuthUsersInput,
  ListAuthUsersResult,
  UpdateAuthUserProfileInput,
  UpdateAuthUserResult,
  UpdateAuthUserStatusInput,
  UserRecord,
} from "../types"
import { changedUserProfile } from "../user-profile"
import type { AuthStorageState } from "./shared"
import {
  assertNonEmpty,
  cloneDate,
  cloneOptionalRecord,
  cloneRecord,
  compareByCreatedAt,
  dateOrNow,
  getUserByEmail,
  groupMembershipKey,
  normalizeEmail,
  userKey,
  withUserStatus,
} from "./shared"

export class InMemoryAuthUserStore implements AuthUserStore {
  constructor(private readonly state: AuthStorageState) {}

  async create(input: CreateAuthUserInput): Promise<UserRecord> {
    const id = assertNonEmpty(input.id, "User id")
    const projectId = assertNonEmpty(input.projectId, "Project id")
    const email = normalizeEmail(input.email)
    const key = userKey(projectId, id)

    if (this.state.users.has(key)) {
      throw new AuthStorageError(
        "duplicate_user",
        `[Sixb] User '${id}' already exists for project '${projectId}'.`
      )
    }

    if (getUserByEmail(this.state, projectId, email)) {
      throw new AuthStorageError(
        "duplicate_user",
        `[Sixb] User email '${email}' already exists for project '${projectId}'.`
      )
    }

    const createdAt = dateOrNow(input.createdAt)
    const status = input.status ?? "active"
    const user: UserRecord = {
      id,
      projectId,
      email,
      displayName: input.displayName,
      avatarUrl: input.avatarUrl,
      attributes: input.attributes ?? {},
      status,
      ...(status === "pending" ? {} : { joinedAt: createdAt }),
      ...(status === "suspended" ? { suspensionSource: "manual" } : {}),
      createdAt,
      updatedAt: input.updatedAt ? new Date(input.updatedAt) : createdAt,
    }

    this.state.users.set(key, cloneRecord(user))
    return cloneRecord(user)
  }

  async addPending(input: AddPendingAuthUserInput): Promise<UserRecord> {
    const existing = getUserByEmail(this.state, input.projectId, input.email)
    return existing ? cloneRecord(existing) : this.create({ ...input, status: "pending" })
  }

  async getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<UserRecord | null> {
    const record = this.state.users.get(userKey(params.projectId, params.id)) ?? null
    return cloneOptionalRecord(record)
  }

  async getByIds(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<readonly UserRecord[]> {
    return [...new Set(params.ids)].flatMap((id) => {
      const record = this.state.users.get(userKey(params.projectId, id))
      return record ? [cloneRecord(record)] : []
    })
  }

  async getByEmail(params: {
    readonly projectId: string
    readonly email: string
  }): Promise<UserRecord | null> {
    return cloneOptionalRecord(getUserByEmail(this.state, params.projectId, params.email))
  }

  async updateProfile(input: UpdateAuthUserProfileInput): Promise<UpdateAuthUserResult> {
    const key = userKey(input.projectId, input.id)
    const existing = this.state.users.get(key)

    if (!existing) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${input.id}' not found for project '${input.projectId}'.`
      )
    }

    const email = input.email === undefined ? undefined : normalizeEmail(input.email)
    const profile = changedUserProfile(existing, { ...input, email })
    if (!profile) {
      return { user: cloneRecord(existing), previousUser: cloneRecord(existing) }
    }

    if (
      profile.email !== existing.email &&
      getUserByEmail(this.state, input.projectId, profile.email)
    ) {
      throw new AuthStorageError(
        "duplicate_user",
        `[Sixb] User email '${profile.email}' already exists for project '${input.projectId}'.`
      )
    }

    const next: UserRecord = { ...existing, ...profile, updatedAt: dateOrNow(input.updatedAt) }
    this.state.users.set(key, cloneRecord(next))
    return { user: cloneRecord(next), previousUser: cloneRecord(existing) }
  }

  async updateStatus(input: UpdateAuthUserStatusInput): Promise<UpdateAuthUserResult> {
    const key = userKey(input.projectId, input.id)
    const existing = this.state.users.get(key)

    if (!existing) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${input.id}' not found for project '${input.projectId}'.`
      )
    }

    const joinedAt = existing.joinedAt ?? input.joinedAt
    const user = { ...existing, ...(joinedAt ? { joinedAt: cloneDate(joinedAt) } : {}) }
    const next = withUserStatus(user, input.status, "manual", dateOrNow(input.updatedAt))
    this.state.users.set(key, cloneRecord(next))
    return { user: cloneRecord(next), previousUser: cloneRecord(existing) }
  }

  async list(input: ListAuthUsersInput): Promise<ListAuthUsersResult> {
    if (input.statuses?.length === 0) {
      return { users: [], hasMore: false, total: 0 }
    }

    const statuses = input.statuses ? new Set(input.statuses) : null
    const search = input.search?.toLowerCase()
    const order = input.order ?? "desc"
    const rows = [...this.state.users.values()]
      .filter((user) => user.projectId === input.projectId)
      .filter((user) => (statuses ? statuses.has(user.status) : true))
      .filter((user) => (search === undefined ? true : userMatches(user, search)))
      .filter((user) =>
        input.groupId === undefined
          ? true
          : this.state.groupMemberships.has(
              groupMembershipKey(user.projectId, user.id, input.groupId)
            )
      )
      .sort((a, b) => compareByCreatedAt(a, b, order))

    const page = paginate(rows, input)
    return {
      users: page.page.map(cloneRecord),
      hasMore: page.hasMore,
      total: page.total,
    }
  }
}

function userMatches(user: UserRecord, search: string): boolean {
  return (
    (user.displayName?.toLowerCase().includes(search) ?? false) ||
    user.email.toLowerCase().includes(search)
  )
}
