import type { Database } from "bun:sqlite"
import type {
  AuthSessionStore,
  CreateAuthSessionInput,
  ListAuthSessionsInput,
  ListAuthSessionsResult,
  RotateSessionRefreshTokenResult,
  SessionRecord,
} from "@sixb/core/storage"
import { AuthStorageError } from "@sixb/core/storage"
import { runImmediateTransaction } from "../transactions"
import type { SqliteAuthSessionRow } from "./rows"
import { rowToSessionRecord } from "./rows"
import {
  createSession,
  getSessionById,
  getSessionRowById,
  requireSessionById,
  revokeActiveSessionsForUser,
  toIso,
} from "./shared"

export class SqliteAuthSessionStore implements AuthSessionStore {
  constructor(private readonly db: Database) {}

  async create(input: CreateAuthSessionInput): Promise<SessionRecord> {
    return runImmediateTransaction(this.db, () => createSession(this.db, input))
  }

  async getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<SessionRecord | null> {
    return getSessionById(this.db, params)
  }

  async listActiveByUserId(params: {
    readonly projectId: string
    readonly userId: string
    readonly now: Date
  }): Promise<readonly SessionRecord[]> {
    const rows = this.db
      .query(
        `
        SELECT *
        FROM auth_sessions
        WHERE project_id = ?
          AND user_id = ?
          AND revoked_at IS NULL
          AND expires_at > ?
          AND (absolute_expires_at IS NULL OR absolute_expires_at > ?)
        ORDER BY COALESCE(last_seen_at, created_at) DESC, created_at DESC, id DESC
      `
      )
      .all(
        params.projectId,
        params.userId,
        toIso(params.now),
        toIso(params.now)
      ) as SqliteAuthSessionRow[]

    return rows.map(rowToSessionRecord)
  }

  async listByUserId(params: ListAuthSessionsInput): Promise<ListAuthSessionsResult> {
    const rows = this.db
      .query(
        `
        SELECT *
        FROM auth_sessions
        WHERE project_id = ? AND user_id = ? AND created_at <= ?
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      `
      )
      .all(
        params.projectId,
        params.userId,
        params.before ? toIso(params.before.createdAt) : "9999-12-31T23:59:59.999Z",
        params.limit + 1,
        params.before?.skip ?? 0
      ) as SqliteAuthSessionRow[]

    return {
      sessions: rows.slice(0, params.limit).map(rowToSessionRecord),
      hasMore: rows.length > params.limit,
    }
  }

