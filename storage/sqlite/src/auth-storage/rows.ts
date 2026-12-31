import type { Principal } from "@sixb/core"
import type {
  AccessTokenRecord,
  DeviceAuthorizationRecord,
  GroupMembershipRecord,
  GroupMembershipSource,
  InvitationRecord,
  InvitationStatus,
  MagicLinkRecord,
  OidcAuthorizationAttemptRecord,
  ServiceAccountGroupMembershipRecord,
  ServiceAccountRecord,
  ServiceAccountStatus,
  SessionRecord,
  UserIdentityRecord,
  UserRecord,
  UserStatus,
  UserSuspensionSource,
} from "@sixb/core/storage"

export interface SqliteAuthUserRow {
  readonly project_id: string
  readonly id: string
  readonly email: string
  readonly display_name: string | null
  readonly avatar_url: string | null
  readonly attributes: string
  /** `active` for a pending user too: `joined_at` tells them apart. */
  readonly status: Exclude<UserStatus, "pending">
  readonly joined_at: string | null
  readonly suspension_source: UserSuspensionSource | null
  readonly created_at: string
  readonly updated_at: string
}

export interface SqliteAuthUserIdentityRow {
  readonly project_id: string
  readonly strategy_id: string
  readonly subject: string
  readonly user_id: string
  readonly claims: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface SqliteAuthServiceAccountRow {
  readonly project_id: string
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly status: ServiceAccountStatus
  readonly created_by_principal_type: Principal["type"] | null
  readonly created_by_principal_id: string | null
  readonly created_by_session_id: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface SqliteAuthServiceAccountGroupMembershipRow {
  readonly project_id: string
  readonly service_account_id: string
  readonly group_id: string
  readonly source: ServiceAccountGroupMembershipRecord["source"]
  readonly created_at: string
}

export interface SqliteAuthSessionRow {
  readonly project_id: string
  readonly id: string
  readonly user_id: string
  readonly strategy_id: string
  readonly token_hash: string
  readonly created_at: string
  readonly expires_at: string
  readonly absolute_expires_at: string | null
  readonly revoked_at: string | null
  readonly last_seen_at: string | null
  readonly user_agent: string | null
  readonly ip_address: string | null
  readonly client_name: string | null
  readonly access_expires_at: string | null
  readonly refresh_token_hash: string | null
  readonly previous_refresh_token_hash: string | null
  readonly refreshed_at: string | null
}

export interface SqliteAuthAccessTokenRow {
  readonly project_id: string
  readonly id: string
  readonly name: string
  readonly kind: AccessTokenRecord["kind"]
  readonly subject_type: AccessTokenRecord["subject"]["type"]
  readonly subject_id: string
  readonly token_hash: string
  readonly group_ids: string | null
  readonly created_by_principal_type: Principal["type"] | null
  readonly created_by_principal_id: string | null
  readonly created_by_session_id: string | null
  readonly created_at: string
  readonly expires_at: string
  readonly revoked_at: string | null
  readonly last_used_at: string | null
  readonly last_used_user_agent: string | null
  readonly last_used_ip_address: string | null
}

export interface SqliteAuthInvitationRow {
  readonly project_id: string
  readonly id: string
  readonly email: string
  readonly status: InvitationStatus
  readonly created_by_principal_type: Principal["type"] | null
  readonly created_by_principal_id: string | null
  readonly created_by_session_id: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly expires_at: string
  readonly accepted_at: string | null
  readonly revoked_at: string | null
}

export interface SqliteAuthGroupMembershipRow {
  readonly project_id: string
  readonly user_id: string
  readonly group_id: string
  readonly source: GroupMembershipSource
  readonly created_at: string
}

export interface SqliteAuthMagicLinkRow {
  readonly project_id: string
  readonly id: string
  readonly strategy_id: string
  readonly email: string
  readonly token_hash: string
  readonly return_to: string | null
  readonly created_at: string
  readonly expires_at: string
  readonly consumed_at: string | null
  readonly revoked_at: string | null
}

export interface SqliteAuthOidcAttemptRow {
  readonly project_id: string
  readonly id: string
  readonly strategy_id: string
  readonly state_hash: string
  readonly nonce_hash: string
  readonly code_verifier: string
  readonly return_to: string | null
  readonly created_at: string
  readonly expires_at: string
  readonly consumed_at: string | null
}

export interface SqliteAuthDeviceAuthorizationRow {
  readonly project_id: string
  readonly id: string
  readonly device_code_hash: string
  readonly user_code: string
  readonly client_name: string
  readonly status: DeviceAuthorizationRecord["status"]
  readonly approved_user_id: string | null
  readonly approved_session_id: string | null
  readonly created_at: string
  readonly expires_at: string
  readonly approved_at: string | null
  readonly denied_at: string | null
  readonly consumed_at: string | null
}

export function rowToUserRecord(row: SqliteAuthUserRow): UserRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    email: row.email,
    displayName: row.display_name ?? undefined,
    avatarUrl: row.avatar_url ?? undefined,
    attributes: JSON.parse(row.attributes) as UserRecord["attributes"],
    status: row.status === "active" && !row.joined_at ? "pending" : row.status,
    ...(row.joined_at === null ? {} : { joinedAt: new Date(row.joined_at) }),
    ...(row.suspension_source === null ? {} : { suspensionSource: row.suspension_source }),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  }
}

