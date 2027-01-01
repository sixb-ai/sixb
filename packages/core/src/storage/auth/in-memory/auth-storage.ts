import { AuthStorageError } from "../errors"
import type {
  ApplyDirectoryVerdictInput,
  AuthStorage,
  CompleteDeviceAuthorizationInput,
  CompleteDeviceAuthorizationResult,
  CompleteMagicLinkSignInInput,
  CompleteOidcSignInInput,
  CompleteSignInResult,
  GroupMembershipRecord,
  GroupMembershipSource,
  InvitationRecord,
  SessionRecord,
  SuspendUserAndRevokeSessionsInput,
  UpdateAuthUserResult,
  UserIdentityRecord,
  UserRecord,
} from "../types"
import {
  applyUserAttributeChanges,
  changedUserProfile,
  type UserProfileChanges,
} from "../user-profile"
import { InMemoryAuthAccessTokenStore } from "./access-tokens"
import { InMemoryAuthDeviceAuthorizationStore } from "./device-authorizations"
import { InMemoryAuthGroupMembershipStore } from "./group-memberships"
import { InMemoryAuthUserIdentityStore } from "./identities"
import { InMemoryAuthInvitationStore } from "./invitations"
import { InMemoryAuthMagicLinkStore } from "./magic-links"
import { InMemoryAuthOidcAuthorizationAttemptStore } from "./oidc-attempts"
import { InMemoryAuthServiceAccountGroupMembershipStore } from "./service-account-group-memberships"
import { InMemoryAuthServiceAccountStore } from "./service-accounts"
import { InMemoryAuthSessionStore } from "./sessions"
import type { AuthStorageState } from "./shared"
import {
  assertNonEmpty,
  cloneDate,
  cloneRecord,
  consumeMagicLinkRecord,
  consumeOidcAttemptRecord,
  createAuthStorageState,
  createSessionRecord,
  deviceAuthorizationKey,
  getActiveInvitationByEmail,
  getUserByEmail,
  identityKey,
  invitationKey,
  magicLinkKey,
  normalizeClaims,
  normalizeEmail,
  normalizeGroupIds,
  oidcAttemptKey,
  removeGroupMembershipRecord,
  revokeActiveSessionsForUser,
  upsertGroupMembershipRecord,
  userKey,
  validateCompleteSessionInput,
  withUserStatus,
} from "./shared"
import { InMemoryAuthUserStore } from "./users"

export class InMemoryAuthStorage implements AuthStorage {
  private readonly state: AuthStorageState = createAuthStorageState()

  readonly users = new InMemoryAuthUserStore(this.state)
  readonly identities = new InMemoryAuthUserIdentityStore(this.state)
  readonly serviceAccounts = new InMemoryAuthServiceAccountStore(this.state)
  readonly serviceAccountGroupMemberships = new InMemoryAuthServiceAccountGroupMembershipStore(
    this.state
  )
  readonly sessions = new InMemoryAuthSessionStore(this.state)
  readonly accessTokens = new InMemoryAuthAccessTokenStore(this.state)
  readonly invitations = new InMemoryAuthInvitationStore(this.state)
  readonly groupMemberships = new InMemoryAuthGroupMembershipStore(this.state)
  readonly magicLinks = new InMemoryAuthMagicLinkStore(this.state)
  readonly oidcAuthorizationAttempts = new InMemoryAuthOidcAuthorizationAttemptStore(this.state)
  readonly deviceAuthorizations = new InMemoryAuthDeviceAuthorizationStore(this.state)

  snapshot(): InMemoryAuthStorageSnapshot {
    return {
      users: structuredClone(this.state.users),
      identities: structuredClone(this.state.identities),
      serviceAccounts: structuredClone(this.state.serviceAccounts),
      serviceAccountGroupMemberships: structuredClone(this.state.serviceAccountGroupMemberships),
      sessions: structuredClone(this.state.sessions),
      accessTokens: structuredClone(this.state.accessTokens),
      invitations: structuredClone(this.state.invitations),
      groupMemberships: structuredClone(this.state.groupMemberships),
      magicLinks: structuredClone(this.state.magicLinks),
      oidcAuthorizationAttempts: structuredClone(this.state.oidcAuthorizationAttempts),
      deviceAuthorizations: structuredClone(this.state.deviceAuthorizations),
    }
  }

