import { randomUUID } from "node:crypto"
import { type AuthorizationContext, resolveAuthorizationContext } from "../authorization"
import type { BlobStorage, FileRef } from "../blob-storage"
import { blobDigestHex, blobIdFromDigest } from "../blob-storage/derive"
import type { SixbBranch } from "../branch-mode"
import { branchRefusals } from "../branch-mode/refusals"
import { BRANCH_HANDOVER_STRATEGY_ID } from "../branches/handover"
import { writeWithEvents } from "../events/log-entries"
import type { EventDraft } from "../events/types"
import { isUserRef, userReferenceProblem } from "../ontology/user-ref"
import {
  canPerformMembershipOperation,
  type GroupReference,
  type MembershipOperation,
  type MembershipPolicyScope,
  missingMembershipGroupIds,
  resolveMembershipPolicyScope,
  type SecurityDefinitionCatalog,
} from "../security"
import type { Storage } from "../storage"
import {
  type AccessTokenRecord,
  type AuthStorage,
  AuthStorageError,
  type CreateAuthSessionInput,
  type GroupMembershipRecord,
  type InvitationRecord,
  type ServiceAccountGroupMembershipRecord,
  type ServiceAccountRecord,
  type SessionRecord,
  type UpdateAuthUserResult,
  type UserAttributeChanges,
  type UserIdentityRecord,
  type UserRecord,
} from "../storage/auth"
import { userAttributeValuesEqual } from "../storage/auth/user-profile"
import { paginate } from "../storage/pagination"
import {
  type AddUserInput,
  createUserProfileOf,
  type UpdateUserInput,
  type UserAttributeCatalog,
  type UserProfileOf,
} from "../users"
import {
  AVATAR_ROUTE_PREFIX,
  avatarFileDigestHex,
  avatarUrlOf,
  uploadedAvatarPath,
} from "../users/avatar"
import {
  createAccessTokenCredential,
  getBearerAccessTokenValue,
  hashAccessTokenSecret,
  parseAccessTokenValue,
} from "./access-tokens"
import { normalizeAvatarPicture } from "./avatar-picture"
import { getRequestClientAddress } from "./client-address"
import { getCookie, type ResolvedAuthCookieOptions } from "./cookies"
import { type DirectorySchedule, directorySchedule, planDirectoryPass } from "./directory"
import { AuthRuntimeError } from "./errors"
import {
  acceptedUserAttributes,
  applyMemberChanges,
  normalizeMemberChanges,
  normalizeNewMember,
} from "./member-changes"
import { invitedEvents, profileUpdatedEvents, statusChangedEvents } from "./member-events"
import { normalizeProfileChanges, signInDisplayName } from "./profile"
import { SessionCache } from "./session-cache"
import {
  type BearerSessionTokens,
  createBearerSessionTokens,
  createSessionCredential,
  hashSessionSecret,
  parseBearerSessionToken,
  parseSessionCookieValue,
  SESSION_ACCESS_TOKEN_PREFIX,
  SESSION_REFRESH_TOKEN_PREFIX,
  type SessionCredential,
} from "./sessions"
import { signInAuthStorage } from "./sign-in-storage"
import type {
  AuthenticatedAuthSession,
  AuthenticatedRequestAuthSession,
  AuthenticatedUserRequestSession,
  AuthRequestResult,
  AuthSessionResolutionOptions,
  AuthSessionResult,
  AuthStrategy,
  CreateAccessTokenResult,
  CreatePersonalAccessTokenInput,
  CreateServiceAccountAccessTokenInput,
  CreateServiceAccountAccessTokenResult,
  CreateServiceAccountInput,
  CreateServiceAccountResult,
  DisableServiceAccountInput,
  DisableServiceAccountResult,
  GetInvitationOptionsResult,
  GetMembershipOptionsResult,
  InvitationDeliveryAuthStrategy,
  InvitationDestination,
  InvitationGroupOption,
  InvitationRecipientStatus,
  InviteDeliveryResult,
  InviteDeliveryStatus,
  InviteUserInput,
  InviteUserResult,
  ListInvitationsInput,
  ListInvitationsResult,
  ListMembersInput,
  ListMembersResult,
  ListPersonalAccessTokensResult,
  ListServiceAccountAccessTokensInput,
  ListServiceAccountAccessTokensResult,
  ListServiceAccountsResult,
  MagicLinkCallbackInput,
  MagicLinkCallbackResult,
  MembershipCapabilities,
  MemberSummary,
  OidcCallbackInput,
  OidcCallbackResult,
  OwnProfile,
  ProfileField,
  ReactivateMemberInput,
  ReactivateMemberResult,
  ResolvedAuthConfig,
  RevokeAccessTokenResult,
  RevokeInvitationInput,
  RevokeInvitationResult,
  RevokePersonalAccessTokenInput,
  RevokeServiceAccountAccessTokenInput,
  RevokeServiceAccountAccessTokenResult,
  SixbAuthConfig,
  SuspendMemberInput,
  SuspendMemberResult,
  UnauthenticatedAuthSession,
  UpdateMemberGroupsInput,
  UpdateMemberGroupsResult,
  UpdateMemberInput,
  UpdateMemberResult,
  UpdateOwnProfileInput,
} from "./types"
import {
  assertNonEmpty,
  isInvitationDeliveryAuthStrategy,
  isMagicLinkAuthStrategy,
  isOidcAuthStrategy,
  normalizePagination,
  resolveAuthConfig,
  resolveInvitationExpiresAt,
} from "./validation"

export {
  DEFAULT_AUTH_INVITATION_TTL_MS,
  DEFAULT_AUTH_SESSION_CACHE_TTL_MS,
  DEFAULT_AUTH_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_AUTH_SESSION_RENEWAL_WINDOW_MS,
  MAX_AUTH_INVITATION_TTL_MS,
  resolveAuthConfig,
} from "./validation"

// Throttle `lastSeenAt` writes: only refresh when the previous value is older
// than this, so an active session does not incur a write on every request.
const SESSION_TOUCH_INTERVAL_MS = 60_000
const ACCESS_TOKEN_TOUCH_INTERVAL_MS = 60_000

// A native client's access token is sent on every request, so a leaked one must stop working soon.
const BEARER_ACCESS_TOKEN_TTL_MS = 15 * 60_000
// A replaced refresh token still rotates this long after its replacement, so a client whose refresh
// response was lost can retry. Later, it means a copy is in use and the session is revoked.
const REFRESH_REUSE_GRACE_MS = 60_000

const AVATAR_MEDIA_TYPE = "image/webp"
const PROFILE_FIELDS: readonly ProfileField[] = ["displayName", "avatarUrl"]

export interface AuthRuntimeOptions {
  readonly projectId: string
  readonly storage: Storage
  readonly security: SecurityDefinitionCatalog
  readonly userAttributes: UserAttributeCatalog
  readonly config?: SixbAuthConfig
  /** Where uploaded pictures are kept. */
  readonly blobStorage: BlobStorage
  /** Where the URLs of uploaded pictures start; undefined until the server or CLI records it. */
  readonly apiPublicOrigin: () => string | undefined
  /**
   * Runs after any suspension, by an administrator, server code or the directory, to end what the
   * person still holds outside auth: the host revokes their own connector connections. A failure
   * is logged; it never undoes the suspension.
   */
  readonly onUserSuspended?: (userId: string) => Promise<void>
  /** On a branch, nothing is emailed and the directory is never checked: see `branch-mode/README.md`. */
  readonly branch: SixbBranch | null
}

export class AuthRuntime {
  private readonly projectId: string
  private readonly storage: Storage
  private readonly security: SecurityDefinitionCatalog
  private readonly userAttributes: UserAttributeCatalog
  /** The profile everyone reads of a stored user. */
  readonly profileOf: UserProfileOf
  private readonly config: ResolvedAuthConfig
  private readonly sessionCache: SessionCache | null
  private readonly blobStorage: BlobStorage
  private readonly apiPublicOrigin: () => string | undefined
  private readonly onUserSuspended?: (userId: string) => Promise<void>
  private readonly directorySchedule?: DirectorySchedule
  private readonly branch: SixbBranch | null
  /** The configured strategy, or on a branch the same one with every email refused. */
  private readonly strategy: AuthStrategy | null

  constructor(options: AuthRuntimeOptions) {
    this.projectId = options.projectId
    this.branch = options.branch
    this.storage = options.storage
    this.security = options.security
    this.userAttributes = options.userAttributes
    this.profileOf = createUserProfileOf({
      attributes: options.userAttributes,
      apiPublicOrigin: options.apiPublicOrigin,
    })
    this.blobStorage = options.blobStorage
    this.apiPublicOrigin = options.apiPublicOrigin
    this.onUserSuspended = options.onUserSuspended
    this.config = resolveAuthConfig(options.config)
    this.strategy =
      this.branch && this.config.strategy
        ? withoutEmails(this.config.strategy, this.branch)
        : this.config.strategy
    const directory = this.config.strategy?.directory
    if (directory && this.isEnabled()) this.directorySchedule = directorySchedule(directory)
    this.sessionCache =
      this.config.session.cacheTtlMs > 0 ? new SessionCache(this.config.session.cacheTtlMs) : null

    if (this.isEnabled() && !this.storage.auth) {
      throw new AuthRuntimeError(
        "auth_storage_missing",
        "[Sixb] Auth is enabled but storage.auth is not configured."
      )
    }
  }

  isEnabled(): boolean {
    const strategy = this.config.strategy
    return strategy !== null && strategy.kind !== "disabled" && strategy.disabled !== true
  }

  getStrategy(): AuthStrategy | null {
    return this.strategy
  }

  createSessionDeadlines(now: Date): {
    readonly expiresAt: Date
    readonly absoluteExpiresAt?: Date
  } {
    const absoluteTimeoutMs = this.config.session.absoluteTimeoutMs
    return {
      expiresAt: new Date(now.getTime() + this.config.session.idleTimeoutMs),
      ...(absoluteTimeoutMs === undefined
        ? {}
        : { absoluteExpiresAt: new Date(now.getTime() + absoluteTimeoutMs) }),
    }
  }

  getCookieOptions(): ResolvedAuthCookieOptions {
    return this.config.cookies
  }

