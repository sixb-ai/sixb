import type { AccessTokenKind, Principal } from "../../auth"
import type { AuthorizablePrincipal } from "../../execution/types"
import type { UserRef } from "../../ontology"

/** `pending`: added to the project, but never signed in. */
export type UserStatus = "pending" | "active" | "suspended"
/**
 * Who suspended a user: `manual` for an administrator or server code, `directory` for the
 * identity provider's directory. The directory may lift only its own suspensions.
 */
export type UserSuspensionSource = "manual" | "directory"
export type ServiceAccountStatus = "active" | "suspended"
export type InvitationStatus = "pending" | "accepted" | "revoked"
/** `directory`: owned by the identity provider, and synced to its groups on every sign-in. */
export type GroupMembershipSource = "invitation" | "manual" | "agent" | "directory"
export type DeviceAuthorizationStatus = "pending" | "approved" | "denied" | "consumed"
export const MAX_PENDING_DEVICE_AUTHORIZATIONS = 100

/** The value of a user attribute, as stored: attributes hold simple values and user references. */
export type UserAttributeValue = string | number | boolean | UserRef

export interface UserRecord {
  readonly id: string
  readonly projectId: string
  readonly email: string
  readonly displayName?: string
  readonly avatarUrl?: string
  /** Values by attribute id, whether or not the project still declares the attribute. */
  readonly attributes: Readonly<Record<string, UserAttributeValue>>
  readonly status: UserStatus
  /**
   * Their first sign-in. Absent until then, even while they are suspended, so reactivating someone
   * who never signed in makes them `pending` again.
   */
  readonly joinedAt?: Date
  /** Present exactly when `status` is `suspended`. */
  readonly suspensionSource?: UserSuspensionSource
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface UserIdentityRecord {
  readonly projectId: string
  readonly strategyId: string
  readonly subject: string
  readonly userId: string
  readonly claims?: Readonly<Record<string, unknown>>
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface ServiceAccountRecord {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly description?: string
  readonly status: ServiceAccountStatus
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface ServiceAccountGroupMembershipRecord {
  readonly projectId: string
  readonly serviceAccountId: string
  readonly groupId: string
  /** Service accounts never sign in, so no identity provider owns their memberships. */
  readonly source: Exclude<GroupMembershipSource, "directory">
  readonly createdAt: Date
}

export interface SessionRecord {
  readonly id: string
  readonly projectId: string
  readonly userId: string
  readonly strategyId: string
  /** The web app a browser session belongs to. A bearer session belongs to none and ignores it. */
  readonly tokenHash: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly absoluteExpiresAt?: Date
  readonly revokedAt?: Date
  readonly lastSeenAt?: Date
  // Best-effort client metadata captured at sign-in, for the active-sessions
  // view. Display only — never used for authorization.
  readonly userAgent?: string
  readonly ipAddress?: string
  /** Present when a native client holds the session as bearer tokens instead of a cookie. */
  readonly bearer?: BearerSessionState
}

/**
 * A native client's credentials for its session. `tokenHash` on the session is the current access
 * token's hash; the refresh token rotates on every refresh.
 */
export interface BearerSessionState {
  /** Self-reported client label, such as "sixb CLI on alex-mbp". Display only. */
  readonly clientName: string
  readonly accessExpiresAt: Date
  readonly refreshTokenHash: string
  /** The refresh token the last rotation replaced, accepted briefly in case its response was lost. */
  readonly previousRefreshTokenHash?: string
  readonly refreshedAt?: Date
}

export type RotateSessionRefreshTokenResult =
  | { readonly status: "rotated"; readonly session: SessionRecord }
  /** A replaced refresh token came back after the grace window; the session is now revoked. */
  | { readonly status: "reused" }
  | { readonly status: "invalid" }

export interface AccessTokenRecord {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly kind: AccessTokenKind
  readonly subject: AuthorizablePrincipal
  readonly tokenHash: string
  /**
   * Optional group constraint. Undefined means "inherit every current group";
   * an empty array means the token authenticates but has no group-derived grants.
   */
  readonly groupIds?: readonly string[]
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly revokedAt?: Date
  readonly lastUsedAt?: Date
  // Best-effort client metadata for audit/debugging. Display only.
  readonly lastUsedUserAgent?: string
  readonly lastUsedIpAddress?: string
}

export interface InvitationRecord {
  readonly id: string
  readonly projectId: string
  readonly email: string
  readonly groupIds: readonly string[]
  readonly status: InvitationStatus
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt: Date
  readonly updatedAt: Date
  readonly expiresAt: Date
  readonly acceptedAt?: Date
  readonly revokedAt?: Date
}

export interface GroupMembershipRecord {
  readonly projectId: string
  readonly userId: string
  readonly groupId: string
  readonly source: GroupMembershipSource
  readonly createdAt: Date
}

export interface MagicLinkRecord {
  readonly id: string
  readonly projectId: string
  readonly strategyId: string
  readonly email: string
  readonly tokenHash: string
  readonly returnTo?: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly consumedAt?: Date
  readonly revokedAt?: Date
}

export interface OidcAuthorizationAttemptRecord {
  readonly id: string
  readonly projectId: string
  readonly strategyId: string
  readonly stateHash: string
  readonly nonceHash: string
  readonly codeVerifier: string
  readonly returnTo?: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly consumedAt?: Date
}

export interface DeviceAuthorizationRecord {
  readonly id: string
  readonly projectId: string
  readonly deviceCodeHash: string
  readonly userCode: string
  readonly clientName: string
  readonly status: DeviceAuthorizationStatus
  readonly approvedUserId?: string
  readonly approvedSessionId?: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly approvedAt?: Date
  readonly deniedAt?: Date
  readonly consumedAt?: Date
}

export interface CreateAuthUserInput {
  readonly id: string
  readonly projectId: string
  readonly email: string
  readonly displayName?: string
  readonly avatarUrl?: string
  readonly attributes?: Readonly<Record<string, UserAttributeValue>>
  /** Defaults to `active`. Any status but `pending` counts as having signed in. */
  readonly status?: UserStatus
  readonly createdAt?: Date
  readonly updatedAt?: Date
}

export interface AddPendingAuthUserInput {
  /** The id a new user gets. */
  readonly id: string
  readonly projectId: string
  readonly email: string
  readonly displayName?: string
  readonly attributes?: Readonly<Record<string, UserAttributeValue>>
  readonly createdAt?: Date
}

/** Attribute values to set, by attribute id. An omitted one stays unchanged, and `null` clears it. */
export type UserAttributeChanges = Readonly<Record<string, UserAttributeValue | null>>

/** Omitted fields stay unchanged, and `null` clears one. */
export interface UpdateAuthUserProfileInput {
  readonly projectId: string
  readonly id: string
  /** Fails as `duplicate_user` when another user has it. */
  readonly email?: string
  readonly displayName?: string | null
  readonly avatarUrl?: string | null
  readonly attributes?: UserAttributeChanges
  readonly updatedAt?: Date
}

/** A change to one user, with the user as the change found them, read in the same atomic step. */
export interface UpdateAuthUserResult {
  readonly user: UserRecord
  readonly previousUser: UserRecord
}

/**
 * Suspending this way is `manual`. `active` clears the suspension, whoever made it, and leaves a
 * user who never signed in `pending`.
 */
export interface UpdateAuthUserStatusInput {
  readonly projectId: string
  readonly id: string
  readonly status: Exclude<UserStatus, "pending">
  /**
   * Counts a user who never signed in as having done so then, as a branch does for someone
   * production let in.
   */
  readonly joinedAt?: Date
  readonly updatedAt?: Date
}

export interface ListAuthUsersInput {
  readonly projectId: string
  readonly statuses?: readonly UserStatus[]
  /**
   * Keep users whose display name or email contains this text, ignoring case. Matched literally:
   * `%` and `_` are plain characters. `total` and `hasMore` count only the matches. SQLite ignores
   * case for ASCII letters only.
   */
  readonly search?: string
  /** Keep the members of this group. */
  readonly groupId?: string
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListAuthUsersResult {
  readonly users: readonly UserRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface UpsertAuthUserIdentityInput {
  readonly projectId: string
  readonly strategyId: string
  readonly subject: string
  readonly userId: string
  readonly claims?: Readonly<Record<string, unknown>>
  readonly createdAt?: Date
  readonly updatedAt?: Date
}

export interface CreateAuthServiceAccountInput {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly description?: string
  readonly status?: ServiceAccountStatus
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt?: Date
  readonly updatedAt?: Date
}

export interface UpdateAuthServiceAccountInput {
  readonly projectId: string
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly status?: ServiceAccountStatus
  readonly updatedAt?: Date
}

export interface ListAuthServiceAccountsInput {
  readonly projectId: string
  readonly statuses?: readonly ServiceAccountStatus[]
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListAuthServiceAccountsResult {
  readonly serviceAccounts: readonly ServiceAccountRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface UpsertAuthServiceAccountGroupMembershipInput {
  readonly projectId: string
  readonly serviceAccountId: string
  readonly groupId: string
  readonly source: ServiceAccountGroupMembershipRecord["source"]
  readonly createdAt?: Date
}

export interface ReconcileAuthServiceAccountGroupMembershipsInput {
  readonly projectId: string
  readonly serviceAccountId: string
  readonly groupIds: readonly string[]
  readonly source: "agent"
  readonly updatedAt?: Date
}

export interface CreateAuthSessionInput {
  readonly id: string
  readonly projectId: string
  readonly userId: string
  readonly strategyId: string
  readonly tokenHash: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly absoluteExpiresAt?: Date
  readonly userAgent?: string
  readonly ipAddress?: string
  readonly bearer?: Pick<BearerSessionState, "clientName" | "accessExpiresAt" | "refreshTokenHash">
}

export interface CreateAuthAccessTokenInput {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly kind: AccessTokenKind
  readonly subject: AuthorizablePrincipal
  readonly tokenHash: string
  readonly groupIds?: readonly string[]
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt: Date
  readonly expiresAt: Date
}

export interface ListAuthAccessTokensInput {
  readonly projectId: string
  readonly kind?: AccessTokenKind
  readonly subject?: AuthorizablePrincipal
  readonly includeRevoked?: boolean
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListAuthAccessTokensResult {
  readonly accessTokens: readonly AccessTokenRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ListAuthSessionsInput {
  readonly projectId: string
  readonly userId: string
  readonly limit: number
  /**
   * Continue a list: sessions created at or before `createdAt`, past the first `skip` of those
   * created exactly then, which the previous pages returned.
   */
  readonly before?: { readonly createdAt: Date; readonly skip: number }
}

export interface ListAuthSessionsResult {
  readonly sessions: readonly SessionRecord[]
  readonly hasMore: boolean
}

export interface CompleteAuthSessionInput {
  readonly id: string
  readonly tokenHash: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly absoluteExpiresAt?: Date
  readonly userAgent?: string
  readonly ipAddress?: string
}

export interface CreateOrUpdateAuthInvitationInput {
  readonly id: string
  readonly projectId: string
  readonly email: string
  readonly groupIds?: readonly string[]
  readonly createdByPrincipal?: Principal
  readonly createdBySessionId?: string
  readonly createdAt?: Date
  readonly updatedAt?: Date
  readonly expiresAt: Date
}

export interface ListAuthInvitationsInput {
  readonly projectId: string
  readonly email?: string
  readonly statuses?: readonly InvitationStatus[]
  readonly groupIds?: readonly string[]
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListAuthInvitationsResult {
  readonly invitations: readonly InvitationRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface UpsertAuthGroupMembershipInput {
  readonly projectId: string
  readonly userId: string
  readonly groupId: string
  readonly source: GroupMembershipSource
  readonly createdAt?: Date
}

export interface CreateAuthMagicLinkInput {
  readonly id: string
  readonly projectId: string
  readonly strategyId: string
  readonly email: string
  readonly tokenHash: string
  readonly returnTo?: string
  readonly createdAt: Date
  readonly expiresAt: Date
}

export interface CreateOidcAuthorizationAttemptInput {
  readonly id: string
  readonly projectId: string
  readonly strategyId: string
  readonly stateHash: string
  readonly nonceHash: string
  readonly codeVerifier: string
  readonly returnTo?: string
  readonly createdAt: Date
  readonly expiresAt: Date
}

export interface CreateDeviceAuthorizationInput {
  readonly id: string
  readonly projectId: string
  readonly deviceCodeHash: string
  readonly userCode: string
  readonly clientName: string
  readonly createdAt: Date
  readonly expiresAt: Date
}

export interface CompleteDeviceAuthorizationInput {
  readonly projectId: string
  readonly id: string
  readonly deviceCodeHash: string
  /**
   * The session to start for the approving user: a bearer session for a native client, or a
   * cookie session for a browser that asked to be approved from another one.
   */
  readonly session: CreateAuthSessionInput
  readonly completedAt: Date
}

export interface CompleteDeviceAuthorizationResult {
  readonly authorization: DeviceAuthorizationRecord
  readonly session: SessionRecord
}

export interface CompleteMagicLinkSignInInput {
  readonly projectId: string
  readonly magicLinkId: string
  readonly tokenHash: string
  readonly completedAt: Date
  readonly newUserId: string
  /** The name of a user signing in for the first time, unless a pending one already has one. */
  readonly newUserDisplayName?: string
  readonly newUserAvatarUrl?: string
  /** Lets someone sign in for the first time, new or `pending`, without an invitation. */
  readonly allowUserCreationWithoutInvitation?: boolean
  readonly manualGroupIds?: readonly string[]
  readonly session: CompleteAuthSessionInput
}

export interface CompleteOidcSignInInput {
  readonly projectId: string
  readonly oidcAuthorizationAttemptId: string
  readonly stateHash: string
  readonly completedAt: Date
  readonly subject: string
  /**
   * An address the strategy has already decided to trust. Without an identity for `subject`, it
   * links the user who has this email, or claims this email's invitation for a new user.
   */
  readonly email: string
  /**
   * The name and picture the provider sends. Every sign-in sets them on the user, and one left out
   * keeps the stored value. `updatedAt` moves only when one of them changes.
   */
  readonly displayName?: string
  readonly avatarUrl?: string
  /**
   * The attributes the provider sends, set like the name: one left out keeps the stored value. The
   * runtime fills them in from the strategy's `providerUserAttributes`, so a strategy leaves them
   * out.
   */
  readonly attributes?: UserAttributeChanges
  readonly claims?: Readonly<Record<string, unknown>>
  /** Lets someone sign in for the first time, new or `pending`, without an invitation. */
  readonly allowUserCreationWithoutInvitation?: boolean
  readonly manualGroupIds?: readonly string[]
  /**
   * The groups the identity provider grants this user. When present, the user's `directory`
   * memberships become exactly these; memberships from any other source are never touched, and a
   * group the user already has from another source keeps it. Omitted, nothing is synced.
   */
  readonly directoryGroupIds?: readonly string[]
  readonly newUserId: string
  readonly session: CompleteAuthSessionInput
}

export interface CompleteSignInResult {
  readonly user: UserRecord
  readonly session: SessionRecord
  readonly identity?: UserIdentityRecord
  readonly invitation?: InvitationRecord
  readonly groupMemberships: readonly GroupMembershipRecord[]
  /**
   * The user as this sign-in found them, before it changed their profile, or `null` when this
   * sign-in created them.
   */
  readonly previousUser: UserRecord | null
}

export interface SuspendUserAndRevokeSessionsInput {
  readonly projectId: string
  readonly userId: string
  readonly suspendedAt: Date
}

/**
 * What the identity provider's directory says about one person: still `active` there, with the
 * groups it grants them when it knows them, or `inactive` (disabled, deleted, or unassigned).
 */
export type DirectoryVerdict =
  | { readonly status: "active"; readonly groupIds?: readonly string[] }
  | { readonly status: "inactive" }

export interface ApplyDirectoryVerdictInput {
  readonly projectId: string
  readonly userId: string
  readonly verdict: DirectoryVerdict
  readonly appliedAt: Date
}

export interface AuthUserStore {
  create(input: CreateAuthUserInput): Promise<UserRecord>
  /**
   * The user with this email, added as `pending` when the project has none. One it already has is
   * returned unchanged, so adding someone twice, even at once, adds them once.
   */
  addPending(input: AddPendingAuthUserInput): Promise<UserRecord>
  getById(params: { readonly projectId: string; readonly id: string }): Promise<UserRecord | null>
  /** The users of the project with these ids, in any order. Ids no user has are skipped. */
  getByIds(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<readonly UserRecord[]>
  getByEmail(params: {
    readonly projectId: string
    readonly email: string
  }): Promise<UserRecord | null>
  /**
   * Update only the provided fields; omitted fields must remain unchanged atomically. When no
   * value changes, nothing is written, so `updatedAt` stays as it was.
   */
  updateProfile(input: UpdateAuthUserProfileInput): Promise<UpdateAuthUserResult>
  updateStatus(input: UpdateAuthUserStatusInput): Promise<UpdateAuthUserResult>
  list(input: ListAuthUsersInput): Promise<ListAuthUsersResult>
}

export interface AuthUserIdentityStore {
  upsert(input: UpsertAuthUserIdentityInput): Promise<UserIdentityRecord>
  getBySubject(params: {
    readonly projectId: string
    readonly strategyId: string
    readonly subject: string
  }): Promise<UserIdentityRecord | null>
  /** Every identity of these users, oldest first. */
  listForUsers(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<readonly UserIdentityRecord[]>
  /** Every identity one strategy linked, in subject order. */
  listForStrategy(params: {
    readonly projectId: string
    readonly strategyId: string
  }): Promise<readonly UserIdentityRecord[]>
}

export interface AuthServiceAccountStore {
  create(input: CreateAuthServiceAccountInput): Promise<ServiceAccountRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<ServiceAccountRecord | null>
  /** Update only the provided fields; omitted fields must remain unchanged atomically. */
  update(input: UpdateAuthServiceAccountInput): Promise<ServiceAccountRecord>
  list(input: ListAuthServiceAccountsInput): Promise<ListAuthServiceAccountsResult>
}

export interface AuthServiceAccountGroupMembershipStore {
  upsert(
    input: UpsertAuthServiceAccountGroupMembershipInput
  ): Promise<ServiceAccountGroupMembershipRecord>
  reconcileForServiceAccount(
    input: ReconcileAuthServiceAccountGroupMembershipsInput
  ): Promise<readonly ServiceAccountGroupMembershipRecord[]>
  listForServiceAccount(params: {
    readonly projectId: string
    readonly serviceAccountId: string
  }): Promise<readonly ServiceAccountGroupMembershipRecord[]>
  listForGroup(params: {
    readonly projectId: string
    readonly groupId: string
  }): Promise<readonly ServiceAccountGroupMembershipRecord[]>
}

export interface AuthSessionStore {
  create(input: CreateAuthSessionInput): Promise<SessionRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<SessionRecord | null>
  // All active sessions for a user, most-recently-active
  // first. Backs the active-sessions view.
  listActiveByUserId(params: {
    readonly projectId: string
    readonly userId: string
    readonly now: Date
  }): Promise<readonly SessionRecord[]>
  /** Every session of a user, revoked and expired ones too, newest first: a sign-in history. */
  listByUserId(params: ListAuthSessionsInput): Promise<ListAuthSessionsResult>
  /**
   * When each of these users was last active, by user id: the latest use of any of their sessions,
   * live or ended. Someone who never had one is absent.
   */
  lastActiveByUserIds(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<ReadonlyMap<string, Date>>
  /** A live browser (cookie) session whose secret hashes to `tokenHash`. */
  findValidByTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
  }): Promise<SessionRecord | null>
  /** A live bearer session whose current, unexpired access token hashes to `tokenHash`. */
  findValidByAccessTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
  }): Promise<SessionRecord | null>
  /**
   * Atomically replace a live bearer session's tokens. The current refresh token rotates; the one
   * it replaced also rotates within `reuseGraceMs` of that replacement. Presenting it later revokes
   * the session. `next.expiresAt` extends the idle deadline, never past the absolute one.
   */
  rotateRefreshToken(params: {
    readonly projectId: string
    readonly id: string
    readonly refreshTokenHash: string
    readonly now: Date
    readonly reuseGraceMs: number
    readonly next: {
      readonly tokenHash: string
      readonly accessExpiresAt: Date
      readonly refreshTokenHash: string
      readonly expiresAt: Date
    }
  }): Promise<RotateSessionRefreshTokenResult>
  renewIfValid(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly now: Date
    readonly expiresAt: Date
  }): Promise<SessionRecord | null>
  revoke(params: {
    readonly projectId: string
    readonly id: string
    readonly revokedAt: Date
  }): Promise<SessionRecord>
  revokeActiveForUser(params: {
    readonly projectId: string
    readonly userId: string
    readonly revokedAt: Date
  }): Promise<readonly SessionRecord[]>
  touch(params: {
    readonly projectId: string
    readonly id: string
    readonly lastSeenAt: Date
  }): Promise<SessionRecord>
}

export interface AuthAccessTokenStore {
  create(input: CreateAuthAccessTokenInput): Promise<AccessTokenRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<AccessTokenRecord | null>
  list(input: ListAuthAccessTokensInput): Promise<ListAuthAccessTokensResult>
  findValidByTokenHash(params: {
    readonly projectId: string
    readonly id: string
    readonly kind: AccessTokenKind
    readonly tokenHash: string
    readonly now: Date
  }): Promise<AccessTokenRecord | null>
  revoke(params: {
    readonly projectId: string
    readonly id: string
    readonly revokedAt: Date
  }): Promise<AccessTokenRecord>
  touch(params: {
    readonly projectId: string
    readonly id: string
    readonly lastUsedAt: Date
    readonly userAgent?: string
    readonly ipAddress?: string
  }): Promise<AccessTokenRecord>
}

export interface AuthInvitationStore {
  createOrUpdateActive(input: CreateOrUpdateAuthInvitationInput): Promise<InvitationRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<InvitationRecord | null>
  getActiveByEmail(params: {
    readonly projectId: string
    readonly email: string
    readonly now: Date
  }): Promise<InvitationRecord | null>
  list(input: ListAuthInvitationsInput): Promise<ListAuthInvitationsResult>
  /** The newest invitation of each of these addresses, whatever its status, in any order. */
  listLatestByEmails(params: {
    readonly projectId: string
    readonly emails: readonly string[]
  }): Promise<readonly InvitationRecord[]>
  accept(params: {
    readonly projectId: string
    readonly id: string
    readonly acceptedAt: Date
  }): Promise<InvitationRecord>
  revoke(params: {
    readonly projectId: string
    readonly id: string
    readonly revokedAt: Date
  }): Promise<InvitationRecord>
  /**
   * Moves every invitation of one address to another, for a person whose email is corrected. One
   * still pending is revoked: it was sent to the old address.
   */
  changeEmail(params: {
    readonly projectId: string
    readonly from: string
    readonly to: string
    readonly changedAt: Date
  }): Promise<void>
}

export interface AuthGroupMembershipStore {
  upsert(input: UpsertAuthGroupMembershipInput): Promise<GroupMembershipRecord>
  /**
   * Removes a single group membership. Returns the removed record, or `null` when
   * no matching membership exists (including for a missing user). Idempotent.
   */
  remove(params: {
    readonly projectId: string
    readonly userId: string
    readonly groupId: string
  }): Promise<GroupMembershipRecord | null>
  listForUser(params: {
    readonly projectId: string
    readonly userId: string
  }): Promise<readonly GroupMembershipRecord[]>
  /** The memberships of all these users, by user, then by group. */
  listForUsers(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<readonly GroupMembershipRecord[]>
  listForGroup(params: {
    readonly projectId: string
    readonly groupId: string
  }): Promise<readonly GroupMembershipRecord[]>
}

export interface AuthMagicLinkStore {
  create(input: CreateAuthMagicLinkInput): Promise<MagicLinkRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<MagicLinkRecord | null>
  getActiveByEmail(params: {
    readonly projectId: string
    readonly email: string
    readonly now: Date
  }): Promise<MagicLinkRecord | null>
  consume(params: {
    readonly projectId: string
    readonly id: string
    readonly tokenHash: string
    readonly consumedAt: Date
  }): Promise<MagicLinkRecord>
  revokeActiveForEmail(params: {
    readonly projectId: string
    readonly email: string
    readonly revokedAt: Date
  }): Promise<readonly MagicLinkRecord[]>
}

export interface AuthOidcAuthorizationAttemptStore {
  create(input: CreateOidcAuthorizationAttemptInput): Promise<OidcAuthorizationAttemptRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<OidcAuthorizationAttemptRecord | null>
  consume(params: {
    readonly projectId: string
    readonly id: string
    readonly stateHash: string
    readonly consumedAt: Date
  }): Promise<OidcAuthorizationAttemptRecord>
}

export interface AuthDeviceAuthorizationStore {
  create(input: CreateDeviceAuthorizationInput): Promise<DeviceAuthorizationRecord>
  getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<DeviceAuthorizationRecord | null>
  getByUserCode(params: {
    readonly projectId: string
    readonly userCode: string
  }): Promise<DeviceAuthorizationRecord | null>
  approve(params: {
    readonly projectId: string
    readonly id: string
    readonly userId: string
    readonly sessionId: string
    readonly approvedAt: Date
  }): Promise<DeviceAuthorizationRecord>
  deny(params: {
    readonly projectId: string
    readonly id: string
    readonly deniedAt: Date
  }): Promise<DeviceAuthorizationRecord>
}

export interface AuthStorage {
  readonly users: AuthUserStore
  readonly identities: AuthUserIdentityStore
  readonly serviceAccounts: AuthServiceAccountStore
  readonly serviceAccountGroupMemberships: AuthServiceAccountGroupMembershipStore
  readonly sessions: AuthSessionStore
  readonly accessTokens: AuthAccessTokenStore
  readonly invitations: AuthInvitationStore
  readonly groupMemberships: AuthGroupMembershipStore
  readonly magicLinks: AuthMagicLinkStore
  readonly oidcAuthorizationAttempts: AuthOidcAuthorizationAttemptStore
  readonly deviceAuthorizations: AuthDeviceAuthorizationStore

  completeMagicLinkSignIn(input: CompleteMagicLinkSignInInput): Promise<CompleteSignInResult>
  completeOidcSignIn(input: CompleteOidcSignInInput): Promise<CompleteSignInResult>
  completeDeviceAuthorization(
    input: CompleteDeviceAuthorizationInput
  ): Promise<CompleteDeviceAuthorizationResult>
  /** Suspends the user as `manual` and revokes their sessions in one step. */
  suspendUserAndRevokeSessions(
    input: SuspendUserAndRevokeSessionsInput
  ): Promise<UpdateAuthUserResult>
  /**
   * Applies the directory's verdict on one user in one step:
   *
   * - `inactive` suspends an active user as `directory` and revokes their sessions.
   * - `active` reactivates a user the directory suspended, then, when `groupIds` is present, makes
   *   their `directory` memberships exactly those groups, as sign-in does.
   * - A `manual` suspension is never changed, and its user's groups are left alone.
   */
  applyDirectoryVerdict(input: ApplyDirectoryVerdictInput): Promise<UpdateAuthUserResult>
}