  restore(snapshot: InMemoryAuthStorageSnapshot): void {
    restoreMap(this.state.users, snapshot.users)
    restoreMap(this.state.identities, snapshot.identities)
    restoreMap(this.state.serviceAccounts, snapshot.serviceAccounts)
    restoreMap(this.state.serviceAccountGroupMemberships, snapshot.serviceAccountGroupMemberships)
    restoreMap(this.state.sessions, snapshot.sessions)
    restoreMap(this.state.accessTokens, snapshot.accessTokens)
    restoreMap(this.state.invitations, snapshot.invitations)
    restoreMap(this.state.groupMemberships, snapshot.groupMemberships)
    restoreMap(this.state.magicLinks, snapshot.magicLinks)
    restoreMap(this.state.oidcAuthorizationAttempts, snapshot.oidcAuthorizationAttempts)
    restoreMap(this.state.deviceAuthorizations, snapshot.deviceAuthorizations)
  }

  async completeDeviceAuthorization(
    input: CompleteDeviceAuthorizationInput
  ): Promise<CompleteDeviceAuthorizationResult> {
    const key = deviceAuthorizationKey(input.projectId, input.id)
    const authorization = this.state.deviceAuthorizations.get(key)
    if (!authorization) {
      throw new AuthStorageError(
        "missing_device_authorization",
        `[Sixb] Device authorization '${input.id}' not found for project '${input.projectId}'.`
      )
    }
    if (authorization.deviceCodeHash !== input.deviceCodeHash) {
      throw new AuthStorageError(
        "invalid_device_authorization",
        "[Sixb] Invalid device authorization."
      )
    }
    if (authorization.status === "pending") {
      throw new AuthStorageError(
        "pending_device_authorization",
        "[Sixb] Device authorization is pending."
      )
    }
    if (authorization.status === "denied") {
      throw new AuthStorageError(
        "device_authorization_denied",
        "[Sixb] Device authorization was denied."
      )
    }
    if (
      authorization.status !== "approved" ||
      !authorization.approvedUserId ||
      !authorization.approvedSessionId ||
      authorization.expiresAt <= input.completedAt
    ) {
      throw new AuthStorageError(
        "invalid_device_authorization",
        "[Sixb] Device authorization is invalid."
      )
    }
    if (
      input.session.projectId !== input.projectId ||
      input.session.userId !== authorization.approvedUserId
    ) {
      throw new AuthStorageError(
        "invalid_device_authorization",
        "[Sixb] Device session is invalid."
      )
    }
    const session = createSessionRecord(this.state, input.session)
    const consumed = {
      ...authorization,
      status: "consumed" as const,
      consumedAt: new Date(input.completedAt),
    }
    this.state.deviceAuthorizations.set(key, cloneRecord(consumed))
    return { authorization: cloneRecord(consumed), session: cloneRecord(session) }
  }