  assertCanServeHttp(params: { readonly production: boolean }): void {
    const strategy = this.config.strategy

    if (!strategy) {
      if (params.production) {
        throw new AuthRuntimeError(
          "production_auth_required",
          "[SixbServer] Auth is required in production. Configure auth or use an explicit disabled auth strategy."
        )
      }
      return
    }

    if (params.production && strategy.developmentOnly) {
      throw new AuthRuntimeError(
        "production_auth_required",
        `[SixbServer] Auth strategy '${strategy.id}' is development-only and cannot be used in production.`
      )
    }

    if (
      params.production &&
      (strategy.kind === "disabled" || strategy.disabled === true) &&
      strategy.allowDisabledInProduction !== true
    ) {
      throw new AuthRuntimeError(
        "production_auth_required",
        "[SixbServer] Disabled auth in production requires allowDisabledInProduction: true."
      )
    }
  }

  async getSession(
    request: Request,
    options?: AuthSessionResolutionOptions & { readonly credentialSource?: "session" }
  ): Promise<AuthSessionResult>
  async getSession(
    request: Request,
    options: AuthSessionResolutionOptions & { readonly credentialSource: "any" }
  ): Promise<AuthRequestResult>
  async getSession(
    request: Request,
    options: AuthSessionResolutionOptions
  ): Promise<AuthRequestResult>
  async getSession(
    request: Request,
    options: AuthSessionResolutionOptions = {}
  ): Promise<AuthSessionResult | AuthRequestResult> {
    if (!this.isEnabled()) {
      return { authenticated: false, reason: "auth_disabled" }
    }

    if (options.credentialSource === "any") {
      const tokenValue = getBearerAccessTokenValue(request)
      if (tokenValue?.startsWith(SESSION_ACCESS_TOKEN_PREFIX)) {
        return this.resolveBearerSession(tokenValue)
      }
      if (tokenValue) {
        return this.resolveAccessTokenSession(request, tokenValue)
      }

      // An Authorization header that is not a usable token never falls back to the cookie.
      if (request.headers.get("authorization")) {
        return { authenticated: false, reason: "invalid_access_token" }
      }
    }

    return this.resolveCookieSession(request, options.sessionActivity)
  }

  private async resolveCookieSession(
    request: Request,
    activity: AuthSessionResolutionOptions["sessionActivity"]
  ): Promise<AuthSessionResult> {
    const cookieOptions = this.getCookieOptions()
    const cookieValue = getCookie(request, cookieOptions.sessionCookieName)
    if (!cookieValue) {
      return { authenticated: false, reason: "missing_cookie" }
    }

    const parts = parseSessionCookieValue(cookieValue)
    if (!parts) {
      return { authenticated: false, reason: "invalid_cookie" }
    }

    const tokenHash = hashSessionSecret(parts.sessionSecret)
    const nowMs = Date.now()

    const cached = this.sessionCache?.get({
      sessionId: parts.sessionId,
      tokenHash,
      transport: "cookie",
      nowMs,
    })
    if (cached) {
      if (activity !== "foreground" || !this.canRenewSession(cached.session, nowMs)) {
        return cached
      }
      this.sessionCache?.invalidate(parts.sessionId)
    }

    const storage = this.requireAuthStorage()
    const now = new Date(nowMs)
    let session = await storage.sessions.findValidByTokenHash({
      projectId: this.projectId,
      id: parts.sessionId,
      tokenHash,
      now,
    })

    if (!session) {
      return { authenticated: false, reason: "invalid_session" }
    }

    let sessionRenewed = false
    if (activity === "foreground" && this.canRenewSession(session, nowMs)) {
      const renewed = await storage.sessions.renewIfValid({
        projectId: this.projectId,
        id: parts.sessionId,
        tokenHash,
        now,
        expiresAt: this.getRenewedSessionExpiresAt(session, nowMs),
      })
      if (!renewed) {
        this.sessionCache?.invalidate(parts.sessionId)
        return { authenticated: false, reason: "invalid_session" }
      }
      session = renewed
      sessionRenewed = true
    }

    if (!sessionRenewed) {
      await this.touchSessionLastSeen(storage, session, now)
    }
    const result = await this.authenticateSession(storage, session, tokenHash, now)
    return result.authenticated && sessionRenewed ? { ...result, sessionRenewed: true } : result
  }

  private async resolveBearerSession(tokenValue: string): Promise<AuthSessionResult> {
    const parts = parseBearerSessionToken(SESSION_ACCESS_TOKEN_PREFIX, tokenValue)
    if (!parts) {
      return { authenticated: false, reason: "invalid_access_token" }
    }

    const tokenHash = hashSessionSecret(parts.sessionSecret)
    const now = new Date()
    const cached = this.sessionCache?.get({
      sessionId: parts.sessionId,
      tokenHash,
      transport: "bearer",
      nowMs: now.getTime(),
    })
    if (cached) {
      return cached
    }

    const storage = this.requireAuthStorage()
    const session = await storage.sessions.findValidByAccessTokenHash({
      projectId: this.projectId,
      id: parts.sessionId,
      tokenHash,
      now,
    })
    if (!session) {
      return { authenticated: false, reason: "invalid_access_token" }
    }

    await this.touchSessionLastSeen(storage, session, now)
    return this.authenticateSession(storage, session, tokenHash, now)
  }

  /** Resolve a live session's user and groups, the same way for cookies and bearer tokens. */
  private async authenticateSession(
    storage: AuthStorage,
    session: SessionRecord,
    tokenHash: string,
    now: Date
  ): Promise<AuthSessionResult> {
    const member = await this.loadActiveUser(storage, session.userId)
    if (!member.authenticated) {
      return member
    }

    const result: AuthenticatedAuthSession = {
      authenticated: true,
      credentialSource: "session",
      principal: { type: "user", id: member.user.id },
      user: member.user,
      session,
      groupIds: member.groupIds,
    }
    this.sessionCache?.set({
      sessionId: session.id,
      tokenHash,
      session: result,
      nowMs: now.getTime(),
      sessionExpiresAtMs: session.expiresAt.getTime(),
      sessionAbsoluteExpiresAtMs: session.absoluteExpiresAt?.getTime(),
    })
    return result
  }

  /**
   * The session a native client starts when the user approves it, and its first tokens. The caller
   * stores the session in the same transaction that consumes the approval.
   */
  prepareBearerSession(input: {
    readonly userId: string
    readonly clientName: string
    readonly now: Date
  }): {
    readonly session: CreateAuthSessionInput & {
      readonly bearer: NonNullable<CreateAuthSessionInput["bearer"]>
    }
    readonly tokens: BearerSessionTokens
  } {
    const sessionId = `ses_${randomUUID()}`
    const tokens = createBearerSessionTokens(sessionId)
    return {
      tokens,
      session: {
        id: sessionId,
        projectId: this.projectId,
        userId: input.userId,
        strategyId: "device",
        tokenHash: tokens.tokenHash,
        createdAt: input.now,
        ...this.createSessionDeadlines(input.now),
        bearer: {
          clientName: input.clientName,
          accessExpiresAt: new Date(input.now.getTime() + BEARER_ACCESS_TOKEN_TTL_MS),
          refreshTokenHash: tokens.refreshTokenHash,
        },
      },
    }
  }

  /**
   * A browser session for `userId`, stored now, as a sign-in ends with one: for a sign-in the
   * strategy does not drive, such as a branch's handover. Its cookie carries `credential`.
   */
  async startSession(input: {
    readonly userId: string
    readonly now: Date
    readonly userAgent?: string
    readonly ipAddress?: string
  }): Promise<{ readonly credential: SessionCredential; readonly expiresAt: Date }> {
    const credential = createSessionCredential()
    const deadlines = this.createSessionDeadlines(input.now)

    await this.requireAuthStorage().sessions.create({
      id: credential.sessionId,
      projectId: this.projectId,
      userId: input.userId,
      strategyId: this.strategy?.id ?? "session",
      tokenHash: credential.tokenHash,
      createdAt: input.now,
      ...deadlines,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
    })
    // The cookie lasts as long as the session can.
    const expiresAt = deadlines.absoluteExpiresAt
      ? new Date(Math.min(deadlines.expiresAt.getTime(), deadlines.absoluteExpiresAt.getTime()))
      : deadlines.expiresAt
    return { credential, expiresAt }
  }

  /**
   * A branch CLI token for `userId`, stored now: a native client's session as one bearer token,
   * good for as long as a branch's session may last, with no refresh token. Production checks the
   * grant each time it hands one over, so a program comes back to production for the next. Only a
   * branch makes these.
   */
  async startBranchBearerSession(input: {
    readonly userId: string
    readonly clientName: string
    readonly now: Date
    readonly userAgent?: string
    readonly ipAddress?: string
  }): Promise<{ readonly token: string; readonly expiresAt: Date }> {
    if (this.strategy?.id !== BRANCH_HANDOVER_STRATEGY_ID) {
      throw new AuthRuntimeError(
        "authorization_denied",
        "[Sixb] Only a branch makes branch CLI tokens."
      )
    }

    const sessionId = `ses_${randomUUID()}`
    // Its refresh token's secret is never kept, nor handed out: the hash stored matches nothing.
    const tokens = createBearerSessionTokens(sessionId)
    const deadlines = this.createSessionDeadlines(input.now)
    // Never renewed: it lasts as long as the session could, idle or not.
    const expiresAt = new Date(
      Math.min(
        deadlines.expiresAt.getTime(),
        deadlines.absoluteExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY
      )
    )

    await this.requireAuthStorage().sessions.create({
      id: sessionId,
      projectId: this.projectId,
      userId: input.userId,
      strategyId: this.strategy.id,
      tokenHash: tokens.tokenHash,
      createdAt: input.now,
      ...deadlines,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
      bearer: {
        clientName: input.clientName,
        accessExpiresAt: expiresAt,
        refreshTokenHash: tokens.refreshTokenHash,
      },
    })

    return { token: tokens.accessToken, expiresAt }
  }

