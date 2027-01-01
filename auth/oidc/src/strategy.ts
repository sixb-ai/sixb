import { randomUUID } from "node:crypto"
import { type GroupDefinition, requireInProduction, type UserAttributes } from "@sixb/core"
import type {
  AuthDirectoryCheckInput,
  AuthStrategyDirectory,
  DirectoryVerdict,
  InvitationDeliveryInput,
  InvitationRecipientInput,
  InvitationRecipientResult,
  InviteDeliveryResult,
  OidcAuthStrategy,
  OidcCallbackInput,
  OidcCallbackResult,
  OidcStartSignInInput,
  OidcStartSignInResult,
  ProfileField,
} from "@sixb/core/auth/strategy"
import {
  signInAvatarUrl,
  signInDisplayName,
  SignInRefusedError,
  type UserIdentityRecord,
} from "@sixb/core/auth/strategy"
import { type AuthStorage, AuthStorageError } from "@sixb/core/storage"
import { type OidcClaims, toOidcClaims, verifiedEmail } from "./claims"
import { defaultOidcClientAdapter, type OidcClientAdapter } from "./client"
import type { OidcDirectory, OidcDirectoryApp } from "./directory"
import { createOidcInvitationEmail, type SendOidcInvitationInput } from "./email"
import { OidcAuthError } from "./errors"
import { createOpaqueSecret, formatOidcState, parseOidcState, sha256 } from "./state"

const DEFAULT_OIDC_ATTEMPT_TTL_MS = 10 * 60 * 1000
const DEFAULT_SCOPE = "openid email profile"

export type OidcGroupRef = string | GroupDefinition

/** Values by user attribute id, as claims carry them. Sixb checks each against its attribute. */
export type OidcUserAttributes = { readonly [TId in keyof UserAttributes]?: unknown }

export interface OidcOptions {
  readonly id?: string
  readonly issuer: string | URL
  readonly clientId: string
  readonly clientSecret: string
  readonly allowedDomains?: readonly string[]
  readonly bootstrapUsers?: readonly string[]
  readonly bootstrapGroups?: readonly OidcGroupRef[]
  readonly publicUrl?: string
  readonly scope?: string
  readonly authorizationParams?: Readonly<Record<string, string>>
  /**
   * Returns the address this provider vouches for, or undefined. Sign-in uses it to link an
   * existing user and claim invitations and bootstrap entries. Defaults to `email` when
   * `email_verified` is true.
   */
  readonly trustedEmail?: (claims: OidcClaims) => string | undefined
  /**
   * Returns the groups the provider grants this user. They are synced on every sign-in, and a
   * user granted at least one may sign in without an invitation.
   */
  readonly groups?: (claims: OidcClaims) => readonly GroupDefinition[]
  /**
   * Returns the user attributes the provider knows, by attribute id: each one it returns is set on
   * every sign-in, and nobody edits it in Sixb. `undefined` leaves the attribute alone, and `null`
   * clears it.
   */
  readonly attributes?: (claims: OidcClaims) => OidcUserAttributes
  /**
   * The provider's directory, checked on a schedule so someone who leaves is suspended without
   * waiting for an administrator. See `entraDirectory` in `@sixb/auth-oidc/entra`.
   */
  readonly directory?: OidcDirectory
  readonly sendInvitation?: (message: SendOidcInvitationInput) => Promise<void>
  readonly from?: string
  readonly subject?: string
  /** Test hook for deterministic strategy tests. */
  readonly clientAdapter?: OidcClientAdapter
}

export function oidc(options: OidcOptions): OidcAuthStrategy {
  return new OidcAuthStrategyImpl(options)
}

class OidcAuthStrategyImpl implements OidcAuthStrategy {
  readonly kind = "oidc"
  readonly id: string
  readonly bootstrapGroupIds: readonly string[]
  readonly directory?: AuthStrategyDirectory

