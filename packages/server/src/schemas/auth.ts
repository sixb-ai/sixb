import { z } from "zod"

export const AuthInvitationStatusSchema = z.enum(["pending", "accepted", "revoked"])

export const AuthGroupOptionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
})

export const AuthInvitationSchema = z.object({
  id: z.string(),
  email: z.string(),
  groupIds: z.array(z.string()),
  status: AuthInvitationStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  acceptedAt: z.string().optional(),
  revokedAt: z.string().optional(),
})

export const AuthInvitationDeliverySchema = z.object({
  status: z.enum(["sent", "skipped", "rate_limited", "not_supported"]),
  link: z
    .object({
      url: z.string().url(),
      expiresAt: z.string().optional(),
    })
    .optional(),
})

export const AuthInvitationGroupOptionSchema = AuthGroupOptionSchema

export const AuthAccessTokenKindSchema = z.enum(["personal", "serviceAccount"])
export const AuthAccessTokenStatusSchema = z.enum(["active", "expired", "revoked"])
export const AuthServiceAccountStatusSchema = z.enum(["active", "suspended"])
export const AuthUserStatusSchema = z.enum(["pending", "active", "suspended"])

export const UserAttributeValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.object({ type: z.literal("user"), id: z.string() }),
])

/** A member as the directory shows them. */
export const UserProfileSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string().optional(),
  avatarUrl: z.string().optional(),
  status: AuthUserStatusSchema,
  /** Values of the project's user attributes, by id. One nobody filled in is absent. */
  attributes: z.record(UserAttributeValueSchema),
})

export const AuthAccessTokenSubjectSchema = z.object({
  type: z.enum(["user", "serviceAccount"]),
  id: z.string(),
})

export const AuthAccessTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: AuthAccessTokenKindSchema,
  status: AuthAccessTokenStatusSchema,
  subject: AuthAccessTokenSubjectSchema,
  subjectLabel: z.string().optional(),
  groupIds: z.array(z.string()).optional(),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
  lastUsedUserAgent: z.string().optional(),
  lastUsedIpAddress: z.string().optional(),
})

export const AuthServiceAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  status: AuthServiceAccountStatusSchema,
  groupIds: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const AuthMemberUserSchema = UserProfileSchema.extend({
  /** Their first sign-in; absent until then. */
  joinedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const AuthManagedMemberSchema = z.object({
  user: AuthMemberUserSchema,
  groupIds: z.array(z.string()),
  /** The groups among `groupIds` the identity provider manages; they sync at sign-in. */
  managedGroupIds: z.array(z.string()),
})

export const AuthMemberCapabilitiesSchema = z.object({
  editProfile: z.boolean(),
  /** Until they sign in, and only for a caller who manages every group. */
  changeEmail: z.boolean(),
  assignGroups: z.boolean(),
  suspend: z.boolean(),
  reactivate: z.boolean(),
})

export const AuthMemberSchema = AuthManagedMemberSchema.extend({
  /** The attributes the identity provider sets at sign-in, so they cannot be edited here. */
  managedAttributeIds: z.array(z.string()),
  capabilities: AuthMemberCapabilitiesSchema,
  lastActiveAt: z
    .string()
    .optional()
    .describe(
      "Their latest session's last request, or its sign-in; absent if they never signed in"
    ),
})

export const GetAuthAccessManagementOptionsResponseSchema = z.object({
  groups: z.array(AuthGroupOptionSchema),
})

export const ListAuthAccessTokensResponseSchema = z.object({
  accessTokens: z.array(AuthAccessTokenSchema),
})

export const CreateAuthPersonalAccessTokenBodySchema = z.object({
  name: z.string().trim().min(1),
  expiresAt: z.string().min(1),
  groupIds: z.array(z.string().min(1)).optional(),
})

export const CreateAuthPersonalAccessTokenResponseSchema = z.object({
  accessToken: AuthAccessTokenSchema,
  tokenValue: z.string(),
})

export const RevokeAuthAccessTokenParamsSchema = z.object({
  tokenId: z.string().min(1),
})

export const RevokeAuthAccessTokenResponseSchema = z.object({
  accessToken: AuthAccessTokenSchema,
})

export const ListAuthServiceAccountsResponseSchema = z.object({
  serviceAccounts: z.array(AuthServiceAccountSchema),
})

export const CreateAuthServiceAccountBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  groupIds: z.array(z.string().min(1)).optional(),
})

export const CreateAuthServiceAccountResponseSchema = z.object({
  serviceAccount: AuthServiceAccountSchema,
})