  /**
   * Trade a native client's refresh token for new tokens. Returns null when the token is not
   * accepted; a replaced token presented after the grace window also revokes its session.
   */
  async refreshSession(
    refreshToken: string
  ): Promise<{ readonly tokens: BearerSessionTokens; readonly session: SessionRecord } | null> {
    const parts = parseBearerSessionToken(SESSION_REFRESH_TOKEN_PREFIX, refreshToken)
    if (!parts || !this.isEnabled()) {
      return null
    }

    const now = new Date()
    const tokens = createBearerSessionTokens(parts.sessionId)
    const result = await this.requireAuthStorage().sessions.rotateRefreshToken({
      projectId: this.projectId,
      id: parts.sessionId,
      refreshTokenHash: hashSessionSecret(parts.sessionSecret),
      now,
      reuseGraceMs: REFRESH_REUSE_GRACE_MS,
      next: {
        tokenHash: tokens.tokenHash,
        accessExpiresAt: new Date(now.getTime() + BEARER_ACCESS_TOKEN_TTL_MS),
        refreshTokenHash: tokens.refreshTokenHash,
        expiresAt: new Date(now.getTime() + this.config.session.idleTimeoutMs),
      },
    })
    this.sessionCache?.invalidate(parts.sessionId)
    return result.status === "rotated" ? { tokens, session: result.session } : null
  }

  private canRenewSession(session: SessionRecord, nowMs: number): boolean {
    if (session.expiresAt.getTime() - nowMs > this.config.session.renewalWindowMs) {
      return false
    }

    return this.getRenewedSessionExpiresAt(session, nowMs).getTime() > session.expiresAt.getTime()
  }

  private getRenewedSessionExpiresAt(session: SessionRecord, nowMs: number): Date {
    const idleExpiresAtMs = nowMs + this.config.session.idleTimeoutMs
    return new Date(
      session.absoluteExpiresAt
        ? Math.min(idleExpiresAtMs, session.absoluteExpiresAt.getTime())
        : idleExpiresAtMs
    )
  }

  private async resolveAccessTokenSession(
    request: Request,
    tokenValue: string
  ): Promise<AuthRequestResult> {
    const parts = parseAccessTokenValue(tokenValue)
    if (!parts) {
      return { authenticated: false, reason: "invalid_access_token" }
    }

    const storage = this.requireAuthStorage()
    const now = new Date()
    const accessToken = await storage.accessTokens.findValidByTokenHash({
      projectId: this.projectId,
      id: parts.tokenId,
      kind: parts.kind,
      tokenHash: hashAccessTokenSecret(parts.tokenSecret),
      now,
    })

    if (!accessToken) {
      return { authenticated: false, reason: "invalid_access_token" }
    }

    await this.touchAccessTokenLastUsed(storage, accessToken, request, now)

    if (accessToken.subject.type === "user") {
      const member = await this.loadActiveUser(storage, accessToken.subject.id)
      if (!member.authenticated) {
        return member
      }

      return {
        authenticated: true,
        credentialSource: "accessToken",
        principal: { type: "user", id: member.user.id },
        user: member.user,
        accessToken,
        groupIds: constrainTokenGroupIds(member.groupIds, accessToken),
      }
    }

    const serviceAccount = await storage.serviceAccounts.getById({
      projectId: this.projectId,
      id: accessToken.subject.id,
    })

    if (!serviceAccount) {
      return { authenticated: false, reason: "missing_service_account" }
    }

    if (serviceAccount.status === "suspended") {
      return { authenticated: false, reason: "suspended_service_account" }
    }

    const memberships = await storage.serviceAccountGroupMemberships.listForServiceAccount({
      projectId: this.projectId,
      serviceAccountId: serviceAccount.id,
    })

    return {
      authenticated: true,
      credentialSource: "accessToken",
      principal: { type: "serviceAccount", id: serviceAccount.id },
      serviceAccount,
      accessToken,
      groupIds: constrainTokenGroupIds(
        memberships.map((membership) => membership.groupId),
        accessToken
      ),
    }
  }

  /** Resolve a user and their current groups the same way for every credential. */
  private async loadActiveUser(
    storage: AuthStorage,
    userId: string
  ): Promise<
    | UnauthenticatedAuthSession
    | { readonly authenticated: true; readonly user: UserRecord; readonly groupIds: string[] }
  > {
    const user = await storage.users.getById({ projectId: this.projectId, id: userId })
    if (!user) {
      return { authenticated: false, reason: "missing_user" }
    }

    if (user.status === "suspended") {
      return { authenticated: false, reason: "suspended_user" }
    }

    const memberships = await storage.groupMemberships.listForUser({
      projectId: this.projectId,
      userId,
    })
    return {
      authenticated: true,
      user,
      groupIds: memberships.map((membership) => membership.groupId),
    }
  }

  // Best-effort refresh of `lastSeenAt` for the active-sessions view. Throttled,
  // and never allowed to fail an otherwise-valid request.
  private async touchSessionLastSeen(
    storage: AuthStorage,
    session: { readonly id: string; readonly lastSeenAt?: Date },
    now: Date
  ): Promise<void> {
    const lastSeen = session.lastSeenAt?.getTime() ?? 0
    if (now.getTime() - lastSeen < SESSION_TOUCH_INTERVAL_MS) {
      return
    }
    try {
      await storage.sessions.touch({ projectId: this.projectId, id: session.id, lastSeenAt: now })
    } catch {
      // Touch is non-critical; ignore failures so auth still succeeds.
    }
  }

  private async touchAccessTokenLastUsed(
    storage: AuthStorage,
    accessToken: AccessTokenRecord,
    request: Request,
    now: Date
  ): Promise<void> {
    const lastUsed = accessToken.lastUsedAt?.getTime() ?? 0
    if (now.getTime() - lastUsed < ACCESS_TOKEN_TOUCH_INTERVAL_MS) {
      return
    }

    try {
      await storage.accessTokens.touch({
        projectId: this.projectId,
        id: accessToken.id,
        lastUsedAt: now,
        userAgent: request.headers.get("user-agent")?.trim() || undefined,
        ipAddress: getRequestClientAddress(request),
      })
    } catch {
      // Touch is non-critical; ignore failures so auth still succeeds.
    }
  }

  /**
   * Finish a magic-link sign-in: consume the link and start the session the server minted. Every
   * sign-in goes through the runtime, so what follows one is decided here and not in each route.
   * A name that breaks the profile rules is dropped: it never makes the sign-in fail.
   */
  async completeMagicLinkSignIn(
    input: Pick<MagicLinkCallbackInput, "magicLinkId" | "token" | "session" | "displayName">
  ): Promise<MagicLinkCallbackResult> {
    const strategy = this.getStrategy()
    if (!isMagicLinkAuthStrategy(strategy)) {
      throw new AuthRuntimeError(
        "invalid_auth_config",
        "[Sixb] The active auth strategy does not support magic-link sign-in."
      )
    }

    return strategy.completeMagicLinkSignIn({
      projectId: this.projectId,
      authStorage: this.signInStorage(),
      magicLinkId: input.magicLinkId,
      token: input.token,
      session: input.session,
      displayName: signInDisplayName(input.displayName),
    })
  }

  /** Finish an OIDC sign-in from the provider's callback and start the session the server minted. */
  async completeOidcSignIn(
    input: Pick<OidcCallbackInput, "requestUrl" | "requestOrigin" | "session">
  ): Promise<OidcCallbackResult> {
    const strategy = this.getStrategy()
    if (!isOidcAuthStrategy(strategy)) {
      throw new AuthRuntimeError(
        "invalid_auth_config",
        "[Sixb] The active auth strategy does not support OIDC sign-in."
      )
    }

    const result = await strategy.completeOidcSignIn({
      projectId: this.projectId,
      authStorage: this.signInStorage(),
      requestUrl: input.requestUrl,
      requestOrigin: input.requestOrigin,
      session: input.session,
    })

    // The provider may have changed the person's name, picture or directory groups, which their
    // other sessions hold in the cache.
    this.sessionCache?.invalidateUser(result.user.id)

    return result
  }

  /**
   * Resolve a caller's authorization context. Grants resolve eagerly
   * (`groups -> roles -> grants`, subtype-expanded), so checks against it are synchronous.
   */
  contextFromSession(session: AuthenticatedRequestAuthSession): AuthorizationContext {
    return resolveAuthorizationContext({
      principal: session.principal,
      sessionId: callerSessionId(session),
      groupIds: session.groupIds,
      roles: this.security.listResolvedRoles(),
    })
  }

  /**
   * A branch lets people in through the handover only, for sessions it caps, so that losing the
   * grant in production reaches the branch. A token would outlive both: it makes none.
   */
  private assertMakesAccessTokens(): void {
    if (this.strategy?.id !== BRANCH_HANDOVER_STRATEGY_ID) return
    throw new AuthRuntimeError(
      "authorization_denied",
      "[Sixb] A branch makes no access tokens: people come in through the handover, whose sessions here end within 4 hours."
    )
  }

  async listPersonalAccessTokens(
    caller: AuthenticatedUserRequestSession
  ): Promise<ListPersonalAccessTokensResult> {
    const storage = this.requireAuthStorage()
    const result = await storage.accessTokens.list({
      projectId: this.projectId,
      kind: "personal",
      subject: { type: "user", id: caller.user.id },
      includeRevoked: true,
      order: "desc",
      limit: 100,
    })

    return { accessTokens: result.accessTokens }
  }

  async createPersonalAccessToken(
    caller: AuthenticatedUserRequestSession,
    input: CreatePersonalAccessTokenInput
  ): Promise<CreateAccessTokenResult> {
    assertSessionCaller(caller)
    this.assertMakesAccessTokens()
    const storage = this.requireAuthStorage()
    // A personal token can only carry groups the caller currently belongs to.
    const groupIds = constrainRequestedGroupIds(input.groupIds, caller.groupIds, {
      subject: "personal access token",
    })
    const credential = createAccessTokenCredential("personal")
    const accessToken = await storage.accessTokens.create({
      id: credential.tokenId,
      projectId: this.projectId,
      name: input.name,
      kind: "personal",
      subject: { type: "user", id: caller.user.id },
      tokenHash: credential.tokenHash,
      groupIds,
      createdByPrincipal: caller.principal,
      createdBySessionId: callerSessionId(caller),
      createdAt: new Date(),
      expiresAt: input.expiresAt,
    })

    return { accessToken, tokenValue: credential.tokenValue }
  }

  async revokePersonalAccessToken(
    caller: AuthenticatedUserRequestSession,
    input: RevokePersonalAccessTokenInput
  ): Promise<RevokeAccessTokenResult> {
    const storage = this.requireAuthStorage()
    const token = await storage.accessTokens.getById({
      projectId: this.projectId,
      id: input.tokenId,
    })
    // Personal tokens are self-service only. A foreign or missing token id is
    // reported identically so callers cannot probe other principals' tokens.
    if (
      !token ||
      token.kind !== "personal" ||
      token.subject.type !== "user" ||
      token.subject.id !== caller.user.id
    ) {
      throw missingAccessTokenError(input.tokenId, this.projectId)
    }

    const accessToken = await storage.accessTokens.revoke({
      projectId: this.projectId,
      id: input.tokenId,
      revokedAt: new Date(),
    })

    return { accessToken }
  }