  async completeMagicLinkSignIn(
    input: CompleteMagicLinkSignInInput
  ): Promise<CompleteSignInResult> {
    const projectId = assertNonEmpty(input.projectId, "Project id")
    const completedAt = cloneDate(input.completedAt)
    const magicLink = this.state.magicLinks.get(magicLinkKey(projectId, input.magicLinkId))

    if (!magicLink) {
      throw new AuthStorageError(
        "missing_magic_link",
        `[Sixb] Magic link '${input.magicLinkId}' not found for project '${projectId}'.`
      )
    }

    if (magicLink.tokenHash !== input.tokenHash || magicLink.consumedAt || magicLink.revokedAt) {
      throw new AuthStorageError(
        "invalid_magic_link",
        `[Sixb] Magic link '${input.magicLinkId}' is not valid for project '${projectId}'.`
      )
    }

    if (magicLink.expiresAt <= completedAt) {
      throw new AuthStorageError(
        "expired_magic_link",
        `[Sixb] Magic link '${input.magicLinkId}' is expired for project '${projectId}'.`
      )
    }

    const existingUser = getUserByEmail(this.state, projectId, magicLink.email)
    const activeInvitation = getActiveInvitationByEmail(
      this.state,
      projectId,
      magicLink.email,
      completedAt
    )
    const shouldCreateUser = !existingUser
    const isFirstSignIn = !existingUser?.joinedAt
    const manualGroupIds = normalizeGroupIds(input.manualGroupIds)

    if (existingUser?.status === "suspended") {
      consumeMagicLinkRecord(this.state, {
        projectId,
        id: input.magicLinkId,
        tokenHash: input.tokenHash,
        consumedAt: completedAt,
      })
      throw new AuthStorageError(
        "suspended_user",
        `[Sixb] User '${existingUser.id}' is suspended for project '${projectId}'.`
      )
    }

    if (isFirstSignIn && !activeInvitation && !input.allowUserCreationWithoutInvitation) {
      consumeMagicLinkRecord(this.state, {
        projectId,
        id: input.magicLinkId,
        tokenHash: input.tokenHash,
        consumedAt: completedAt,
      })
      throw new AuthStorageError(
        "user_creation_not_allowed",
        `[Sixb] Magic link '${input.magicLinkId}' cannot create a user for project '${projectId}'.`
      )
    }

    validateCompleteSessionInput(this.state, projectId, input.session)

    let newUserId: string | undefined
    if (shouldCreateUser) {
      newUserId = assertNonEmpty(input.newUserId, "User id")
      if (this.state.users.has(userKey(projectId, newUserId))) {
        throw new AuthStorageError(
          "duplicate_user",
          `[Sixb] User '${newUserId}' already exists for project '${projectId}'.`
        )
      }
    }

    consumeMagicLinkRecord(this.state, {
      projectId,
      id: input.magicLinkId,
      tokenHash: input.tokenHash,
      consumedAt: completedAt,
    })

    const previousUser = existingUser ? cloneRecord(existingUser) : null
    let user = existingUser
    if (!user) {
      user = {
        id: newUserId ?? assertNonEmpty(input.newUserId, "User id"),
        projectId,
        email: magicLink.email,
        displayName: input.newUserDisplayName,
        avatarUrl: input.newUserAvatarUrl,
        attributes: {},
        status: "active",
        joinedAt: completedAt,
        createdAt: completedAt,
        updatedAt: completedAt,
      }
      this.state.users.set(userKey(projectId, user.id), cloneRecord(user))
    } else if (isFirstSignIn) {
      user = this.recordSignIn(
        user,
        {
          displayName: user.displayName ?? input.newUserDisplayName,
          avatarUrl: user.avatarUrl ?? input.newUserAvatarUrl,
        },
        completedAt
      )
    }

    const invitation = this.acceptInvitationAndApplyGroups({
      activeInvitation,
      completedAt,
      projectId,
      user,
    })
    const memberships = this.applyGroups({
      completedAt,
      source: "manual",
      groupIds: manualGroupIds,
      projectId,
      userId: user.id,
      existing: invitation.memberships,
    })

    const session = this.createSignInSession({
      projectId,
      strategyId: magicLink.strategyId,
      session: input.session,
      userId: user.id,
    })

    return {
      user: cloneRecord(user),
      session: cloneRecord(session),
      invitation: invitation.invitation ? cloneRecord(invitation.invitation) : undefined,
      groupMemberships: memberships.map(cloneRecord),
      previousUser,
    }
  }