  private readonly app: () => OidcDirectoryApp
  private readonly allowedDomains?: ReadonlySet<string>
  private readonly bootstrapUsers: ReadonlySet<string>
  private readonly publicOrigin?: string
  private readonly scope: string
  private readonly authorizationParams: Readonly<Record<string, string>>
  private readonly trustedEmail: (claims: OidcClaims) => string | undefined
  private readonly groups?: (claims: OidcClaims) => readonly GroupDefinition[]
  private readonly attributes?: (claims: OidcClaims) => OidcUserAttributes
  private readonly sendInvitation?: (message: SendOidcInvitationInput) => Promise<void>
  private readonly from?: string
  private readonly subject: string
  private readonly client: OidcClientAdapter
  private discoveryPromise: Promise<unknown> | null = null

  constructor(options: OidcOptions) {
    this.id = normalizeStrategyId(options.id)
    this.app = appOf(options)
    const allowedDomains = normalizeAllowedDomains(options.allowedDomains)
    this.allowedDomains = allowedDomains.length > 0 ? new Set(allowedDomains) : undefined
    this.bootstrapUsers = new Set((options.bootstrapUsers ?? []).map(normalizeEmail))
    this.bootstrapGroupIds = normalizeGroupRefs(options.bootstrapGroups)
    this.publicOrigin = options.publicUrl
      ? normalizeHttpUrl(options.publicUrl, "OIDC publicUrl").origin
      : undefined
    this.scope = normalizeScope(options.scope)
    this.authorizationParams = options.authorizationParams ?? {}
    this.trustedEmail = options.trustedEmail ?? verifiedEmail
    this.groups = options.groups
    this.attributes = options.attributes
    this.sendInvitation = options.sendInvitation
    this.from = options.from
    this.subject = options.subject ?? "You are invited to Sixb"
    this.client = options.clientAdapter ?? defaultOidcClientAdapter
    const directory = options.directory
    if (directory) {
      this.directory = {
        ...(directory.intervalMs === undefined ? {} : { intervalMs: directory.intervalMs }),
        ...(directory.confirmAfterMs === undefined
          ? {}
          : { confirmAfterMs: directory.confirmAfterMs }),
        check: (input) => this.checkDirectory(directory, input),
      }
    }
  }

  // The directory answers in claims, which go through `groups` exactly as a sign-in's would.
  private async checkDirectory(
    directory: OidcDirectory,
    input: AuthDirectoryCheckInput
  ): Promise<ReadonlyMap<string, DirectoryVerdict>> {
    const identities = input.identities.map((identity) => ({
      subject: identity.subject,
      claims: toOidcClaims({ ...identity.claims, sub: identity.subject }),
    }))
    const answers = await directory.check({
      app: this.app(),
      identities,
      signal: input.signal,
    })

    const verdicts = new Map<string, DirectoryVerdict>()
    for (const { subject, claims } of identities) {
      const answer = answers.get(subject)
      if (!answer) continue
      if (answer.status === "inactive" || !answer.claims || !this.groups) {
        verdicts.set(subject, { status: answer.status })
        continue
      }
      const current = toOidcClaims({ ...claims, ...answer.claims, sub: subject })
      verdicts.set(subject, {
        status: "active",
        groupIds: normalizeGroupRefs(this.groups(current)),
      })
    }
    return verdicts
  }

  async startOidcSignIn(input: OidcStartSignInInput): Promise<OidcStartSignInResult> {
    const now = input.now ? new Date(input.now) : new Date()
    const attemptId = `oidc_${randomUUID()}`
    const stateSecret = createOpaqueSecret()
    const nonce = createOpaqueSecret()
    const state = formatOidcState({
      attemptId,
      nonce,
      secret: stateSecret,
    })
    const codeVerifier = this.client.randomPKCECodeVerifier()
    const codeChallenge = await this.client.calculatePKCECodeChallenge(codeVerifier)
    const expiresAt = new Date(now.getTime() + DEFAULT_OIDC_ATTEMPT_TTL_MS)

    await input.authStorage.oidcAuthorizationAttempts.create({
      id: attemptId,
      projectId: input.projectId,
      strategyId: this.id,
      stateHash: sha256(state),
      nonceHash: sha256(nonce),
      codeVerifier,
      returnTo: input.returnTo,
      createdAt: now,
      expiresAt,
    })

    const redirectTo = this.client.buildAuthorizationUrl(await this.getConfiguration(), {
      ...this.authorizationParams,
      redirect_uri: this.callbackUrl(input.requestOrigin),
      response_type: "code",
      scope: this.scope,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce,
    })

    return { redirectTo: redirectTo.toString(), state, expiresAt }
  }