  async listServiceAccounts(
    caller: AuthenticatedUserRequestSession
  ): Promise<ListServiceAccountsResult> {
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    if (scope.operations.serviceAccounts.policyIds.length === 0) {
      return { serviceAccounts: [] }
    }

    const result = await storage.serviceAccounts.list({
      projectId: this.projectId,
      order: "desc",
      limit: 100,
    })
    const withGroups = await Promise.all(
      result.serviceAccounts.map(async (serviceAccount) => ({
        serviceAccount,
        groupIds: await this.listServiceAccountGroupIds(storage, serviceAccount.id),
      }))
    )

    // A caller only sees the service accounts its membership policies cover, so
    // listing never leaks the groups of accounts outside its scope.
    return {
      serviceAccounts: withGroups.filter(({ groupIds }) =>
        canPerformMembershipOperation(scope, "serviceAccounts", groupIds)
      ),
    }
  }

  async createServiceAccount(
    caller: AuthenticatedUserRequestSession,
    input: CreateServiceAccountInput
  ): Promise<CreateServiceAccountResult> {
    const storage = this.requireAuthStorage()
    // A caller can only place a service account in groups its `serviceAccounts` policies cover.
    const groupIds = normalizeRequestedGroupIds(input.groupIds) ?? []
    this.assertCanManageServiceAccountGroups(caller.groupIds, groupIds)
    const now = new Date()
    const serviceAccount = await storage.serviceAccounts.create({
      id: input.id ?? `svc_${randomUUID()}`,
      projectId: this.projectId,
      name: input.name,
      description: input.description,
      createdByPrincipal: caller.principal,
      createdBySessionId: callerSessionId(caller),
      createdAt: now,
      updatedAt: now,
    })
    const groupMemberships: ServiceAccountGroupMembershipRecord[] = []
    for (const groupId of groupIds) {
      groupMemberships.push(
        await storage.serviceAccountGroupMemberships.upsert({
          projectId: this.projectId,
          serviceAccountId: serviceAccount.id,
          groupId,
          source: "manual",
          createdAt: now,
        })
      )
    }

    return { serviceAccount, groupMemberships }
  }

  async disableServiceAccount(
    caller: AuthenticatedUserRequestSession,
    input: DisableServiceAccountInput
  ): Promise<DisableServiceAccountResult> {
    const storage = this.requireAuthStorage()
    const { serviceAccount, groupIds } = await this.requireManageableServiceAccount(
      storage,
      caller.groupIds,
      input.serviceAccountId
    )
    const updated = await storage.serviceAccounts.update({
      projectId: this.projectId,
      id: serviceAccount.id,
      status: "suspended",
      updatedAt: new Date(),
    })

    return { serviceAccount: updated, groupIds }
  }

  async listServiceAccountAccessTokens(
    caller: AuthenticatedUserRequestSession,
    input: ListServiceAccountAccessTokensInput
  ): Promise<ListServiceAccountAccessTokensResult> {
    const storage = this.requireAuthStorage()
    const { serviceAccount } = await this.requireManageableServiceAccount(
      storage,
      caller.groupIds,
      input.serviceAccountId
    )
    const result = await storage.accessTokens.list({
      projectId: this.projectId,
      kind: "serviceAccount",
      subject: { type: "serviceAccount", id: serviceAccount.id },
      includeRevoked: true,
      order: "desc",
      limit: 100,
    })

    return { serviceAccount, accessTokens: result.accessTokens }
  }

  async createServiceAccountAccessToken(
    caller: AuthenticatedUserRequestSession,
    input: CreateServiceAccountAccessTokenInput
  ): Promise<CreateServiceAccountAccessTokenResult> {
    assertSessionCaller(caller)
    this.assertMakesAccessTokens()
    const storage = this.requireAuthStorage()
    const { serviceAccount, groupIds: serviceAccountGroupIds } =
      await this.requireManageableServiceAccount(storage, caller.groupIds, input.serviceAccountId)

    if (serviceAccount.status === "suspended") {
      throw new AuthStorageError(
        "suspended_service_account",
        `[Sixb] Service account '${input.serviceAccountId}' is suspended for project '${this.projectId}'.`
      )
    }

    // The token can only carry groups the service account already holds; the
    // manageability check above guarantees those are within the caller's
    // `serviceAccounts` scope, so the token never reaches past that scope.
    const groupIds = constrainRequestedGroupIds(input.groupIds, serviceAccountGroupIds, {
      subject: "service account token",
    })
    const credential = createAccessTokenCredential("serviceAccount")
    const accessToken = await storage.accessTokens.create({
      id: credential.tokenId,
      projectId: this.projectId,
      name: input.name,
      kind: "serviceAccount",
      subject: { type: "serviceAccount", id: serviceAccount.id },
      tokenHash: credential.tokenHash,
      groupIds,
      createdByPrincipal: caller.principal,
      createdBySessionId: callerSessionId(caller),
      createdAt: new Date(),
      expiresAt: input.expiresAt,
    })

    return { accessToken, tokenValue: credential.tokenValue, serviceAccount }
  }

  async revokeServiceAccountAccessToken(
    caller: AuthenticatedUserRequestSession,
    input: RevokeServiceAccountAccessTokenInput
  ): Promise<RevokeServiceAccountAccessTokenResult> {
    const storage = this.requireAuthStorage()
    const { serviceAccount } = await this.requireManageableServiceAccount(
      storage,
      caller.groupIds,
      input.serviceAccountId
    )
    const token = await storage.accessTokens.getById({
      projectId: this.projectId,
      id: input.tokenId,
    })
    // The token must belong to the service account named in the request.
    if (
      !token ||
      token.kind !== "serviceAccount" ||
      token.subject.type !== "serviceAccount" ||
      token.subject.id !== serviceAccount.id
    ) {
      throw missingAccessTokenError(input.tokenId, this.projectId)
    }

    const accessToken = await storage.accessTokens.revoke({
      projectId: this.projectId,
      id: input.tokenId,
      revokedAt: new Date(),
    })

    return { serviceAccount, accessToken }
  }

  /**
   * Resolve a service account the caller is allowed to manage.
   *
   * A caller needs a membership policy with the `serviceAccounts` operation whose scope covers every
   * group the account is in ("you can manage what you could have created"). This confines token
   * minting, disabling, and revocation to the groups the project's policies hand out. Missing and
   * out-of-scope accounts raise the same error so callers cannot probe which accounts exist.
   */
  private async requireManageableServiceAccount(
    storage: AuthStorage,
    callerGroupIds: readonly string[],
    serviceAccountId: string
  ): Promise<{
    readonly serviceAccount: ServiceAccountRecord
    readonly groupIds: readonly string[]
  }> {
    const scope = this.resolveMembershipPolicyScopeForUser(callerGroupIds)
    if (scope.operations.serviceAccounts.policyIds.length === 0) {
      throw missingServiceAccountsPolicyError()
    }

    const serviceAccount = await storage.serviceAccounts.getById({
      projectId: this.projectId,
      id: serviceAccountId,
    })
    const groupIds = serviceAccount
      ? await this.listServiceAccountGroupIds(storage, serviceAccountId)
      : []

    if (!serviceAccount || !canPerformMembershipOperation(scope, "serviceAccounts", groupIds)) {
      throw new AuthStorageError(
        "missing_service_account",
        `[Sixb] Service account '${serviceAccountId}' not found for project '${this.projectId}'.`
      )
    }

    return { serviceAccount, groupIds }
  }

  private async listServiceAccountGroupIds(
    storage: AuthStorage,
    serviceAccountId: string
  ): Promise<readonly string[]> {
    const memberships = await storage.serviceAccountGroupMemberships.listForServiceAccount({
      projectId: this.projectId,
      serviceAccountId,
    })
    return memberships.map((membership) => membership.groupId)
  }

  async getInvitationOptions(
    caller: AuthenticatedUserRequestSession
  ): Promise<GetInvitationOptionsResult> {
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const inviteScope = scope.operations.invite
    const groups = this.scopedGroupOptions(inviteScope.groupIds)
    const hasInviteMembershipPolicy = inviteScope.policyIds.length > 0

    return {
      groups,
      canInviteWithoutGroups: hasInviteMembershipPolicy,
      capabilities: {
        createInvitation: this.resolveCreateInvitationCapability({
          canInvite: hasInviteMembershipPolicy,
        }),
      },
    }
  }

  /**
   * Resolve what a caller's membership policies let it do, from its groups alone.
   *
   * This is the public form of the question the member-admin routes ask internally. It takes groups
   * rather than a `Request` so project code and tests can ask it without a session — an
   * `AuthorizationContext` carries `groupIds` for exactly this. Definitions and ids are both accepted,
   * because a session hands you ids and your own code has the definition.
   */
  getMembershipCapabilities(input: {
    readonly callerGroups: readonly GroupReference[]
  }): MembershipCapabilities {
    return membershipCapabilities(
      this.resolveMembershipPolicyScopeForUser(groupIdsOf(input.callerGroups))
    )
  }

  async getMembershipOptions(
    caller: AuthenticatedUserRequestSession
  ): Promise<GetMembershipOptionsResult> {
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)