export const AuthServiceAccountParamsSchema = z.object({
  serviceAccountId: z.string().min(1),
})

export const DisableAuthServiceAccountResponseSchema = z.object({
  serviceAccount: AuthServiceAccountSchema,
})

export const ListAuthServiceAccountAccessTokensResponseSchema = z.object({
  accessTokens: z.array(AuthAccessTokenSchema),
})

export const CreateAuthServiceAccountAccessTokenBodySchema = z.object({
  name: z.string().trim().min(1),
  expiresAt: z.string().min(1),
  groupIds: z.array(z.string().min(1)).optional(),
})

export const CreateAuthServiceAccountAccessTokenResponseSchema = z.object({
  accessToken: AuthAccessTokenSchema,
  tokenValue: z.string(),
})

export const RevokeAuthServiceAccountAccessTokenParamsSchema =
  AuthServiceAccountParamsSchema.extend({
    tokenId: z.string().min(1),
  })

export const RevokeAuthServiceAccountAccessTokenResponseSchema = z.object({
  accessToken: AuthAccessTokenSchema,
})

export const AuthCreateInvitationCapabilitySchema = z.union([
  z.object({
    state: z.literal("enabled"),
  }),
  z.object({
    state: z.literal("disabled"),
    reason: z.enum(["missing_membership_policy", "invitation_delivery_not_supported"]),
  }),
])

export const GetAuthInvitationOptionsResponseSchema = z.object({
  groups: z.array(AuthInvitationGroupOptionSchema),
  canInviteWithoutGroups: z.boolean(),
  capabilities: z.object({
    createInvitation: AuthCreateInvitationCapabilitySchema,
  }),
})

export const UserAttributeDefinitionSchema = z.object({
  id: z.string(),
  schema: z.union([
    z.enum(["string", "integer", "double", "boolean", "userRef"]),
    z.object({
      type: z.literal("enum"),
      valueType: z.enum(["string", "integer"]),
      values: z.array(z.union([z.string(), z.number()])),
    }),
  ]),
  label: z.string().optional(),
  description: z.string().optional(),
})

export const GetAuthMembershipOptionsResponseSchema = z.object({
  groups: z.array(AuthGroupOptionSchema),
  serviceAccountGroups: z.array(AuthGroupOptionSchema),
  /** What the project declares about its members. */
  userAttributes: z.array(UserAttributeDefinitionSchema),
  capabilities: z.object({
    invite: z.boolean(),
    editProfiles: z.boolean(),
    assignGroups: z.boolean(),
    suspend: z.boolean(),
    serviceAccounts: z.boolean(),
  }),
})