  async completeOidcSignIn(input: CompleteOidcSignInInput): Promise<CompleteSignInResult> {
    const projectId = assertNonEmpty(input.projectId, "Project id")
    const completedAt = cloneDate(input.completedAt)
    const attempt = this.state.oidcAuthorizationAttempts.get(
      oidcAttemptKey(projectId, input.oidcAuthorizationAttemptId)
    )

    if (!attempt) {
      throw new AuthStorageError(
        "missing_oidc_attempt",
        `[Sixb] OIDC authorization attempt '${input.oidcAuthorizationAttemptId}' not found for project '${projectId}'.`
      )
    }

    if (attempt.stateHash !== input.stateHash || attempt.consumedAt) {
      throw new AuthStorageError(
        "invalid_oidc_attempt",
        `[Sixb] OIDC authorization attempt '${input.oidcAuthorizationAttemptId}' is not valid for project '${projectId}'.`
      )
    }

    if (attempt.expiresAt <= completedAt) {
      throw new AuthStorageError(
        "expired_oidc_attempt",
        `[Sixb] OIDC authorization attempt '${input.oidcAuthorizationAttemptId}' is expired for project '${projectId}'.`
      )
    }

    const subject = assertNonEmpty(input.subject, "Subject")
    const email = normalizeEmail(input.email)
    const claims = normalizeClaims(input.claims)
    const identity = this.state.identities.get(identityKey(projectId, attempt.strategyId, subject))
    const activeInvitation = identity
      ? null
      : getActiveInvitationByEmail(this.state, projectId, email, completedAt)
    let user = identity
      ? (this.state.users.get(userKey(projectId, identity.userId)) ?? null)
      : getUserByEmail(this.state, projectId, email)
    const shouldCreateUser = !identity && !user
    const isFirstSignIn = !user?.joinedAt
    const manualGroupIds = normalizeGroupIds(input.manualGroupIds)

    if (identity && !user) {
      this.consumeOidcAttempt(input, completedAt, projectId)
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${identity.userId}' not found for linked OIDC identity.`
      )
    }

    if (user?.status === "suspended") {
      this.consumeOidcAttempt(input, completedAt, projectId)
      throw new AuthStorageError(
        "suspended_user",
        `[Sixb] User '${user.id}' is suspended for project '${projectId}'.`
      )
    }

    if (isFirstSignIn && !activeInvitation && !input.allowUserCreationWithoutInvitation) {
      this.consumeOidcAttempt(input, completedAt, projectId)
      throw new AuthStorageError(
        "user_creation_not_allowed",
        `[Sixb] OIDC authorization attempt '${input.oidcAuthorizationAttemptId}' cannot create a user for project '${projectId}'.`
      )
    }

    validateCompleteSessionInput(this.state, projectId, input.session)

    let newUserId: string | undefined
    if (shouldCreateUser) {
      newUserId = assertNonEmpty(input.newUserId, "User id")
      if (this.state.users.has(userKey(projectId, newUserId))) {
        throw new AuthStorageError(
          "duplicate_user",
          `[Sixb] User '${newUserId}' already exists for project '${projectId}'.`
        )
      }
    }

    this.consumeOidcAttempt(input, completedAt, projectId)

    const previousUser = user ? cloneRecord(user) : null
    if (!user) {
      user = {
        id: newUserId ?? assertNonEmpty(input.newUserId, "User id"),
        projectId,
        email,
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
        attributes: applyUserAttributeChanges({}, input.attributes),
        status: "active",
        joinedAt: completedAt,
        createdAt: completedAt,
        updatedAt: completedAt,
      }
      this.state.users.set(userKey(projectId, user.id), cloneRecord(user))
    } else {
      const { displayName, avatarUrl, attributes } = input
      user = this.recordSignIn(user, { displayName, avatarUrl, attributes }, completedAt)
    }