    return {
      // The member-admin edit-groups dialog assigns from the `assignGroups` scope.
      groups: this.scopedGroupOptions(scope.operations.assignGroups.groupIds),
      serviceAccountGroups: this.scopedGroupOptions(scope.operations.serviceAccounts.groupIds),
      userAttributes: this.userAttributes.list(),
      capabilities: membershipCapabilities(scope).holds,
    }
  }

  async listMembers(
    caller: AuthenticatedUserRequestSession,
    input: ListMembersInput = {}
  ): Promise<ListMembersResult> {
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const { limit, offset } = normalizePagination(input)

    // Who the caller may see depends on everyone's groups, so all users are read, then filtered and
    // paginated in memory. The number of queries does not depend on how many there are.
    const result = await storage.users.list({ projectId: this.projectId, order: input.order })

    const canChangeEmail = this.canChangeEmails(scope)
    const members: Omit<MemberSummary, "managedAttributeIds" | "lastActiveAt">[] = []
    for (const member of await this.withGroups(storage, result.users)) {
      const { user, groupIds, managedGroupIds, placingGroupIds } = member

      // Visibility is scope-based: a member is listed when the caller can edit their profile,
      // assign groups or suspend over the groups that place them. This keeps out-of-scope users'
      // emails, status, and group shape hidden.
      const canEditProfile = canPerformMembershipOperation(scope, "editProfiles", placingGroupIds)
      const canAssignGroups = canPerformMembershipOperation(scope, "assignGroups", placingGroupIds)
      const canSuspendScope = canPerformMembershipOperation(scope, "suspend", placingGroupIds)
      if (!canEditProfile && !canAssignGroups && !canSuspendScope) {
        continue
      }

      const isSelf = user.id === caller.user.id
      members.push({
        user,
        groupIds,
        managedGroupIds,
        capabilities: {
          editProfile: canEditProfile,
          changeEmail: canEditProfile && canChangeEmail && !user.joinedAt,
          assignGroups: canAssignGroups,
          // A caller cannot suspend themselves; reactivation only applies to a
          // suspended member and never restores sessions.
          suspend: canSuspendScope && !isSelf && user.status !== "suspended",
          reactivate: canSuspendScope && user.status === "suspended",
        },
      })
    }

    const page = paginate(members, { limit, offset })
    // Read for the page only.
    const userIds = page.page.map((member) => member.user.id)
    const [lastActive, managedAttributes] = await Promise.all([
      storage.sessions.lastActiveByUserIds({ projectId: this.projectId, userIds }),
      this.managedAttributeIds(storage, userIds),
    ])
    const listed = page.page.map((member) => {
      const lastActiveAt = lastActive.get(member.user.id)
      return {
        ...member,
        managedAttributeIds: managedAttributes.get(member.user.id) ?? [],
        ...(lastActiveAt ? { lastActiveAt } : {}),
      }
    })

    return { members: listed, hasMore: page.hasMore, total: page.total }
  }

  /**
   * Edits a member for an administrator: see `updateUser` for what can change. Only one who manages
   * every group changes an email.
   */
  async updateMember(
    caller: AuthenticatedUserRequestSession,
    input: UpdateMemberInput
  ): Promise<UpdateMemberResult> {
    const { userId, ...changes } = input
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const { user, groupIds, managedGroupIds } = await this.requireManageableMember(
      storage,
      scope,
      "editProfiles",
      assertNonEmpty(userId, "User id")
    )

    // Before anything is written, so the answer never tells whether another member has the address.
    if (changes.email !== undefined && !this.canChangeEmails(scope)) {
      throw new AuthRuntimeError(
        "authorization_denied",
        "[Sixb] An email says who signs in as this member, so only an administrator who manages " +
          "every group can change it."
      )
    }

    const updated = await this.writeMemberChanges(user.id, changes, caller)
    return { user: updated, groupIds, managedGroupIds }
  }

  /**
   * Adds someone who has not signed in, for server code. The email of a member returns them
   * unchanged.
   */
  async addUser(input: AddUserInput): Promise<UserRecord> {
    const storage = this.requireAuthStorage()
    const user = normalizeNewMember(this.userAttributes, input)
    await this.assertReferenceableUsers(storage, user.attributes)

    return storage.users.addPending({ ...user, id: newUserId(), projectId: this.projectId })
  }

  /**
   * Changes a member for server code: their attributes, and their name and email until they sign
   * in. An attribute their identity provider sets is refused, because the next sign-in would
   * overwrite it.
   */
  async updateUser(userId: string, changes: UpdateUserInput): Promise<UserRecord> {
    return this.writeMemberChanges(assertNonEmpty(userId, "User id"), changes)
  }

  private async writeMemberChanges(
    userId: string,
    input: UpdateUserInput,
    caller?: AuthenticatedUserRequestSession
  ): Promise<UserRecord> {
    const storage = this.requireAuthStorage()
    const changes = normalizeMemberChanges(this.userAttributes, input)

    const current = await storage.users.getById({ projectId: this.projectId, id: userId })
    const managedIds = (await this.managedAttributeIds(storage, [userId])).get(userId) ?? []
    const managedChanges = Object.entries(changes.attributes)
      .filter(([id, value]) => {
        const unchanged = userAttributeValuesEqual(current?.attributes[id], value ?? undefined)
        return managedIds.includes(id) && !unchanged
      })
      .map(([id]) => id)
    if (managedChanges.length > 0) {
      throw new AuthRuntimeError(
        "authorization_denied",
        `[Sixb] The identity provider manages ${managedChanges.join(" and ")}. Change it there.`
      )
    }

    await this.assertReferenceableUsers(storage, changes.attributes, current?.attributes)

    const { user } = await this.writeMember(
      (auth) => applyMemberChanges(auth, { projectId: this.projectId, id: userId, changes }),
      (updated) => profileUpdatedEvents(updated.previousUser, updated.user, this.profileOf, caller)
    )

    // Every session of this person caches their profile.
    this.sessionCache?.invalidateUser(user.id)
    return user
  }

  /**
   * Whoever holds a pending member's address signs in as them, and gets the work already assigned
   * to them. Their groups cannot say who may change it: inviting them again moves them to others,
   * and someone added by code has none. So it takes an administrator who manages every group.
   */
  private canChangeEmails(scope: MembershipPolicyScope): boolean {
    const everyGroupId = this.security.listGroups().map((group) => group.id)
    return canPerformMembershipOperation(scope, "editProfiles", everyGroupId)
  }

  /**
   * Refuses attributes that name a user who does not exist or is suspended. One already `held` is
   * kept, as an object keeps its references.
   */
  private async assertReferenceableUsers(
    storage: AuthStorage,
    attributes: UserAttributeChanges,
    held: UserRecord["attributes"] = {}
  ): Promise<void> {
    for (const [id, value] of Object.entries(attributes)) {
      if (!isUserRef(value) || userAttributeValuesEqual(held[id], value)) continue

      const user = await storage.users.getById({ projectId: this.projectId, id: value.id })
      const problem = userReferenceProblem(`User attribute '${id}'`, value.id, user?.status ?? null)
      if (problem) throw new AuthRuntimeError("invalid_auth_input", problem)
    }
  }

  async updateMemberGroups(
    caller: AuthenticatedUserRequestSession,
    input: UpdateMemberGroupsInput
  ): Promise<UpdateMemberGroupsResult> {
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const userId = assertNonEmpty(input.userId, "User id")

    // The target must exist and every group it currently holds must be assignable
    // by the caller. Missing and out-of-scope targets raise the same error so a
    // caller cannot probe which users exist.
    const {
      user,
      groupIds: currentGroupIds,
      managedGroupIds: currentManagedGroupIds,
    } = await this.requireManageableMember(storage, scope, "assignGroups", userId)

    const requestedGroupIds = this.resolveMemberGroupIds(input.groupIds)
    // Every requested group must fall within the caller's assign scope.
    const missing = missingMembershipGroupIds(scope, "assignGroups", requestedGroupIds)
    if (missing.length > 0) {
      throw new AuthRuntimeError(
        "authorization_denied",
        `[Sixb] The current user is not allowed to assign group(s): ${missing.join(", ")}.`
      )
    }

    const current = new Set(currentGroupIds)
    const requested = new Set(requestedGroupIds)
    const additions = requestedGroupIds.filter((groupId) => !current.has(groupId))
    const removals = currentGroupIds.filter((groupId) => !requested.has(groupId))

    // The identity provider would restore these at the user's next sign-in.
    const managedRemovals = removals.filter((groupId) => currentManagedGroupIds.includes(groupId))
    if (managedRemovals.length > 0) {
      throw new AuthRuntimeError(
        "invalid_auth_input",
        `[Sixb] Group(s) ${managedRemovals.join(", ")} are managed by the identity provider. Change them there; they sync at the user's next sign-in.`
      )
    }

    // Self-protection: a caller may add in-scope groups to themselves but may not
    // remove any of their own current groups, so they cannot lock themselves out.
    if (user.id === caller.user.id && removals.length > 0) {
      throw new AuthRuntimeError(
        "authorization_denied",
        "[Sixb] The current user cannot remove their own groups."
      )
    }

    const now = new Date()
    for (const groupId of additions) {
      await storage.groupMemberships.upsert({
        projectId: this.projectId,
        userId: user.id,
        groupId,
        source: "manual",
        createdAt: now,
      })
    }
    for (const groupId of removals) {
      await storage.groupMemberships.remove({
        projectId: this.projectId,
        userId: user.id,
        groupId,
      })
    }

    // The user's cached session carries its old groups; drop it so the next
    // request resolves the updated membership.
    this.sessionCache?.invalidateUser(user.id)

    const { groupIds, managedGroupIds } = memberGroups(
      await storage.groupMemberships.listForUser({ projectId: this.projectId, userId: user.id })
    )

    return { user, groupIds, managedGroupIds }
  }

  async suspendMember(
    caller: AuthenticatedUserRequestSession,
    input: SuspendMemberInput
  ): Promise<SuspendMemberResult> {
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const userId = assertNonEmpty(input.userId, "User id")
    const { user, groupIds, managedGroupIds } = await this.requireManageableMember(
      storage,
      scope,
      "suspend",
      userId
    )

    if (user.id === caller.user.id) {
      throw new AuthRuntimeError(
        "authorization_denied",
        "[Sixb] The current user cannot suspend themselves."
      )
    }

    const suspended = await this.suspend(user.id, caller)
    return { user: suspended, groupIds, managedGroupIds }
  }

  /** Suspends a member for server code. Trusted code decides who may ask. */
  suspendUser(userId: string): Promise<UserRecord> {
    this.requireAuthStorage()
    return this.suspend(assertNonEmpty(userId, "User id"))
  }

  /** Reactivates a member for server code, whoever suspended them. Sessions stay ended. */
  async reactivateUser(userId: string): Promise<UserRecord> {
    this.requireAuthStorage()
    return this.reactivate(assertNonEmpty(userId, "User id"))
  }

  private reactivate(
    userId: string,
    caller?: AuthenticatedUserRequestSession
  ): Promise<UserRecord> {
    return this.changeStatus(
      (auth) =>
        auth.users.updateStatus({
          projectId: this.projectId,
          id: userId,
          status: "active",
          updatedAt: new Date(),
        }),
      caller
    )
  }

  private suspend(userId: string, caller?: AuthenticatedUserRequestSession): Promise<UserRecord> {
    return this.changeStatus(
      (auth) =>
        auth.suspendUserAndRevokeSessions({
          projectId: this.projectId,
          userId,
          suspendedAt: new Date(),
        }),
      caller
    )
  }

  /** How often the orchestrator checks the directory. Undefined when the strategy has none. */
  get directoryIntervalMs(): number | undefined {
    return this.directorySchedule?.intervalMs
  }

  /**
   * Runs one pass of the directory check (see `planDirectoryPass`) and applies what it decided.
   * Throws, once every other member is updated, when any could not be.
   */
  async checkDirectory(signal: AbortSignal): Promise<void> {
    if (this.branch) throw branchRefusals.directory(this.branch)

    const strategy = this.config.strategy
    const directory = strategy?.directory
    if (!strategy || !directory || !this.directorySchedule) return

    const storage = this.requireAuthStorage()
    const changes = await planDirectoryPass({
      projectId: this.projectId,
      storage,
      strategyId: strategy.id,
      directory,
      confirmAfterMs: this.directorySchedule.confirmAfterMs,
      signal,
    })

    const failures: unknown[] = []
    for (const { user, verdict } of changes) {
      signal.throwIfAborted()
      try {
        await this.changeStatus((auth) =>
          auth.applyDirectoryVerdict({
            projectId: this.projectId,
            userId: user.id,
            verdict,
            appliedAt: new Date(),
          })
        )
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `[Sixb] Directory check could not update ${failures.length} of ${changes.length} members.`
      )
    }
  }

  // Changes a member's status and logs it, then ends what it leaves behind: cached sessions, which
  // carry the old status and groups, and, for a suspension, the person's own connections.
  private async changeStatus(
    change: (auth: AuthStorage) => Promise<UpdateAuthUserResult>,
    caller?: AuthenticatedUserRequestSession
  ): Promise<UserRecord> {
    const { previousUser, user } = await this.writeMember(change, (changed) =>
      statusChangedEvents(changed.previousUser, changed.user, this.profileOf, caller)
    )

    this.sessionCache?.invalidateUser(user.id)
    if (previousUser.status === "active" && user.status === "suspended") {
      await this.onUserSuspended?.(user.id).catch((error: unknown) => {
        console.error(
          `[Sixb] Could not revoke the connections of suspended member '${user.id}'. Syncs ` +
            "already skip them; disconnect them from the connections page to delete their tokens.",
          error
        )
      })
    }
    return user
  }

  async reactivateMember(
    caller: AuthenticatedUserRequestSession,
    input: ReactivateMemberInput
  ): Promise<ReactivateMemberResult> {
    const storage = this.requireAuthStorage()
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const userId = assertNonEmpty(input.userId, "User id")
    const { user, groupIds, managedGroupIds } = await this.requireManageableMember(
      storage,
      scope,
      "suspend",
      userId
    )

    // Reactivation restores access but not sessions; the user signs in again.
    const reactivated = await this.reactivate(user.id, caller)

    return { user: reactivated, groupIds, managedGroupIds }
  }

  /** The caller's own profile, and which of its fields their identity provider manages. */
  async getProfile(caller: AuthenticatedUserRequestSession): Promise<OwnProfile> {
    const storage = this.requireAuthStorage()
    const user = await storage.users.getById({ projectId: this.projectId, id: caller.user.id })
    if (!user) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${caller.user.id}' not found for project '${this.projectId}'.`
      )
    }

    return {
      profile: this.profileOf(user),
      managedFields: await this.managedProfileFields(storage, user.id),
    }
  }

  /**
   * Change the caller's own name or picture. A field their identity provider manages is refused,
   * because the next sign-in would overwrite it.
   */
  async updateProfile(
    caller: AuthenticatedUserRequestSession,
    input: UpdateOwnProfileInput
  ): Promise<OwnProfile> {
    const changes = await this.withoutShownAvatar(caller, normalizeProfileChanges(input))
    const managedFields = await this.requireOwnFields(
      caller,
      PROFILE_FIELDS.filter((field) => changes[field] !== undefined)
    )

    return this.writeProfile(caller, changes, managedFields)
  }

  /**
   * Make an uploaded picture the caller's own, in place of the one they had. The bytes may be any
   * picture Bun reads: what is stored is that picture drawn again, small and without its metadata.
   */
  async uploadAvatar(
    caller: AuthenticatedUserRequestSession,
    picture: Uint8Array
  ): Promise<OwnProfile> {
    // Refused before the picture is read: one the identity provider manages is never stored.
    const managedFields = await this.requireOwnFields(caller, ["avatarUrl"])

    const { digest } = await this.blobStorage.put({
      body: await normalizeAvatarPicture(picture),
      mediaType: AVATAR_MEDIA_TYPE,
    })

    const avatarUrl = uploadedAvatarPath(caller.user.id, blobDigestHex(digest))
    return this.writeProfile(caller, { avatarUrl }, managedFields)
  }

  /** The URL that shows a member's picture, uploaded or not. */
  avatarUrlOf(user: Pick<UserRecord, "avatarUrl">): string | undefined {
    return avatarUrlOf(user, this.apiPublicOrigin())
  }

  /**
   * The uploaded picture a `/api/avatars/<user>/<file>` URL names, or `null` once the member
   * replaced or removed it: only the picture they show now is served.
   */
  async getUploadedAvatar(userId: string, fileName: string): Promise<FileRef | null> {
    const digestHex = avatarFileDigestHex(fileName)
    if (digestHex === null || !this.storage.auth) return null

    const user = await this.storage.auth.users.getById({ projectId: this.projectId, id: userId })
    if (user?.avatarUrl !== uploadedAvatarPath(userId, digestHex)) return null

    const stored = await this.blobStorage.stat(blobIdFromDigest(`sha256:${digestHex}`))
    return stored && { ...stored, fileName: "picture.webp", mediaType: AVATAR_MEDIA_TYPE }
  }

  /**
   * `changes` without an uploaded picture sent back under the URL this profile shows it at, as a
   * form that saves every field does. Stored, that URL would replace the picture it names.
   */
  private async withoutShownAvatar(
    caller: AuthenticatedUserRequestSession,
    changes: UpdateOwnProfileInput
  ): Promise<UpdateOwnProfileInput> {
    const { avatarUrl, ...others } = changes
    if (!avatarUrl?.includes(AVATAR_ROUTE_PREFIX)) return changes

    const { profile } = await this.getProfile(caller)
    return avatarUrl === profile.avatarUrl ? others : changes
  }

  /**
   * The fields the caller's identity provider manages, once none of `fields`, which the caller
   * changes, is one: the next sign-in would overwrite it.
   */
  private async requireOwnFields(
    caller: AuthenticatedUserRequestSession,
    fields: readonly ProfileField[]
  ): Promise<readonly ProfileField[]> {
    const managedFields = await this.managedProfileFields(this.requireAuthStorage(), caller.user.id)

    const managedChanges = managedFields.filter((field) => fields.includes(field))
    if (managedChanges.length > 0) {
      throw new AuthRuntimeError(
        "authorization_denied",
        `[Sixb] Your identity provider manages ${managedChanges.join(" and ")}. ` +
          `Change ${managedChanges.length > 1 ? "them" : "it"} there.`
      )
    }

    return managedFields
  }

  private async writeProfile(
    caller: AuthenticatedUserRequestSession,
    changes: UpdateOwnProfileInput,
    managedFields: readonly ProfileField[]
  ): Promise<OwnProfile> {
    const { user, previousUser } = await this.writeMember(
      (auth) =>
        auth.users.updateProfile({
          projectId: this.projectId,
          id: caller.user.id,
          ...changes,
          updatedAt: new Date(),
        }),
      (updated) => profileUpdatedEvents(updated.previousUser, updated.user, this.profileOf, caller)
    )

    // Every session of this person caches their profile; drop them so all show the change.
    const changed =
      user.displayName !== previousUser.displayName || user.avatarUrl !== previousUser.avatarUrl
    if (changed) {
      this.sessionCache?.invalidateUser(user.id)
    }

    return { profile: this.profileOf(user), managedFields }
  }

  // The fields the active strategy's provider sets at sign-in.
  private async managedProfileFields(
    storage: AuthStorage,
    userId: string
  ): Promise<readonly ProfileField[]> {
    const strategy = this.getStrategy()
    if (!strategy?.providerProfileFields) return []

    const identities = await this.strategyIdentities(storage, strategy, [userId])
    const managed = new Set(
      identities.flatMap((identity) => strategy.providerProfileFields?.(identity) ?? [])
    )

    return PROFILE_FIELDS.filter((field) => managed.has(field))
  }

  // The ids of the attributes the active strategy's provider sets at sign-in, by user id.
  private async managedAttributeIds(
    storage: AuthStorage,
    userIds: readonly string[]
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    const managed = new Map<string, readonly string[]>()
    const strategy = this.getStrategy()
    if (!strategy?.providerUserAttributes || this.userAttributes.list().length === 0) return managed

    for (const identity of await this.strategyIdentities(storage, strategy, userIds)) {
      const ids = Object.keys(this.providerAttributes(identity.claims ?? {}))
      const known = managed.get(identity.userId) ?? []
      managed.set(identity.userId, [...new Set([...known, ...ids])])
    }

    return managed
  }

  /** What the active strategy's provider fills with these claims, held to the project's attributes. */
  private providerAttributes(
    claims: Readonly<Record<string, unknown>>,
    onRefused?: (reason: string) => void
  ): UserAttributeChanges {
    try {
      const sent = this.getStrategy()?.providerUserAttributes?.(claims) ?? {}
      return acceptedUserAttributes(this.userAttributes, sent, onRefused)
    } catch (error) {
      onRefused?.(`[Sixb] Reading user attributes from the claims failed: ${String(error)}.`)
      return {}
    }
  }

  // These people's identities with the active strategy. One from a strategy the project no longer
  // uses manages nothing.
  private async strategyIdentities(
    storage: AuthStorage,
    strategy: AuthStrategy,
    userIds: readonly string[]
  ): Promise<readonly UserIdentityRecord[]> {
    const identities = await storage.identities.listForUsers({ projectId: this.projectId, userIds })
    return identities.filter((identity) => identity.strategyId === strategy.id)
  }

  /** The caller's active sessions, most recently active first. */
  async listSessions(caller: AuthenticatedUserRequestSession): Promise<readonly SessionRecord[]> {
    return this.requireAuthStorage().sessions.listActiveByUserId({
      projectId: this.projectId,
      userId: caller.user.id,
      now: new Date(),
    })
  }

  /**
   * End one of the caller's own sessions. Returns false for a missing session or one that belongs
   * to another user, so a caller cannot probe other accounts.
   */
  async revokeSession(
    caller: AuthenticatedUserRequestSession,
    sessionId: string
  ): Promise<boolean> {
    const storage = this.requireAuthStorage()
    const session = await storage.sessions.getById({ projectId: this.projectId, id: sessionId })
    if (!session || session.userId !== caller.user.id) {
      return false
    }

    await storage.sessions.revoke({
      projectId: this.projectId,
      id: sessionId,
      revokedAt: new Date(),
    })
    this.sessionCache?.invalidate(sessionId)
    return true
  }

  /** End every active session of the caller. Returns how many ended. */
  async revokeAllSessions(caller: AuthenticatedUserRequestSession): Promise<number> {
    const revoked = await this.requireAuthStorage().sessions.revokeActiveForUser({
      projectId: this.projectId,
      userId: caller.user.id,
      revokedAt: new Date(),
    })
    for (const session of revoked) {
      this.sessionCache?.invalidate(session.id)
    }
    return revoked.length
  }

  private scopedGroupOptions(groupIds: ReadonlySet<string>): InvitationGroupOption[] {
    return this.security
      .listGroups()
      .filter((group) => groupIds.has(group.id))
      .map((group) => ({
        id: group.id,
        ...(group.label !== undefined ? { label: group.label } : {}),
        ...(group.description !== undefined ? { description: group.description } : {}),
      }))
  }

  /**
   * Resolve a member the caller may act on for the given operation.
   *
   * A member is manageable only when every group they currently hold is within
   * the caller's scope for that operation (a group-less member is manageable by
   * any holder of the operation), and one who has not joined yet only when the groups
   * their latest invitation names are too. Missing and out-of-scope members raise the same
   * error so callers cannot probe which users exist or how they are grouped.
   */
  private async requireManageableMember(
    storage: AuthStorage,
    scope: MembershipPolicyScope,
    operation: MembershipOperation,
    userId: string
  ): Promise<MemberWithGroups> {
    const user = await storage.users.getById({ projectId: this.projectId, id: userId })
    const [member] = await this.withGroups(storage, user ? [user] : [])

    if (!member || !canPerformMembershipOperation(scope, operation, member.placingGroupIds)) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${userId}' not found for project '${this.projectId}'.`
      )
    }

    return member
  }

  // These people with their groups, in their order. `placingGroupIds` decide who manages someone:
  // the groups they hold and, until they join, those their latest invitation names. Expired or
  // revoked, it still says whose they are.
  private async withGroups(
    storage: AuthStorage,
    users: readonly UserRecord[]
  ): Promise<readonly MemberWithGroups[]> {
    const { projectId } = this
    const [memberships, invitations] = await Promise.all([
      storage.groupMemberships.listForUsers({ projectId, userIds: users.map((user) => user.id) }),
      storage.invitations.listLatestByEmails({
        projectId,
        emails: users.filter((user) => !user.joinedAt).map((user) => user.email),
      }),
    ])

    const membershipsByUser = new Map<string, GroupMembershipRecord[]>()
    for (const membership of memberships) {
      const held = membershipsByUser.get(membership.userId)
      if (held) held.push(membership)
      else membershipsByUser.set(membership.userId, [membership])
    }
    const invitedGroupIds = new Map(
      invitations.map((invitation) => [invitation.email, invitation.groupIds])
    )

    return users.map((user) => {
      const { groupIds, managedGroupIds } = memberGroups(membershipsByUser.get(user.id) ?? [])
      const invited = user.joinedAt ? undefined : invitedGroupIds.get(user.email)
      const placingGroupIds = invited ? [...new Set([...groupIds, ...invited])] : groupIds
      return { user, groupIds, managedGroupIds, placingGroupIds }
    })
  }

  private resolveMemberGroupIds(input: readonly string[]): readonly string[] {
    const groupIds = [...new Set(input.map((groupId) => assertNonEmpty(groupId, "Group id")))]
    for (const groupId of groupIds) {
      if (!this.security.getGroupById(groupId)) {
        throw new AuthRuntimeError(
          "invalid_auth_input",
          `[Sixb] Unknown group '${groupId}'. Add it to 'security/groups/' or pass it to createSixb({ groups }).`
        )
      }
    }
    return groupIds
  }

  async invite(
    caller: AuthenticatedUserRequestSession,
    input: InviteUserInput,
    destination: InvitationDestination
  ): Promise<InviteUserResult> {
    const authStorage = this.requireAuthStorage()
    const now = new Date()
    const groupIds = this.resolveInviteGroupIds(input)
    this.assertCanManageInvitationGroups(caller.groupIds, groupIds)

    const strategy = this.getStrategy()
    if (!isInvitationDeliveryAuthStrategy(strategy)) {
      throw new AuthRuntimeError(
        "invalid_auth_config",
        "[Sixb] The active auth strategy does not support invitations."
      )
    }

    await this.assertCanInviteRecipient(strategy, authStorage, input.email, now)

    const invitation = await authStorage.invitations.createOrUpdateActive({
      id: `inv_${randomUUID()}`,
      projectId: this.projectId,
      email: input.email,
      groupIds,
      createdByPrincipal: caller.principal,
      createdBySessionId: callerSessionId(caller),
      createdAt: now,
      updatedAt: now,
      expiresAt: resolveInvitationExpiresAt(input.expiresAt, now),
    })

    let delivery: InviteDeliveryResult
    try {
      delivery = await strategy.deliverInvitation({
        projectId: this.projectId,
        authStorage,
        invitation,
        returnTo: destination.returnTo,
        requestOrigin: destination.requestOrigin,
        revealLink: input.revealLink,
        now,
      })
    } catch (error) {
      await this.revokeInvitationAfterDeliveryFailure(authStorage, invitation, now)
      throw error
    }

    // The runtime owns the disclosure boundary even for third-party strategies. A strategy that
    // accidentally returns a link must not expose it unless the caller opted in explicitly.
    delivery = {
      status: delivery.status,
      ...(input.revealLink && delivery.link ? { link: delivery.link } : {}),
    }

    if (delivery.status !== "sent" && delivery.status !== "not_supported") {
      await this.revokeInvitationAfterDeliveryFailure(authStorage, invitation, now)
      throw this.createInvitationDeliveryError(delivery.status)
    }

    // Once the message is on its way: someone it never reached was not invited. Someone who is
    // already a member, or who just signed in with it, stays as they are.
    await this.writeMember(
      (auth) =>
        auth.users.addPending({
          id: newUserId(),
          projectId: this.projectId,
          email: invitation.email,
        }),
      () => invitedEvents(caller, invitation)
    )

    return { invitation, delivery }
  }

  async listInvitations(
    caller: AuthenticatedUserRequestSession,
    input: ListInvitationsInput = {}
  ): Promise<ListInvitationsResult> {
    const authStorage = this.requireAuthStorage()
    const { limit, offset } = normalizePagination(input)
    const result = await authStorage.invitations.list({
      projectId: this.projectId,
      email: input.email,
      statuses: input.statuses,
      order: input.order,
    })
    const scope = this.resolveMembershipPolicyScopeForUser(caller.groupIds)
    const manageable = result.invitations.filter((invitation) =>
      canPerformMembershipOperation(scope, "invite", invitation.groupIds)
    )
    const page = paginate(manageable, { limit, offset })

    return {
      invitations: page.page,
      hasMore: page.hasMore,
      total: page.total,
    }
  }

  async revokeInvitation(
    caller: AuthenticatedUserRequestSession,
    input: RevokeInvitationInput
  ): Promise<RevokeInvitationResult> {
    const authStorage = this.requireAuthStorage()
    const invitationId = assertNonEmpty(input.invitationId, "Invitation id")
    const invitation = await authStorage.invitations.getById({
      projectId: this.projectId,
      id: invitationId,
    })

    if (!invitation) {
      throw new AuthStorageError(
        "missing_invitation",
        `[Sixb] Invitation '${invitationId}' not found for project '${this.projectId}'.`
      )
    }

    this.assertCanManageInvitationGroups(caller.groupIds, invitation.groupIds)

    if (invitation.status !== "pending") {
      throw new AuthRuntimeError(
        "invalid_auth_input",
        `[Sixb] Invitation '${invitationId}' is already ${invitation.status} and cannot be revoked.`
      )
    }

    return {
      invitation: await authStorage.invitations.revoke({
        projectId: this.projectId,
        id: invitation.id,
        revokedAt: new Date(),
      }),
    }
  }

  /** Changes a member, and logs what tells of it: the two go together or not. */
  private writeMember<T>(
    write: (auth: AuthStorage) => Promise<T>,
    events: (written: T) => readonly EventDraft[]
  ): Promise<T> {
    return writeWithEvents(
      { projectId: this.projectId, storage: this.storage },
      (tx) => {
        if (!tx.auth) throw new Error("[Sixb] Auth storage is not configured.")
        return write(tx.auth)
      },
      events
    )
  }

  private signInStorage(): AuthStorage {
    const { projectId, storage, profileOf } = this
    const providerAttributes = (claims: Readonly<Record<string, unknown>>) =>
      this.providerAttributes(claims, (reason) => {
        console.warn(`${reason} The sign-in went on without it.`)
      })

    return signInAuthStorage(
      { projectId, storage, providerAttributes, profileOf },
      this.requireAuthStorage()
    )
  }

  private requireAuthStorage() {
    if (!this.storage.auth) {
      throw new AuthRuntimeError(
        "auth_storage_missing",
        "[Sixb] Auth is enabled but storage.auth is not configured."
      )
    }

    return this.storage.auth
  }

  private resolveInviteGroupIds(input: InviteUserInput): readonly string[] {
    if (input.groups && input.groupIds) {
      throw new AuthRuntimeError(
        "invalid_auth_input",
        "[Sixb] Invitation input cannot provide both groups and groupIds."
      )
    }

    const rawGroupIds =
      input.groupIds ?? input.groups?.map((group) => assertNonEmpty(group.id, "Group id")) ?? []
    const groupIds = [...new Set(rawGroupIds.map((groupId) => assertNonEmpty(groupId, "Group id")))]

    for (const groupId of groupIds) {
      if (!this.security.getGroupById(groupId)) {
        throw new AuthRuntimeError(
          "invalid_auth_input",
          `[Sixb] Unknown invitation group '${groupId}'. Add it to 'security/groups/' or pass it to createSixb({ groups }).`
        )
      }
    }

    return groupIds
  }

  private resolveMembershipPolicyScopeForUser(callerGroupIds: readonly string[]) {
    return resolveMembershipPolicyScope({
      membershipPolicies: this.security.listMembershipPolicies(),
      callerGroupIds,
    })
  }

  private resolveCreateInvitationCapability(input: {
    readonly canInvite: boolean
  }): GetInvitationOptionsResult["capabilities"]["createInvitation"] {
    if (!isInvitationDeliveryAuthStrategy(this.getStrategy())) {
      return { state: "disabled", reason: "invitation_delivery_not_supported" }
    }

    if (!input.canInvite) {
      return { state: "disabled", reason: "missing_membership_policy" }
    }

    return { state: "enabled" }
  }

  private async assertCanInviteRecipient(
    strategy: InvitationDeliveryAuthStrategy,
    authStorage: AuthStorage,
    email: string,
    now: Date
  ): Promise<void> {
    if (!strategy.validateInvitationRecipient) {
      return
    }

    const result = await strategy.validateInvitationRecipient({
      projectId: this.projectId,
      authStorage,
      email,
      now,
    })

    if (result.status === "allowed") {
      return
    }

    throw createInvitationRecipientError(result.status, result.email ?? email)
  }

  private async revokeInvitationAfterDeliveryFailure(
    authStorage: AuthStorage,
    invitation: InvitationRecord,
    failedAt: Date
  ): Promise<void> {
    await authStorage.invitations.revoke({
      projectId: this.projectId,
      id: invitation.id,
      revokedAt: failedAt,
    })
  }

  private createInvitationDeliveryError(
    status: Exclude<InviteDeliveryStatus, "sent" | "not_supported">
  ) {
    if (status === "rate_limited") {
      return new AuthRuntimeError(
        "rate_limited",
        "[Sixb] Invitation delivery is rate limited. Try again later."
      )
    }

    return new AuthRuntimeError(
      "invalid_auth_input",
      "[Sixb] Invitation delivery was skipped by the active auth strategy."
    )
  }

  private assertCanManageServiceAccountGroups(
    callerGroupIds: readonly string[],
    groupIds: readonly string[]
  ): void {
    const scope = this.resolveMembershipPolicyScopeForUser(callerGroupIds)

    if (canPerformMembershipOperation(scope, "serviceAccounts", groupIds)) {
      return
    }

    if (scope.operations.serviceAccounts.policyIds.length === 0) {
      throw missingServiceAccountsPolicyError()
    }

    const missing = missingMembershipGroupIds(scope, "serviceAccounts", groupIds)
    throw new AuthRuntimeError(
      "authorization_denied",
      `[Sixb] The current user is not allowed to place service accounts in group(s): ${missing.join(", ")}.`
    )
  }

  private assertCanManageInvitationGroups(
    callerGroupIds: readonly string[],
    groupIds: readonly string[]
  ): void {
    const scope = this.resolveMembershipPolicyScopeForUser(callerGroupIds)

    if (canPerformMembershipOperation(scope, "invite", groupIds)) {
      return
    }

    if (groupIds.length === 0) {
      throw new AuthRuntimeError(
        "authorization_denied",
        "[Sixb] The current user is not allowed to create or manage invitations without groups."
      )
    }

    const missing = missingMembershipGroupIds(scope, "invite", groupIds)
    throw new AuthRuntimeError(
      "authorization_denied",
      `[Sixb] The current user is not allowed to create or manage invitations for group(s): ${missing.join(", ")}.`
    )
  }
}