  async lastActiveByUserIds(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<ReadonlyMap<string, Date>> {
    const rows = this.db
      .query(
        `
        SELECT user_id, MAX(COALESCE(last_seen_at, created_at)) AS last_active_at
        FROM auth_sessions
        WHERE project_id = ?
          AND user_id IN (SELECT value FROM json_each(?))
        GROUP BY user_id
      `
      )
      .all(params.projectId, JSON.stringify(params.userIds)) as {
      readonly user_id: string
      readonly last_active_at: string
    }[]

    return new Map(rows.map((row) => [row.user_id, new Date(row.last_active_at)]))
  }

  async findValidByTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
  }): Promise<SessionRecord | null> {
    const row = getSessionRowById(this.db, params)

    if (
      !row ||
      row.refresh_token_hash !== null ||
      row.token_hash !== params.tokenHash ||
      !isLiveSessionRow(row, params.now)
    ) {
      return null
    }

    return rowToSessionRecord(row)
  }

  async findValidByAccessTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
  }): Promise<SessionRecord | null> {
    const row = getSessionRowById(this.db, params)
    if (
      !row ||
      row.access_expires_at === null ||
      row.token_hash !== params.tokenHash ||
      new Date(row.access_expires_at) <= params.now ||
      !isLiveSessionRow(row, params.now)
    ) {
      return null
    }

    return rowToSessionRecord(row)
  }

  async rotateRefreshToken(
    params: Parameters<AuthSessionStore["rotateRefreshToken"]>[0]
  ): Promise<RotateSessionRefreshTokenResult> {
    return runImmediateTransaction(this.db, (): RotateSessionRefreshTokenResult => {
      const row = getSessionRowById(this.db, params)
      if (!row?.refresh_token_hash || !isLiveSessionRow(row, params.now)) {
        return { status: "invalid" }
      }

      const replacedRecently =
        row.previous_refresh_token_hash === params.refreshTokenHash &&
        row.refreshed_at !== null &&
        params.now.getTime() - new Date(row.refreshed_at).getTime() <= params.reuseGraceMs
      if (row.refresh_token_hash !== params.refreshTokenHash && !replacedRecently) {
        if (row.previous_refresh_token_hash !== params.refreshTokenHash) {
          return { status: "invalid" }
        }
        this.db
          .query("UPDATE auth_sessions SET revoked_at = ? WHERE project_id = ? AND id = ?")
          .run(toIso(params.now), params.projectId, params.id)
        return { status: "reused" }
      }

      const expiresAt = toIso(params.next.expiresAt)
      this.db
        .query(
          `
          UPDATE auth_sessions
          SET token_hash = ?,
              access_expires_at = ?,
              previous_refresh_token_hash = refresh_token_hash,
              refresh_token_hash = ?,
              refreshed_at = ?,
              last_seen_at = ?,
              expires_at = MAX(expires_at, MIN(?, COALESCE(absolute_expires_at, ?)))
          WHERE project_id = ? AND id = ?
        `
        )
        .run(
          params.next.tokenHash,
          toIso(params.next.accessExpiresAt),
          params.next.refreshTokenHash,
          toIso(params.now),
          toIso(params.now),
          expiresAt,
          expiresAt,
          params.projectId,
          params.id
        )
      const session = getSessionById(this.db, params)
      return session ? { status: "rotated", session } : { status: "invalid" }
    })
  }

  async renewIfValid(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
    readonly expiresAt: Date
  }): Promise<SessionRecord | null> {
    return runImmediateTransaction(this.db, () => {
      const now = toIso(params.now)
      const expiresAt = toIso(params.expiresAt)
      const result = this.db
        .query(
          `
          UPDATE auth_sessions
          SET expires_at = MAX(
                expires_at,
                MIN(?, COALESCE(absolute_expires_at, ?))
              ),
              last_seen_at = ?
          WHERE project_id = ?
            AND id = ?
            AND token_hash = ?
            AND refresh_token_hash IS NULL
            AND revoked_at IS NULL
            AND expires_at > ?
            AND (absolute_expires_at IS NULL OR absolute_expires_at > ?)
        `
        )
        .run(expiresAt, expiresAt, now, params.projectId, params.id, params.tokenHash, now, now)

      return result.changes === 0 ? null : getSessionById(this.db, params)
    })
  }

  async revoke(params: {
    readonly projectId: string
    readonly id: string
    readonly revokedAt: Date
  }): Promise<SessionRecord> {
    return runImmediateTransaction(this.db, () => {
      const existing = getSessionRowById(this.db, params)

      if (!existing) {
        throw new AuthStorageError(
          "missing_session",
          `[Sixb] Session '${params.id}' not found for project '${params.projectId}'.`
        )
      }

      this.db
        .query(
          `
          UPDATE auth_sessions
          SET revoked_at = ?
          WHERE project_id = ?
            AND id = ?
        `
        )
        .run(toIso(params.revokedAt), params.projectId, params.id)

      return rowToSessionRecord({
        ...existing,
        revoked_at: toIso(params.revokedAt),
      })
    })
  }

  async revokeActiveForUser(params: {
    readonly projectId: string
    readonly userId: string
    readonly revokedAt: Date
  }): Promise<readonly SessionRecord[]> {
    return runImmediateTransaction(this.db, () => revokeActiveSessionsForUser(this.db, params))
  }

  async touch(params: {
    readonly projectId: string
    readonly id: string
    readonly lastSeenAt: Date
  }): Promise<SessionRecord> {
    return runImmediateTransaction(this.db, () => {
      requireSessionById(this.db, params)

      this.db
        .query(
          `
          UPDATE auth_sessions
          SET last_seen_at = ?
          WHERE project_id = ?
            AND id = ?
        `
        )
        .run(toIso(params.lastSeenAt), params.projectId, params.id)

      const updated = getSessionById(this.db, params)
      if (!updated) {
        throw new AuthStorageError(
          "missing_session",
          `[Sixb] Session '${params.id}' not found for project '${params.projectId}'.`
        )
      }
      return updated
    })
  }
}

function isLiveSessionRow(row: SqliteAuthSessionRow, now: Date): boolean {
  return (
    row.revoked_at === null &&
    new Date(row.expires_at) > now &&
    (row.absolute_expires_at === null || new Date(row.absolute_expires_at) > now)
  )
}