  async completeOidcSignIn(input: OidcCallbackInput): Promise<OidcCallbackResult> {
    const now = input.now ? new Date(input.now) : new Date()
    const callbackUrl = new URL(input.requestUrl)
    const parsedState = parseOidcState(callbackUrl.searchParams.get("state"))
    if (!parsedState) {
      throw new OidcAuthError("OIDC callback state is invalid or missing.")
    }

    const attempt = await input.authStorage.oidcAuthorizationAttempts.getById({
      projectId: input.projectId,
      id: parsedState.attemptId,
    })
    if (!attempt) {
      throw new OidcAuthError("OIDC sign-in attempt is invalid or expired.")
    }

    const stateHash = sha256(parsedState.state)
    if (attempt.stateHash !== stateHash || attempt.expiresAt <= now || attempt.consumedAt) {
      throw new OidcAuthError("OIDC sign-in attempt is invalid or expired.")
    }

    try {
      const tokens = await this.client.authorizationCodeGrant(
        await this.getConfiguration(),
        this.externalCallbackUrl({
          requestOrigin: input.requestOrigin,
          requestUrl: input.requestUrl,
        }),
        {
          pkceCodeVerifier: attempt.codeVerifier,
          expectedState: parsedState.state,
          expectedNonce: parsedState.nonce,
          idTokenExpected: true,
        }
      )
      const idTokenClaims = tokens.claims()
      if (!idTokenClaims) {
        throw new OidcAuthError("OIDC token response is missing id token claims.")
      }

      // The ID token usually carries the address. A provider may send it only from UserInfo
      // (OIDC Core 5.4), so fetch that just when the ID token leaves the address out.
      let rawClaims = idTokenClaims
      let claims = toOidcClaims(rawClaims)
      let trustedEmail = this.trustedEmail(claims)
      if (!trustedEmail && tokens.access_token) {
        const userInfo = await this.client.fetchUserInfo(
          await this.getConfiguration(),
          tokens.access_token,
          claims.sub
        )
        rawClaims = { ...userInfo, ...idTokenClaims }
        claims = toOidcClaims(rawClaims)
        trustedEmail = this.trustedEmail(claims)
      }

      // Storage links accounts and claims invitations by this address, so it only ever receives an
      // address the provider vouches for.
      if (!trustedEmail) {
        throw new SignInRefusedError(
          "no_trusted_address",
          `[Sixb] OIDC provider sent no trusted email address (claims: ${Object.keys(rawClaims).join(", ")}). ` +
            "If it vouches for addresses without email_verified, return the address from the " +
            "`trustedEmail` option."
        )
      }

      const email = normalizeEmail(trustedEmail)
      if (!this.isAllowedEmail(email)) {
        throw new SignInRefusedError(
          "domain_not_allowed",
          `[Sixb] OIDC email domain is not allowed for '${email}'.`,
          email
        )
      }

      // Every email in the configured bootstrap allowlist may
      // self-provision without an invitation — at any time, not only as the
      // first user. The allowlist itself is the trust boundary.
      const canBootstrap = this.bootstrapUsers.has(email)
      const directoryGroupIds = this.groups ? normalizeGroupRefs(this.groups(claims)) : undefined
      const signIn = await input.authStorage
        .completeOidcSignIn({
          projectId: input.projectId,
          oidcAuthorizationAttemptId: attempt.id,
          stateHash,
          completedAt: now,
          subject: claims.sub,
          email,
          displayName: signInDisplayName(claims.name),
          avatarUrl: signInAvatarUrl(claims.picture),
          claims: rawClaims,
          allowUserCreationWithoutInvitation: canBootstrap || Boolean(directoryGroupIds?.length),
          manualGroupIds: canBootstrap ? this.bootstrapGroupIds : [],
          directoryGroupIds,
          newUserId: `usr_${randomUUID()}`,
          session: input.session,
        })
        .catch((error: unknown) => {
          throw refusalFromStorage(error, email)
        })

      return {
        ...signIn,
        returnTo: attempt.returnTo ?? "/",
      }
    } catch (error) {
      await this.consumeAttemptIfPossible({
        authStorage: input.authStorage,
        projectId: input.projectId,
        id: attempt.id,
        stateHash,
        consumedAt: now,
      })
      throw error
    }
  }