export function rowToIdentityRecord(row: SqliteAuthUserIdentityRow): UserIdentityRecord {
  return {
    projectId: row.project_id,
    strategyId: row.strategy_id,
    subject: row.subject,
    userId: row.user_id,
    claims: parseOptionalRecord(row.claims),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  }
}

export function rowToServiceAccountRecord(row: SqliteAuthServiceAccountRow): ServiceAccountRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description ?? undefined,
    status: row.status,
    createdByPrincipal:
      row.created_by_principal_type && row.created_by_principal_id
        ? {
            type: row.created_by_principal_type,
            id: row.created_by_principal_id,
          }
        : undefined,
    createdBySessionId: row.created_by_session_id ?? undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  }
}

export function rowToServiceAccountGroupMembershipRecord(
  row: SqliteAuthServiceAccountGroupMembershipRow
): ServiceAccountGroupMembershipRecord {
  return {
    projectId: row.project_id,
    serviceAccountId: row.service_account_id,
    groupId: row.group_id,
    source: row.source,
    createdAt: new Date(row.created_at),
  }
}

export function rowToSessionRecord(row: SqliteAuthSessionRow): SessionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    userId: row.user_id,
    strategyId: row.strategy_id,
    tokenHash: row.token_hash,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    absoluteExpiresAt: row.absolute_expires_at ? new Date(row.absolute_expires_at) : undefined,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined,
    lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at) : undefined,
    userAgent: row.user_agent ?? undefined,
    ipAddress: row.ip_address ?? undefined,
    bearer:
      row.refresh_token_hash !== null && row.client_name !== null && row.access_expires_at !== null
        ? {
            clientName: row.client_name,
            accessExpiresAt: new Date(row.access_expires_at),
            refreshTokenHash: row.refresh_token_hash,
            previousRefreshTokenHash: row.previous_refresh_token_hash ?? undefined,
            refreshedAt: row.refreshed_at ? new Date(row.refreshed_at) : undefined,
          }
        : undefined,
  }
}

export function rowToAccessTokenRecord(row: SqliteAuthAccessTokenRow): AccessTokenRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    kind: row.kind,
    subject: { type: row.subject_type, id: row.subject_id },
    tokenHash: row.token_hash,
    groupIds: parseOptionalStringArray(row.group_ids),
    createdByPrincipal:
      row.created_by_principal_type && row.created_by_principal_id
        ? {
            type: row.created_by_principal_type,
            id: row.created_by_principal_id,
          }
        : undefined,
    createdBySessionId: row.created_by_session_id ?? undefined,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : undefined,
    lastUsedUserAgent: row.last_used_user_agent ?? undefined,
    lastUsedIpAddress: row.last_used_ip_address ?? undefined,
  }
}

export function rowToInvitationRecord(
  row: SqliteAuthInvitationRow,
  groupIds: readonly string[]
): InvitationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    email: row.email,
    groupIds,
    status: row.status,
    createdByPrincipal:
      row.created_by_principal_type && row.created_by_principal_id
        ? {
            type: row.created_by_principal_type,
            id: row.created_by_principal_id,
          }
        : undefined,
    createdBySessionId: row.created_by_session_id ?? undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    expiresAt: new Date(row.expires_at),
    acceptedAt: row.accepted_at ? new Date(row.accepted_at) : undefined,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined,
  }
}

export function rowToGroupMembershipRecord(
  row: SqliteAuthGroupMembershipRow
): GroupMembershipRecord {
  return {
    projectId: row.project_id,
    userId: row.user_id,
    groupId: row.group_id,
    source: row.source,
    createdAt: new Date(row.created_at),
  }
}

export function rowToMagicLinkRecord(row: SqliteAuthMagicLinkRow): MagicLinkRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    strategyId: row.strategy_id,
    email: row.email,
    tokenHash: row.token_hash,
    returnTo: row.return_to ?? undefined,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : undefined,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined,
  }
}

export function rowToOidcAuthorizationAttemptRecord(
  row: SqliteAuthOidcAttemptRow
): OidcAuthorizationAttemptRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    strategyId: row.strategy_id,
    stateHash: row.state_hash,
    nonceHash: row.nonce_hash,
    codeVerifier: row.code_verifier,
    returnTo: row.return_to ?? undefined,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : undefined,
  }
}

export function rowToDeviceAuthorizationRecord(
  row: SqliteAuthDeviceAuthorizationRow
): DeviceAuthorizationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    deviceCodeHash: row.device_code_hash,
    userCode: row.user_code,
    clientName: row.client_name,
    status: row.status,
    approvedUserId: row.approved_user_id ?? undefined,
    approvedSessionId: row.approved_session_id ?? undefined,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    approvedAt: row.approved_at ? new Date(row.approved_at) : undefined,
    deniedAt: row.denied_at ? new Date(row.denied_at) : undefined,
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : undefined,
  }
}

export function serializeOptionalRecord(
  value: Readonly<Record<string, unknown>> | undefined
): string | null {
  return value ? JSON.stringify(value) : null
}

export function serializeOptionalStringArray(value: readonly string[] | undefined): string | null {
  return value === undefined ? null : JSON.stringify(value)
}

function parseOptionalRecord(value: string | null): Readonly<Record<string, unknown>> | undefined {
  return value ? (JSON.parse(value) as Readonly<Record<string, unknown>>) : undefined
}

function parseOptionalStringArray(value: string | null): readonly string[] | undefined {
  return value === null ? undefined : (JSON.parse(value) as readonly string[])
}
