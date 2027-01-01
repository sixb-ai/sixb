import type { Database } from "bun:sqlite"
import { changedUserProfile } from "@sixb/core/internal/storage"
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
  UserStatus,
  UserSuspensionSource,
} from "@sixb/core/storage"
import { AuthStorageError } from "@sixb/core/storage"
import { runImmediateTransaction } from "../transactions"
import type { SqliteAuthUserRow } from "./rows"
import { rowToUserRecord } from "./rows"
import {
  appendPagination,
  assertNonEmpty,
  dateOrNow,
  getUserRowByEmail,
  getUserRowById,
  hasEmptyFilter,
  mapUniqueConstraintError,
  normalizeEmail,
  type SqliteValue,
  toIso,
  writeUserProfile,
} from "./shared"

// The status a record shows, from the two columns that hold it.
const USER_STATUS_SQL =
  "CASE WHEN status = 'active' AND joined_at IS NULL THEN 'pending' ELSE status END"

export class SqliteAuthUserStore implements AuthUserStore {
  constructor(private readonly db: Database) {}

  async create(input: CreateAuthUserInput): Promise<UserRecord> {
    return this.insert(input)
  }

  async addPending(input: AddPendingAuthUserInput): Promise<UserRecord> {
    // One transaction, so two processes adding the same email add it once.
    return runImmediateTransaction(this.db, () => {
      const existing = getUserRowByEmail(this.db, input)
      return existing ? rowToUserRecord(existing) : this.insert({ ...input, status: "pending" })
    })
  }

  private insert(input: CreateAuthUserInput): UserRecord {
    const id = assertNonEmpty(input.id, "User id")
    const projectId = assertNonEmpty(input.projectId, "Project id")
    const email = normalizeEmail(input.email)

    if (getUserRowById(this.db, { projectId, id })) {
      throw new AuthStorageError(
        "duplicate_user",
        `[Sixb] User '${id}' already exists for project '${projectId}'.`
      )
    }

    if (getUserRowByEmail(this.db, { projectId, email })) {
      throw new AuthStorageError(
        "duplicate_user",
        `[Sixb] User email '${email}' already exists for project '${projectId}'.`
      )
    }

    const status = input.status ?? "active"
    const createdAt = toIso(dateOrNow(input.createdAt))
    const updatedAt = input.updatedAt ? toIso(input.updatedAt) : createdAt

    try {
      const row = this.db
        .query(
          `
          INSERT INTO auth_users (
            project_id,
            id,
            email,
            display_name,
            avatar_url,
            attributes,
            status,
            joined_at,
            suspension_source,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING *
        `
        )
        .get(
          projectId,
          id,
          email,
          input.displayName ?? null,
          input.avatarUrl ?? null,
          JSON.stringify(input.attributes ?? {}),
          status === "suspended" ? "suspended" : "active",
          status === "pending" ? null : createdAt,
          suspensionSourceFor(status),
          createdAt,
          updatedAt
        ) as SqliteAuthUserRow

      return rowToUserRecord(row)
    } catch (error) {
      mapUniqueConstraintError(
        error,
        "duplicate_user",
        `[Sixb] User '${id}' already exists for project '${projectId}'.`
      )
    }
  }

  async getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<UserRecord | null> {
    const row = getUserRowById(this.db, params)
    return row ? rowToUserRecord(row) : null
  }