export const ListAuthMembersQuerySchema = z.object({
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const ListAuthMembersResponseSchema = z.object({
  members: z.array(AuthMemberSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const AuthMemberParamsSchema = z.object({
  userId: z.string().min(1),
})

/** Omitted fields stay unchanged, and `null` clears one. Name and email: until they sign in. */
export const UpdateAuthMemberBodySchema = z
  .object({
    email: z.string().min(1).optional(),
    displayName: z.string().nullable().optional(),
    attributes: z.record(UserAttributeValueSchema.nullable()).optional(),
  })
  .strict()

export const UpdateAuthMemberResponseSchema = z.object({
  member: AuthManagedMemberSchema,
})

export const UpdateAuthMemberGroupsBodySchema = z.object({
  groupIds: z.array(z.string().min(1)),
})

export const UpdateAuthMemberGroupsResponseSchema = z.object({
  member: AuthManagedMemberSchema,
})

export const SuspendAuthMemberResponseSchema = z.object({
  member: AuthManagedMemberSchema,
})

export const ReactivateAuthMemberResponseSchema = z.object({
  member: AuthManagedMemberSchema,
})

export const CreateAuthInvitationBodySchema = z.object({
  email: z.string().min(1),
  groupIds: z.array(z.string().min(1)).optional(),
  expiresAt: z.string().optional(),
  returnTo: z.string().optional(),
  revealLink: z.boolean().optional(),
})

export const CreateAuthInvitationResponseSchema = z.object({
  invitation: AuthInvitationSchema,
  delivery: AuthInvitationDeliverySchema,
})

export const ListAuthInvitationsQuerySchema = z.object({
  email: z.string().optional(),
  status: AuthInvitationStatusSchema.optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const ListAuthInvitationsResponseSchema = z.object({
  invitations: z.array(AuthInvitationSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const RevokeAuthInvitationParamsSchema = z.object({
  invitationId: z.string().min(1),
})

export const RevokeAuthInvitationResponseSchema = z.object({
  invitation: AuthInvitationSchema,
})

export const AuthSessionResponseSchema = z.union([
  z.object({
    authenticated: z.literal(false),
    /**
     * False when the project runs without auth: every request is allowed and there is nothing to
     * sign in to. Browser shells read it instead of being told by the server that serves them.
     */
    authEnabled: z.boolean(),
    /**
     * On a branch, where nobody signs in but through whoever started it: how to get back in.
     * `onThisComputer` for one `sixb dev --branch` runs, which `sixb preview --local` signs into again;
     * else production's Console, at `productionUrl` when the deployment says where.
     */
    branch: z
      .object({
        name: z.string(),
        onThisComputer: z.boolean(),
        productionUrl: z.string().nullable(),
      })
      .optional(),
  }),
  z.object({
    authenticated: z.literal(true),
    /** Browser sessions only: send it back in `x-sixb-csrf` on mutations. */
    csrfToken: z.string().optional(),
    user: z.object({
      id: z.string(),
      email: z.string(),
      displayName: z.string().optional(),
      avatarUrl: z.string().optional(),
      groupIds: z.array(z.string()),
    }),
    /** The Console, and the Settings pages about the project, this person may open. */
    access: z.object({
      members: z
        .boolean()
        .describe("Members: a membership policy lets them invite, edit, assign groups or suspend"),
      serviceAccounts: z
        .boolean()
        .describe("Service accounts: a membership policy lets them manage them"),
      usage: z.boolean().describe("Usage: they hold can.observe(agent.usage)"),
      activity: z.boolean().describe("Activity: they hold can.observe(project.activity)"),
      console: z.boolean().describe("The Console: they hold can.observe(project.console)"),
      logs: z.boolean().describe("Console › Logs: they hold can.observe(project.logs)"),
      branches: z.boolean().describe("Branches: they hold can.manage(project.source)"),
    }),
    session: z.object({
      id: z.string(),
      expiresAt: z.string(),
    }),
  }),
])

export const AuthProfileFieldSchema = z.enum(["displayName", "avatarUrl"])

export const AuthProfileResponseSchema = z.object({
  profile: UserProfileSchema,
  /** Set by the identity provider at every sign-in, so they cannot be changed here. */
  managedFields: z.array(AuthProfileFieldSchema),
})

/** Omitted fields stay unchanged, and `null` or an empty string clears one. */
export const UpdateAuthProfileBodySchema = z
  .object({
    displayName: z.string().nullable().optional(),
    avatarUrl: z.string().nullable().optional(),
  })
  .strict()

export const AuthSignOutResponseSchema = z.object({
  success: z.boolean(),
})

export const CreateDeviceAuthorizationBodySchema = z.object({
  /** Shown to the approving user and on their sessions list, such as "sixb CLI on alex-mbp". */
  clientName: z.string().trim().min(1).max(100),
})

/** A native client's session tokens. Send `accessToken` as a Bearer token until `expiresIn` runs out. */
export const BearerSessionTokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  /** Seconds until the access token expires. */
  expiresIn: z.number(),
})

export const RefreshAuthSessionBodySchema = z.object({
  refreshToken: z.string().min(1),
})

export const CreateDeviceAuthorizationResponseSchema = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  verificationUriComplete: z.string(),
  expiresAt: z.string(),
  interval: z.number(),
})

export const ExchangeDeviceAuthorizationBodySchema = z.object({
  deviceCode: z.string().min(1),
})

export const ExchangeDeviceAuthorizationResponseSchema = z.union([
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  BearerSessionTokensSchema.extend({ status: z.literal("approved") }),
])

export const DeviceAuthorizationDecisionBodySchema = z.object({
  userCode: z.string().trim().min(1),
  decision: z.enum(["approve", "deny"]),
  csrfToken: z.string().min(1),
})

export const AuthSessionSummarySchema = z.object({
  id: z.string(),
  current: z.boolean(),
  createdAt: z.string(),
  expiresAt: z.string(),
  lastSeenAt: z.string().optional(),
  userAgent: z.string().optional(),
  ipAddress: z.string().optional(),
  /** Set for native clients, such as the CLI. */
  clientName: z.string().optional(),
})

export const ListAuthSessionsResponseSchema = z.object({
  sessions: z.array(AuthSessionSummarySchema),
})

export const RevokeAuthSessionParamsSchema = z.object({
  sessionId: z.string().min(1),
})

export const RevokeAuthSessionResponseSchema = z.object({
  success: z.boolean(),
})

export const SignOutAllResponseSchema = z.object({
  success: z.boolean(),
  revokedCount: z.number(),
})