    const invitation = this.acceptInvitationAndApplyGroups({
      activeInvitation,
      completedAt,
      projectId,
      user,
    })
    const memberships = this.syncDirectoryGroups({
      completedAt,
      groupIds: input.directoryGroupIds,
      projectId,
      userId: user.id,
      existing: this.applyGroups({
        completedAt,
        source: "manual",
        groupIds: manualGroupIds,
        projectId,
        userId: user.id,
        existing: invitation.memberships,
      }),
    })

    const nextIdentity: UserIdentityRecord = {
      projectId,
      strategyId: attempt.strategyId,
      subject,
      userId: user.id,
      claims,
      createdAt: identity?.createdAt ?? completedAt,
      updatedAt: completedAt,
    }
    this.state.identities.set(
      identityKey(projectId, attempt.strategyId, subject),
      cloneRecord(nextIdentity)
    )

    const session = this.createSignInSession({
      projectId,
      strategyId: attempt.strategyId,
      session: input.session,
      userId: user.id,
    })

    return {
      user: cloneRecord(user),
      session: cloneRecord(session),
      identity: cloneRecord(nextIdentity),
      invitation: invitation.invitation ? cloneRecord(invitation.invitation) : undefined,
      groupMemberships: memberships.map(cloneRecord),
      previousUser,
    }
  }

  async suspendUserAndRevokeSessions(
    input: SuspendUserAndRevokeSessionsInput
  ): Promise<UpdateAuthUserResult> {
    const key = userKey(input.projectId, input.userId)
    const existing = this.state.users.get(key)

    if (!existing) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${input.userId}' not found for project '${input.projectId}'.`
      )
    }

    const next = withUserStatus(existing, "suspended", "manual", input.suspendedAt)
    this.state.users.set(key, cloneRecord(next))
    revokeActiveSessionsForUser(this.state, input.projectId, input.userId, input.suspendedAt)

    return { user: cloneRecord(next), previousUser: cloneRecord(existing) }
  }

  async applyDirectoryVerdict(input: ApplyDirectoryVerdictInput): Promise<UpdateAuthUserResult> {
    const key = userKey(input.projectId, input.userId)
    const existing = this.state.users.get(key)
    if (!existing) {
      throw new AuthStorageError(
        "missing_user",
        `[Sixb] User '${input.userId}' not found for project '${input.projectId}'.`
      )
    }

    const previousUser = cloneRecord(existing)
    // Only the directory lifts its own suspensions; anyone else's stands.
    if (existing.status === "suspended" && existing.suspensionSource !== "directory") {
      return { user: previousUser, previousUser }
    }

    if (input.verdict.status === "inactive") {
      if (existing.status === "suspended") return { user: previousUser, previousUser }
      const next = withUserStatus(existing, "suspended", "directory", input.appliedAt)
      this.state.users.set(key, cloneRecord(next))
      revokeActiveSessionsForUser(this.state, input.projectId, input.userId, input.appliedAt)
      return { user: cloneRecord(next), previousUser }
    }

    let user = existing
    if (existing.status === "suspended") {
      user = withUserStatus(existing, "active", "directory", input.appliedAt)
      this.state.users.set(key, cloneRecord(user))
    }
    this.syncDirectoryGroups({
      completedAt: input.appliedAt,
      groupIds: input.verdict.groupIds,
      projectId: input.projectId,
      userId: input.userId,
      existing: [],
    })
    return { user: cloneRecord(user), previousUser }
  }

  // What a sign-in leaves on a user who already exists: they joined, with the profile it supplies.
  // The identity provider owns the fields it sends, so every sign-in overwrites them.
  private recordSignIn(
    user: UserRecord,
    profile: Omit<UserProfileChanges, "signedInAt">,
    signedInAt: Date
  ): UserRecord {
    const changed = changedUserProfile(user, { ...profile, signedInAt: cloneDate(signedInAt) })
    if (!changed) return user

    const next: UserRecord = {
      ...user,
      ...changed,
      status: "active",
      updatedAt: cloneDate(signedInAt),
    }
    this.state.users.set(userKey(user.projectId, user.id), cloneRecord(next))
    return next
  }

  private acceptInvitationAndApplyGroups(input: {
    readonly activeInvitation: InvitationRecord | null
    readonly completedAt: Date
    readonly projectId: string
    readonly user: UserRecord
  }): {
    readonly invitation?: InvitationRecord
    readonly memberships: readonly GroupMembershipRecord[]
  } {
    if (!input.activeInvitation) {
      return { memberships: [] }
    }

    const invitation: InvitationRecord = {
      ...input.activeInvitation,
      status: "accepted",
      acceptedAt: input.completedAt,
      updatedAt: input.completedAt,
    }
    this.state.invitations.set(
      invitationKey(input.projectId, invitation.id),
      cloneRecord(invitation)
    )

    const memberships = input.activeInvitation.groupIds.map((groupId) =>
      upsertGroupMembershipRecord(this.state, {
        projectId: input.projectId,
        userId: input.user.id,
        groupId,
        source: "invitation",
        createdAt: input.completedAt,
      })
    )

    return { invitation, memberships }
  }

  private applyGroups(input: {
    readonly completedAt: Date
    readonly groupIds: readonly string[]
    readonly projectId: string
    readonly source: GroupMembershipSource
    readonly userId: string
    readonly existing: readonly GroupMembershipRecord[]
  }): readonly GroupMembershipRecord[] {
    const memberships = [...input.existing]
    for (const groupId of input.groupIds) {
      memberships.push(
        upsertGroupMembershipRecord(this.state, {
          projectId: input.projectId,
          userId: input.userId,
          groupId,
          source: input.source,
          createdAt: input.completedAt,
        })
      )
    }
    return memberships
  }
  // Directory memberships become exactly `groupIds`. A group the user already holds from another
  // source keeps that source, and memberships from other sources are never removed.
  private syncDirectoryGroups(input: {
    readonly completedAt: Date
    readonly groupIds?: readonly string[]
    readonly projectId: string
    readonly userId: string
    readonly existing: readonly GroupMembershipRecord[]
  }): readonly GroupMembershipRecord[] {
    if (!input.groupIds) {
      return input.existing
    }

    const groupIds = normalizeGroupIds(input.groupIds)
    const stale = [...this.state.groupMemberships.values()].filter(
      (membership) =>
        membership.projectId === input.projectId &&
        membership.userId === input.userId &&
        membership.source === "directory" &&
        !groupIds.includes(membership.groupId)
    )
    for (const membership of stale) {
      removeGroupMembershipRecord(this.state, membership)
    }

    return this.applyGroups({ ...input, groupIds, source: "directory" })
  }

  private createSignInSession(input: {
    readonly projectId: string
    readonly strategyId: string
    readonly session: CompleteMagicLinkSignInInput["session"]
    readonly userId: string
  }): SessionRecord {
    return createSessionRecord(this.state, {
      id: input.session.id,
      projectId: input.projectId,
      userId: input.userId,
      strategyId: input.strategyId,
      tokenHash: input.session.tokenHash,
      createdAt: input.session.createdAt,
      expiresAt: input.session.expiresAt,
      absoluteExpiresAt: input.session.absoluteExpiresAt,
      userAgent: input.session.userAgent,
      ipAddress: input.session.ipAddress,
    })
  }

  private consumeOidcAttempt(
    input: CompleteOidcSignInInput,
    completedAt: Date,
    projectId: string
  ): void {
    consumeOidcAttemptRecord(this.state, {
      projectId,
      id: input.oidcAuthorizationAttemptId,
      stateHash: input.stateHash,
      consumedAt: completedAt,
    })
  }
}

export type InMemoryAuthStorageSnapshot = AuthStorageState

function restoreMap<TKey, TValue>(target: Map<TKey, TValue>, snapshot: Map<TKey, TValue>): void {
  target.clear()
  for (const [key, value] of structuredClone(snapshot)) {
    target.set(key, value)
  }
}