function newUserId(): string {
  return `usr_${randomUUID()}`
}

interface MemberWithGroups {
  readonly user: UserRecord
  readonly groupIds: readonly string[]
  readonly managedGroupIds: readonly string[]
  /** The groups that decide who manages them. */
  readonly placingGroupIds: readonly string[]
}

function memberGroups(memberships: readonly GroupMembershipRecord[]): {
  readonly groupIds: readonly string[]
  readonly managedGroupIds: readonly string[]
} {
  return {
    groupIds: memberships.map((membership) => membership.groupId),
    managedGroupIds: memberships
      .filter((membership) => membership.source === "directory")
      .map((membership) => membership.groupId),
  }
}

/** The interactive session a caller authenticated with, when it used one. */
function callerSessionId(caller: AuthenticatedRequestAuthSession): string | undefined {
  return caller.credentialSource === "session" ? caller.session.id : undefined
}

// Access tokens are created only by a signed-in person, never by another access token. A token
// minting one could hand out more groups or a later expiry than it carries, and what it minted
// would outlive its own revocation.
function assertSessionCaller(caller: AuthenticatedUserRequestSession): void {
  if (caller.credentialSource !== "session") {
    throw new AuthRuntimeError(
      "authorization_denied",
      "[Sixb] Access tokens can only be created from a signed-in session, not with another access token."
    )
  }
}