  async getByIds(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<readonly UserRecord[]> {
    const ids = [...new Set(params.ids)]
    if (ids.length === 0) return []

    const rows = this.db
      .query(
        `SELECT * FROM auth_users WHERE project_id = ? AND id IN (${ids.map(() => "?").join(", ")})`
      )
      .all(params.projectId, ...ids) as SqliteAuthUserRow[]

    return rows.map(rowToUserRecord)
  }

  async getByEmail(params: {
    readonly projectId: string
    readonly email: string
  }): Promise<UserRecord | null> {
    const row = getUserRowByEmail(this.db, params)
    return row ? rowToUserRecord(row) : null
  }

  async updateProfile(input: UpdateAuthUserProfileInput): Promise<UpdateAuthUserResult> {
    const email = input.email === undefined ? undefined : normalizeEmail(input.email)

    // One transaction, so the user it returns as previous is the one it changed.
    return runImmediateTransaction(this.db, () => {
      const existing = getUserRowById(this.db, {
        projectId: input.projectId,
        id: input.id,
      })

      if (!existing) {
        throw new AuthStorageError(
          "missing_user",
          `[Sixb] User '${input.id}' not found for project '${input.projectId}'.`
        )
      }

      const previousUser = rowToUserRecord(existing)
      const profile = changedUserProfile(previousUser, { ...input, email })
      if (!profile) return { user: previousUser, previousUser }

      try {
        const user = writeUserProfile(this.db, previousUser, profile, dateOrNow(input.updatedAt))
        return { user, previousUser }
      } catch (error) {
        mapUniqueConstraintError(
          error,
          "duplicate_user",
          `[Sixb] User email '${profile.email}' already exists for project '${input.projectId}'.`
        )
      }
    })
  }

  async updateStatus(input: UpdateAuthUserStatusInput): Promise<UpdateAuthUserResult> {
    // One transaction, so two status changes cannot both report the same previous one.
    return runImmediateTransaction(this.db, () => {
      const existing = getUserRowById(this.db, {
        projectId: input.projectId,
        id: input.id,
      })

      if (!existing) {
        throw new AuthStorageError(
          "missing_user",
          `[Sixb] User '${input.id}' not found for project '${input.projectId}'.`
        )
      }

      const updatedAt = dateOrNow(input.updatedAt)
      const joinedAt = input.joinedAt ? toIso(input.joinedAt) : null
      this.db
        .query(
          `
          UPDATE auth_users
          SET status = ?,
              joined_at = COALESCE(joined_at, ?),
              suspension_source = ?,
              updated_at = ?
          WHERE project_id = ?
            AND id = ?
        `
        )
        .run(
          input.status,
          joinedAt,
          suspensionSourceFor(input.status),
          toIso(updatedAt),
          input.projectId,
          input.id
        )

      const user = rowToUserRecord({
        ...existing,
        status: input.status,
        joined_at: existing.joined_at ?? joinedAt,
        suspension_source: suspensionSourceFor(input.status),
        updated_at: toIso(updatedAt),
      })
      return { user, previousUser: rowToUserRecord(existing) }
    })
  }

  async list(input: ListAuthUsersInput): Promise<ListAuthUsersResult> {
    if (hasEmptyFilter(input.statuses)) {
      return { users: [], hasMore: false, total: 0 }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.statuses) {
      whereClauses.push(`${USER_STATUS_SQL} IN (${input.statuses.map(() => "?").join(", ")})`)
      args.push(...input.statuses)
    }

    // `instr` matches literally, so `%` and `_` need no escaping. Both sides fold through the same
    // `lower()`, which ignores case for ASCII letters only: "émilie" does not find "Émilie" here.
    if (input.search !== undefined) {
      whereClauses.push(
        "(instr(lower(coalesce(display_name, '')), lower(?)) > 0 OR instr(lower(email), lower(?)) > 0)"
      )
      args.push(input.search, input.search)
    }

    if (input.groupId !== undefined) {
      whereClauses.push(
        "id IN (SELECT user_id FROM auth_group_memberships WHERE project_id = ? AND group_id = ?)"
      )
      args.push(input.projectId, input.groupId)
    }

    const where = `WHERE ${whereClauses.join(" AND ")}`
    const order = input.order === "asc" ? "ASC" : "DESC"
    const totalRow = this.db
      .query(`SELECT COUNT(*) AS count FROM auth_users ${where}`)
      .get(...args) as { readonly count: number }

    const queryArgs = [...args]
    const query = appendPagination(
      `
      SELECT *
      FROM auth_users
      ${where}
      ORDER BY created_at ${order}, id ${order}
    `,
      queryArgs,
      input
    )
    const rows = this.db.query(query).all(...queryArgs) as SqliteAuthUserRow[]

    return {
      users: rows.map(rowToUserRecord),
      hasMore: (input.offset ?? 0) + rows.length < totalRow.count,
      total: totalRow.count,
    }
  }
}

// A user suspended through the user store was suspended by hand.
function suspensionSourceFor(status: UserStatus): UserSuspensionSource | null {
  return status === "suspended" ? "manual" : null
}