  // Sign-in sets the name and picture from these claims, so whichever the last sign-in sent, and
  // sign-in kept, is the provider's to change.
  providerProfileFields(identity: UserIdentityRecord): readonly ProfileField[] {
    const claims = identity.claims ?? {}
    const fields: ProfileField[] = []
    if (signInDisplayName(claims.name) !== undefined) {
      fields.push("displayName")
    }
    if (signInAvatarUrl(claims.picture) !== undefined) {
      fields.push("avatarUrl")
    }

    return fields
  }

  providerUserAttributes(claims: Readonly<Record<string, unknown>>): OidcUserAttributes {
    return this.attributes?.(toOidcClaims(claims)) ?? {}
  }

  async validateInvitationRecipient(
    input: InvitationRecipientInput
  ): Promise<InvitationRecipientResult> {
    const email = normalizeInvitationEmail(input.email)
    if (!email) {
      return { status: "invalid_email" }
    }

    if (!this.isAllowedEmail(email)) {
      return { status: "disallowed_domain", email }
    }

    const user = await input.authStorage.users.getByEmail({
      projectId: input.projectId,
      email,
    })
    if (user?.status === "suspended") {
      return { status: "suspended_user", email }
    }

    return { status: "allowed", email }
  }

  async deliverInvitation(input: InvitationDeliveryInput): Promise<InviteDeliveryResult> {
    const url = this.createSignInUrl({
      requestOrigin: input.requestOrigin,
      returnTo: input.returnTo,
    })
    const revealed = input.revealLink
      ? {
          link: {
            url,
            // For a new user, the non-secret OIDC entry link stops provisioning access when the
            // invitation expires. Existing users may continue to use the same sign-in page.
            expiresAt: input.invitation.expiresAt,
          },
        }
      : {}

    if (!this.sendInvitation) {
      return { status: "not_supported", ...revealed }
    }

    await this.sendInvitation(
      createOidcInvitationEmail({
        email: input.invitation.email,
        from: this.from,
        url,
        subject: this.subject,
      })
    )

    return { status: "sent", ...revealed }
  }

  private async getConfiguration(): Promise<unknown> {
    const { issuer, clientId, clientSecret } = this.app()

    this.discoveryPromise ??= this.client.discovery(issuer, clientId, clientSecret)
    return this.discoveryPromise
  }

  private callbackUrl(requestOrigin: string): string {
    const origin =
      this.publicOrigin ?? normalizeHttpUrl(requestOrigin, "OIDC request origin").origin
    return new URL("/auth/callback", origin).toString()
  }

  private externalCallbackUrl(input: {
    readonly requestOrigin: string
    readonly requestUrl: string
  }): URL {
    const url = new URL(this.callbackUrl(input.requestOrigin))
    url.search = new URL(input.requestUrl).search
    return url
  }

  private createSignInUrl(input: {
    readonly requestOrigin: string
    readonly returnTo: string
  }): string {
    const origin =
      this.publicOrigin ?? normalizeHttpUrl(input.requestOrigin, "OIDC request origin").origin
    const url = new URL("/auth/sign-in", origin)
    url.searchParams.set("returnTo", input.returnTo)
    return url.toString()
  }