function constrainTokenGroupIds(
  principalGroupIds: readonly string[],
  accessToken: AccessTokenRecord
): readonly string[] {
  if (accessToken.groupIds === undefined) {
    return principalGroupIds
  }

  const allowed = new Set(accessToken.groupIds)
  return principalGroupIds.filter((groupId) => allowed.has(groupId))
}

function missingServiceAccountsPolicyError(): AuthRuntimeError {
  return new AuthRuntimeError(
    "authorization_denied",
    "[Sixb] Managing service accounts needs a membership policy with the 'serviceAccounts' operation."
  )
}

function missingAccessTokenError(tokenId: string, projectId: string): AuthStorageError {
  return new AuthStorageError(
    "missing_access_token",
    `[Sixb] Access token '${tokenId}' not found for project '${projectId}'.`
  )
}

/**
 * Restrict the groups requested for a credential to a set the caller is allowed
 * to grant. Returns undefined when no groups were requested (an unconstrained
 * credential) and throws when a requested group falls outside the allowed set.
 */
function constrainRequestedGroupIds(
  input: readonly string[] | undefined,
  allowedGroupIds: readonly string[],
  options: { readonly subject: string }
): readonly string[] | undefined {
  const groupIds = normalizeRequestedGroupIds(input)
  if (!groupIds) {
    return undefined
  }

  const allowed = new Set(allowedGroupIds)
  for (const groupId of groupIds) {
    if (!allowed.has(groupId)) {
      throw new AuthRuntimeError(
        "authorization_denied",
        `[Sixb] Group '${groupId}' cannot be assigned to this ${options.subject}.`
      )
    }
  }

  return groupIds
}

