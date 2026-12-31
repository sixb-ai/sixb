import type {
  AuthSessionStore,
  CreateAuthSessionInput,
  ListAuthSessionsInput,
  ListAuthSessionsResult,
  RotateSessionRefreshTokenResult,
  SessionRecord,
} from "@sixb/core/storage"
import { AuthStorageError } from "@sixb/core/storage"
import {
  authLockKey,
  lockAdvisoryKeys,
  type PgStoreClient,
  runPgTransaction,
} from "../transactions"
import type { PgAuthSessionRow, PgDate } from "./rows"
import { rowToSessionRecord } from "./rows"
import {
  createSession,
  getSessionById,
  getSessionRowById,
  requireSessionById,
  revokeActiveSessionsForUser,
} from "./shared"

export class PgAuthSessionStore implements AuthSessionStore {
  constructor(private readonly sql: PgStoreClient) {}

  async create(input: CreateAuthSessionInput): Promise<SessionRecord> {
    // Session ids are random UUIDs and the table has a primary-key guard, so
    // concurrent inserts cannot collide; no advisory lock is needed here.
    return runPgTransaction(this.sql, (tx) => createSession(tx, input))
  }

  async getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<SessionRecord | null> {
    return getSessionById(this.sql, params)
  }

  async listActiveByUserId(params: {
    readonly projectId: string
    readonly userId: string
    readonly now: Date
  }): Promise<readonly SessionRecord[]> {
    const rows = (await this.sql`
      SELECT *
      FROM auth_sessions
      WHERE project_id = ${params.projectId}
        AND user_id = ${params.userId}
        AND revoked_at IS NULL
        AND expires_at > ${params.now}
        AND (absolute_expires_at IS NULL OR absolute_expires_at > ${params.now})
      ORDER BY COALESCE(last_seen_at, created_at) DESC, created_at DESC, id DESC
    `) as PgAuthSessionRow[]

    return rows.map(rowToSessionRecord)
  }

  async listByUserId(params: ListAuthSessionsInput): Promise<ListAuthSessionsResult> {
    const rows = (await this.sql`
      SELECT *
      FROM auth_sessions
      WHERE project_id = ${params.projectId}
        AND user_id = ${params.userId}
        ${params.before ? this.sql`AND created_at <= ${params.before.createdAt}` : this.sql``}
      ORDER BY created_at DESC, id DESC
      LIMIT ${params.limit + 1}
      OFFSET ${params.before?.skip ?? 0}
    `) as PgAuthSessionRow[]

    return {
      sessions: rows.slice(0, params.limit).map(rowToSessionRecord),
      hasMore: rows.length > params.limit,
    }
  }

  async lastActiveByUserIds(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<ReadonlyMap<string, Date>> {
    if (params.userIds.length === 0) return new Map()

    const rows = await this.sql<{ readonly user_id: string; readonly last_active_at: PgDate }[]>`
      SELECT user_id, MAX(COALESCE(last_seen_at, created_at)) AS last_active_at
      FROM auth_sessions
      WHERE project_id = ${params.projectId}
        AND user_id = ANY(${[...params.userIds]}::text[])
      GROUP BY user_id
    `

    return new Map(rows.map((row) => [row.user_id, new Date(row.last_active_at)]))
  }

  async findValidByTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
  }): Promise<SessionRecord | null> {
    const row = await getSessionRowById(this.sql, params)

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
    const row = await getSessionRowById(this.sql, params)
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
    return runPgTransaction(this.sql, async (tx): Promise<RotateSessionRefreshTokenResult> => {
      const row = await getSessionRowById(tx, params, { forUpdate: true })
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
        await tx`
          UPDATE auth_sessions SET revoked_at = ${params.now}
          WHERE project_id = ${params.projectId} AND id = ${params.id}
        `
        return { status: "reused" }
      }

      const [rotated] = await tx<PgAuthSessionRow[]>`
        UPDATE auth_sessions
        SET token_hash = ${params.next.tokenHash},
            access_expires_at = ${params.next.accessExpiresAt},
            previous_refresh_token_hash = refresh_token_hash,
            refresh_token_hash = ${params.next.refreshTokenHash},
            refreshed_at = ${params.now},
            last_seen_at = ${params.now},
            expires_at = GREATEST(
              expires_at,
              LEAST(${params.next.expiresAt}, COALESCE(absolute_expires_at, ${params.next.expiresAt}))
            )
        WHERE project_id = ${params.projectId} AND id = ${params.id}
        RETURNING *
      `
      return rotated
        ? { status: "rotated", session: rowToSessionRecord(rotated) }
        : { status: "invalid" }
    })
  }

  async renewIfValid(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
    readonly expiresAt: Date
  }): Promise<SessionRecord | null> {
    const [row] = await this.sql<PgAuthSessionRow[]>`
      UPDATE auth_sessions
      SET expires_at = GREATEST(
            expires_at,
            LEAST(
              ${params.expiresAt},
              COALESCE(absolute_expires_at, ${params.expiresAt})
            )
          ),
          last_seen_at = ${params.now}
      WHERE project_id = ${params.projectId}
        AND id = ${params.id}
        AND token_hash = ${params.tokenHash}
        AND refresh_token_hash IS NULL
        AND revoked_at IS NULL
        AND expires_at > ${params.now}
        AND (absolute_expires_at IS NULL OR absolute_expires_at > ${params.now})
      RETURNING *
    `

    return row ? rowToSessionRecord(row) : null
  }

  async revoke(params: {
    readonly projectId: string
    readonly id: string
    readonly revokedAt: Date
  }): Promise<SessionRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      const existing = await getSessionRowById(tx, params, { forUpdate: true })

      if (!existing) {
        throw new AuthStorageError(
          "missing_session",
          `[Sixb] Session '${params.id}' not found for project '${params.projectId}'.`
        )
      }

      const [row] = await tx<PgAuthSessionRow[]>`
        UPDATE auth_sessions
        SET revoked_at = ${params.revokedAt}
        WHERE project_id = ${params.projectId}
          AND id = ${params.id}
        RETURNING *
      `

      return rowToSessionRecord(row)
    })
  }

  async revokeActiveForUser(params: {
    readonly projectId: string
    readonly userId: string
    readonly revokedAt: Date
  }): Promise<readonly SessionRecord[]> {
    return runPgTransaction(this.sql, async (tx) => {
      await lockAdvisoryKeys(tx, [authLockKey("sessions", params.projectId, params.userId)])
      return revokeActiveSessionsForUser(tx, params)
    })
  }

  async touch(params: {
    readonly projectId: string
    readonly id: string
    readonly lastSeenAt: Date
  }): Promise<SessionRecord> {
    const touch = async (tx: PgStoreClient) => {
      await requireSessionById(tx, params)

      const [row] = await tx<PgAuthSessionRow[]>`
        UPDATE auth_sessions
        SET last_seen_at = ${params.lastSeenAt}
        WHERE project_id = ${params.projectId}
          AND id = ${params.id}
        RETURNING *
      `

      return rowToSessionRecord(row)
    }

    // Short: a request waits for it, and it only writes its own session's row.
    return runPgTransaction(this.sql, touch, { work: "short" })
  }
}

function isLiveSessionRow(row: PgAuthSessionRow, now: Date): boolean {
  return (
    row.revoked_at === null &&
    new Date(row.expires_at) > now &&
    (row.absolute_expires_at === null || new Date(row.absolute_expires_at) > now)
  )
}