  private isAllowedEmail(email: string): boolean {
    if (!this.allowedDomains) {
      return true
    }

    const domain = emailDomain(email)
    return domain ? this.allowedDomains.has(domain) : false
  }

  private async consumeAttemptIfPossible(input: {
    readonly authStorage: AuthStorage
    readonly projectId: string
    readonly id: string
    readonly stateHash: string
    readonly consumedAt: Date
  }): Promise<void> {
    await input.authStorage.oidcAuthorizationAttempts.consume(input).catch(() => undefined)
  }
}

/**
 * The project's registration at the provider. Left out or blank, its first use reports it: a branch
 * signs people in through production, so it loads without one.
 */
function appOf(options: OidcOptions): () => OidcDirectoryApp {
  const { issuer, clientId, clientSecret } = options
  requireInProduction("SixbOidc", { issuer, clientId, clientSecret })

  const provider = String(issuer ?? "").trim() ? normalizeHttpUrl(issuer, "OIDC issuer") : undefined
  return () => {
    if (!provider) throw new OidcAuthError("OIDC issuer is required.")

    return {
      issuer: provider,
      clientId: assertNonEmpty(clientId, "OIDC clientId"),
      clientSecret: assertNonEmpty(clientSecret, "OIDC clientSecret"),
    }
  }
}

// Storage refuses with its own codes; these two are reasons the person signing in can act on.
function refusalFromStorage(error: unknown, email: string): unknown {
  if (!(error instanceof AuthStorageError)) return error
  if (error.code === "user_creation_not_allowed") {
    return new SignInRefusedError("not_invited", `[Sixb] '${email}' has not been invited.`, email)
  }
  if (error.code === "suspended_user") {
    return new SignInRefusedError("suspended", `[Sixb] '${email}' is suspended.`, email)
  }
  return error
}

function normalizeStrategyId(value: string | undefined): string {
  return assertNonEmpty(value?.trim() || "oidc", "OIDC auth id")
}

function normalizeAllowedDomains(domains: readonly string[] | undefined): readonly string[] {
  const normalized = [
    ...new Set((domains ?? []).map((domain) => domain.trim().toLowerCase())),
  ].filter(Boolean)

  for (const domain of normalized) {
    if (domain.includes("@") || domain.includes("/") || domain.includes(":")) {
      throw new OidcAuthError(`OIDC allowed domain '${domain}' is invalid.`)
    }
  }

  return normalized
}

function normalizeGroupRefs(groups: readonly OidcGroupRef[] | undefined): readonly string[] {
  const groupIds = (groups ?? []).map((group) => {
    const groupId = typeof group === "string" ? group : group.id
    return assertNonEmpty(groupId, "OIDC bootstrap group id")
  })

  return [...new Set(groupIds)]
}

function normalizeScope(value: string | undefined): string {
  const scope = value?.trim() || DEFAULT_SCOPE
  const parts = scope.split(/\s+/).filter(Boolean)
  if (!parts.includes("openid")) {
    throw new OidcAuthError("OIDC scope must include 'openid'.")
  }

  return parts.join(" ")
}

function normalizeHttpUrl(value: string | URL, label: string): URL {
  const url = value instanceof URL ? new URL(value) : new URL(value)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OidcAuthError(`${label} must use http or https.`)
  }

  return url
}

function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase()
  if (!email || !email.includes("@")) {
    throw new OidcAuthError(`OIDC email '${value}' is invalid.`)
  }

  return email
}

function normalizeInvitationEmail(value: string): string | null {
  const email = value.trim().toLowerCase()
  return email.includes("@") ? email : null
}

function emailDomain(email: string): string | null {
  const index = email.lastIndexOf("@")
  return index === -1 ? null : email.slice(index + 1).toLowerCase()
}

function assertNonEmpty(value: string | undefined, label: string): string {
  const normalized = value?.trim()
  if (!normalized) {
    throw new OidcAuthError(`${label} is required.`)
  }

  return normalized
}