function normalizeRequestedGroupIds(
  input: readonly string[] | undefined
): readonly string[] | null {
  if (input === undefined) {
    return null
  }

  const groupIds: string[] = []
  for (const raw of input) {
    const groupId = raw.trim()
    if (!groupId) {
      throw new AuthRuntimeError(
        "invalid_auth_input",
        "[Sixb] Group ids cannot be empty when creating auth credentials."
      )
    }
    if (!groupIds.includes(groupId)) {
      groupIds.push(groupId)
    }
  }

  return groupIds
}

function createInvitationRecipientError(
  status: Exclude<InvitationRecipientStatus, "allowed">,
  email: string
): AuthRuntimeError {
  if (status === "rate_limited") {
    return new AuthRuntimeError(
      "rate_limited",
      "[Sixb] Invitation delivery is rate limited. Try again later."
    )
  }

  if (status === "invalid_email") {
    return new AuthRuntimeError("invalid_auth_input", "[Sixb] Invitation email is invalid.")
  }

  if (status === "disallowed_domain") {
    return new AuthRuntimeError(
      "invalid_auth_input",
      `[Sixb] Invitation email '${email}' is not allowed by the active auth strategy.`
    )
  }

  return new AuthRuntimeError(
    "invalid_auth_input",
    `[Sixb] Invitation email '${email}' belongs to a suspended user.`
  )
}

/**
 * The public shape of a resolved membership policy scope.
 *
 * `holds` answers "does any policy grant this at all", which is what a UI needs to enable a control;
 * `covers` answers the scoped question for one member. Neither is the authorization decision — the
 * runtime methods add rules on top, which is why the third is named for coverage and not for permission.
 */
function membershipCapabilities(scope: MembershipPolicyScope): MembershipCapabilities {
  return {
    holds: {
      invite: scope.operations.invite.policyIds.length > 0,
      editProfiles: scope.operations.editProfiles.policyIds.length > 0,
      assignGroups: scope.operations.assignGroups.policyIds.length > 0,
      suspend: scope.operations.suspend.policyIds.length > 0,
      serviceAccounts: scope.operations.serviceAccounts.policyIds.length > 0,
    },
    assignableGroupIds: [...scope.operations.assignGroups.groupIds],
    covers: (operation, memberGroups) =>
      canPerformMembershipOperation(scope, operation, groupIdsOf(memberGroups)),
  }
}

/**
 * Normalize the two ways a caller can name a group.
 *
 * Ids come from sessions and stored memberships, definitions come from code. Every entry point that
 * takes `GroupReference` funnels through here, so nothing downstream ever sees a definition where an
 * id belongs.
 */
function groupIdsOf(groups: readonly GroupReference[]): readonly string[] {
  return groups.map((group) => (typeof group === "string" ? group : group.id))
}

/**
 * A branch's members are production's people, so a branch emails none of them: an invitation or a
 * sign-in link is refused before the strategy sends it. Everything else is the strategy's own.
 */
function withoutEmails(strategy: AuthStrategy, branch: SixbBranch): AuthStrategy {
  const refused: Readonly<Record<PropertyKey, unknown>> = {
    deliverInvitation: async (): Promise<never> => {
      throw branchRefusals.email(branch, "invitation")
    },
    requestMagicLink: async (): Promise<never> => {
      throw branchRefusals.email(branch, "sign-in link")
    },
  }

  return new Proxy(strategy, {
    get(target, property) {
      if (Object.hasOwn(refused, property) && typeof Reflect.get(target, property) === "function") {
        return refused[property]
      }

      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
