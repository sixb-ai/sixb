import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { GroupDefinition, SixbHostView, UserAttributeDefinition } from "@sixb/core"
import {
  type AuthenticatedAuthSession,
  type AuthenticatedUserRequestSession,
  AuthRuntimeError,
  clearCsrfCookieHeader,
  clearSessionCookieHeader,
  createCsrfCookieHeader,
  createSessionCookieHeader,
  createSessionCredential,
  generateCsrfToken,
  getCookie,
  getRequestClientAddress,
  type InviteDeliveryResult,
  isMagicLinkAuthStrategy,
  isOidcAuthStrategy,
  type MagicLinkAuthStrategy,
  MAX_AVATAR_UPLOAD_BYTES,
  type MemberSummary,
  type OidcStartSignInResult,
  type OwnProfile,
  shouldUseSecureCookies,
  SignInRefusedError,
  verifyCsrfToken,
  verifyDoubleSubmitCsrf,
} from "@sixb/core/internal/auth"
import { isAllowed } from "@sixb/core/internal/authorization"
import { branchRuntimeOf } from "@sixb/core/internal/branches"
import {
  type AccessTokenRecord,
  type AuthStorage,
  AuthStorageError,
  type InvitationRecord,
  type ServiceAccountRecord,
  type UserRecord,
} from "@sixb/core/storage"
import { type Elysia, t } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import {
  type AuthInvitationRedirectContext,
  type AuthInvitationRedirectInput,
  type AuthRedirectContext,
  BrowserOriginError,
  type ResolveAuthRedirectContext,
} from "../auth/browser-origin"
import { CSRF_TOKEN_RESPONSE_HEADER_NAME } from "../auth/csrf"
import {
  customAuthExperienceAssetResponse,
  customAuthExperienceResponse,
  type ProjectAuthExperience,
} from "../auth/experience"
import { ClientAddressRateLimiter } from "../auth/rate-limit"
import { requestCaller } from "../auth/scope"
import { hasForegroundSessionActivity } from "../auth/session-activity"
import { createSessionRenewalCookieHeaders } from "../auth/session-cookies"
import {
  SIXB_OPTIONAL_SESSION_MUTATION_SECURITY_REQUIREMENT,
  SIXB_OPTIONAL_SESSION_SECURITY_REQUIREMENT,
  SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
} from "../openapi/security"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  AuthMemberParamsSchema,
  AuthProfileResponseSchema,
  AuthServiceAccountParamsSchema,
  AuthSessionResponseSchema,
  AuthSignOutResponseSchema,
  BearerSessionTokensSchema,
  CreateAuthInvitationBodySchema,
  CreateAuthInvitationResponseSchema,
  CreateAuthPersonalAccessTokenBodySchema,
  CreateAuthPersonalAccessTokenResponseSchema,
  CreateAuthServiceAccountAccessTokenBodySchema,
  CreateAuthServiceAccountAccessTokenResponseSchema,
  CreateAuthServiceAccountBodySchema,
  CreateAuthServiceAccountResponseSchema,
  CreateDeviceAuthorizationBodySchema,
  CreateDeviceAuthorizationResponseSchema,
  DeviceAuthorizationDecisionBodySchema,
  DisableAuthServiceAccountResponseSchema,
  ExchangeDeviceAuthorizationBodySchema,
  ExchangeDeviceAuthorizationResponseSchema,
  GetAuthAccessManagementOptionsResponseSchema,
  GetAuthInvitationOptionsResponseSchema,
  GetAuthMembershipOptionsResponseSchema,
  ListAuthAccessTokensResponseSchema,
  ListAuthInvitationsQuerySchema,
  ListAuthInvitationsResponseSchema,
  ListAuthMembersQuerySchema,
  ListAuthMembersResponseSchema,
  ListAuthServiceAccountAccessTokensResponseSchema,
  ListAuthServiceAccountsResponseSchema,
  ListAuthSessionsResponseSchema,
  ReactivateAuthMemberResponseSchema,
  RefreshAuthSessionBodySchema,
  RevokeAuthAccessTokenParamsSchema,
  RevokeAuthAccessTokenResponseSchema,
  RevokeAuthInvitationParamsSchema,
  RevokeAuthInvitationResponseSchema,
  RevokeAuthServiceAccountAccessTokenParamsSchema,
  RevokeAuthServiceAccountAccessTokenResponseSchema,
  RevokeAuthSessionParamsSchema,
  RevokeAuthSessionResponseSchema,
  SignOutAllResponseSchema,
  SuspendAuthMemberResponseSchema,
  UpdateAuthMemberBodySchema,
  UpdateAuthMemberGroupsBodySchema,
  UpdateAuthMemberGroupsResponseSchema,
  UpdateAuthMemberResponseSchema,
  UpdateAuthProfileBodySchema,
} from "../schemas/auth"
import { ErrorResponseSchema } from "../schemas/common"
import { parseDate, parseOptionalInt, toIsoString } from "../utils/http"
import { readRequestBodyWithLimit, RequestBodyTooLargeError } from "../utils/request-body"

type ResolvedCookieOptions = Parameters<typeof createCsrfCookieHeader>[0]["options"]
type AuthenticatedAuthSessionResponse = {
  readonly authenticated: true
  readonly csrfToken: string
  readonly user: {
    readonly id: string
    readonly email: string
    readonly displayName?: string
    readonly avatarUrl?: string
    readonly groupIds: readonly string[]
  }
  readonly access: {
    readonly members: boolean
    readonly serviceAccounts: boolean
    readonly usage: boolean
    readonly activity: boolean
    readonly console: boolean
    readonly branches: boolean
    readonly logs: boolean
  }
  readonly session: {
    readonly id: string
    readonly expiresAt: string
  }
}

export interface AuthRoutesOptions {
  readonly resolveAuthRedirectContext: ResolveAuthRedirectContext
  readonly resolveAuthRequestOrigin: (request: Request) => string
  readonly resolveInvitationRedirectContext: (
    request: Request,
    input: AuthInvitationRedirectInput
  ) => AuthInvitationRedirectContext
  readonly authExperience?: ProjectAuthExperience
}

export function registerAuthRoutes(app: Elysia, host: SixbHostView, options: AuthRoutesOptions) {
  const deviceAuthorizationLimiter = new ClientAddressRateLimiter(
    DEVICE_AUTHORIZATIONS_PER_ADDRESS,
    DEVICE_AUTHORIZATION_TTL_MS
  )
  return app
    .get(
      "/auth/assets/*",
      async ({ request }) => customAuthExperienceAssetResponse(options.authExperience, request),
      { detail: { hide: true } }
    )
    .head(
      "/auth/assets/*",
      async ({ request }) => customAuthExperienceAssetResponse(options.authExperience, request),
      { detail: { hide: true } }
    )
    .post(
      "/api/auth/device-authorizations",
      async ({ body, request }) => {
        const parsed = CreateDeviceAuthorizationBodySchema.parse(body)
        const now = new Date()
        // Creation is unauthenticated and the project-wide pending cap is shared, so one address
        // must not be able to fill it.
        if (
          !deviceAuthorizationLimiter.tryConsume(getRequestClientAddress(request), now.getTime())
        ) {
          return jsonResponse(
            {
              error:
                "[SixbServer] Too many device authorizations from this address. Try again later.",
            },
            429
          )
        }
        const id = `dva_${randomUUID()}`
        const deviceCode = `${id}.${randomBytes(32).toString("base64url")}`
        const userCode = createDeviceUserCode()
        const expiresAt = new Date(now.getTime() + DEVICE_AUTHORIZATION_TTL_MS)
        try {
          await requireAuthStorage(host).deviceAuthorizations.create({
            id,
            projectId: host.id,
            deviceCodeHash: hashDeviceCode(deviceCode),
            userCode,
            clientName: parsed.clientName,
            createdAt: now,
            expiresAt,
          })
        } catch (error) {
          return authRouteErrorResponse(error)
        }
        const verificationUri = new URL(
          "/auth/device",
          options.resolveAuthRequestOrigin(request)
        ).toString()
        const verificationUriComplete = new URL(verificationUri)
        verificationUriComplete.searchParams.set("user_code", userCode)
        return jsonResponse(
          {
            deviceCode,
            userCode,
            verificationUri,
            verificationUriComplete: verificationUriComplete.toString(),
            expiresAt: expiresAt.toISOString(),
            interval: DEVICE_AUTHORIZATION_POLL_INTERVAL_SECONDS,
          },
          201
        )
      },
      {
        body: CreateDeviceAuthorizationBodySchema,
        response: { 201: CreateDeviceAuthorizationResponseSchema, 429: ErrorResponseSchema },
        detail: {
          summary: "Start device authorization",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "createDeviceAuthorization",
          security: [],
        },
      }
    )
    .post(
      "/api/auth/device-authorizations/token",
      async ({ body, request }) => {
        const { deviceCode } = ExchangeDeviceAuthorizationBodySchema.parse(body)
        const id = parseDeviceAuthorizationId(deviceCode)
        if (!id) return jsonResponse({ status: "expired" as const }, 200)
        const storage = requireAuthStorage(host)
        const authorization = await storage.deviceAuthorizations.getById({
          projectId: host.id,
          id,
        })
        const now = new Date()
        if (
          !authorization ||
          authorization.deviceCodeHash !== hashDeviceCode(deviceCode) ||
          authorization.expiresAt <= now ||
          authorization.status === "consumed"
        ) {
          return jsonResponse({ status: "expired" as const }, 200)
        }
        if (authorization.status === "pending") {
          return jsonResponse({ status: "pending" as const }, 200)
        }
        if (authorization.status === "denied") {
          return jsonResponse({ status: "denied" as const }, 200)
        }
        if (!authorization.approvedUserId || !authorization.approvedSessionId) {
          return jsonResponse({ status: "expired" as const }, 200)
        }
        const { session, tokens } = host.auth.prepareBearerSession({
          userId: authorization.approvedUserId,
          clientName: authorization.clientName,
          now,
        })
        try {
          await storage.completeDeviceAuthorization({
            projectId: host.id,
            id,
            deviceCodeHash: hashDeviceCode(deviceCode),
            completedAt: now,
            session: { ...session, ...resolveSessionDevice(request) },
          })
        } catch (error) {
          if (error instanceof AuthStorageError && error.code === "invalid_device_authorization") {
            return jsonResponse({ status: "expired" as const }, 200)
          }
          throw error
        }
        return jsonResponse(
          { status: "approved" as const, ...bearerTokensBody(tokens, session.bearer, now) },
          200
        )
      },
      {
        body: ExchangeDeviceAuthorizationBodySchema,
        response: { 200: ExchangeDeviceAuthorizationResponseSchema },
        detail: {
          summary: "Exchange an approved device authorization",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "exchangeDeviceAuthorization",
          security: [],
        },
      }
    )
    .post(
      "/api/auth/refresh",
      async ({ body }) => {
        const { refreshToken } = RefreshAuthSessionBodySchema.parse(body)
        const refreshed = await host.auth.refreshSession(refreshToken)
        const bearer = refreshed?.session.bearer
        if (!refreshed || !bearer?.refreshedAt) {
          return jsonResponse({ error: "Invalid refresh token" }, 401)
        }
        return jsonResponse(bearerTokensBody(refreshed.tokens, bearer, bearer.refreshedAt), 200)
      },
      {
        body: RefreshAuthSessionBodySchema,
        response: { 200: BearerSessionTokensSchema, 401: ErrorResponseSchema },
        detail: {
          summary: "Refresh a native client's session tokens",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "refreshAuthSession",
          security: [],
        },
      }
    )
    .get(
      "/auth/device",
      async ({ request }) => {
        const rawUserCode = new URL(request.url).searchParams.get("user_code")
        if (!rawUserCode) {
          return devicePageResponse(
            [
              deviceTileEmblem("monitor"),
              "<h1>Authorize a device</h1>",
              "<p>Enter the code shown on the device you're signing in.</p>",
              '<form method="get" action="/auth/device">',
              '<input class="code-input" name="user_code" type="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="BCDF-HJKM" aria-label="Device code" required autofocus>',
              '<button type="submit">Continue</button>',
              "</form>",
            ].join("")
          )
        }
        const userCode = normalizeDeviceUserCode(rawUserCode)
        if (!userCode) return invalidDeviceAuthorizationResponse()
        const authorization = await requireAuthStorage(host).deviceAuthorizations.getByUserCode({
          projectId: host.id,
          userCode,
        })
        const now = new Date()
        if (
          !authorization ||
          authorization.status !== "pending" ||
          authorization.expiresAt <= now
        ) {
          return expiredDeviceAuthorizationResponse()
        }
        const session = await host.auth.getSession(request)
        if (!session.authenticated) return authPageResponse("<h1>Authentication required</h1>", 401)
        const cookieOptions = host.auth.getCookieOptions()
        const csrf = resolveSessionCsrfToken({
          request,
          cookieOptions,
          expiresAt: session.session.expiresAt,
        })
        const groupLabels = new Map(
          host.definitions.security.listGroups().map((group) => [group.id, group.label ?? group.id])
        )
        const groups = session.groupIds.map((id) => groupLabels.get(id) ?? id).join(", ") || "None"
        const response = devicePageResponse(
          [
            deviceLinkEmblem("waiting", accountInitials(session.user)),
            "<h1>Authorize this device?</h1>",
            `<p><strong>${escapeHtml(authorization.clientName)}</strong> is requesting to sign in as you.</p>`,
            deviceUserCodeHtml(authorization.userCode),
            // Whoever starts a request names it, so the code is what ties it to the user's device.
            '<p class="hint">Authorize it only if you started this sign-in, and the device asking shows this same code.</p>',
            '<dl class="details">',
            `<div><dt>Account</dt><dd title="${escapeHtml(session.user.email)}">${escapeHtml(session.user.email)}</dd></div>`,
            `<div><dt>Groups</dt><dd title="${escapeHtml(groups)}">${escapeHtml(groups)}</dd></div>`,
            "</dl>",
            '<form class="actions" method="post" action="/auth/device">',
            `<input type="hidden" name="userCode" value="${escapeHtml(userCode)}">`,
            `<input type="hidden" name="csrfToken" value="${escapeHtml(csrf.token)}">`,
            '<button class="secondary" name="decision" value="deny" type="submit">Deny</button>',
            '<button name="decision" value="approve" type="submit">Authorize</button>',
            "</form>",
            '<p class="footnote">It stays signed in until you sign it out or it goes unused for a while.</p>',
          ].join("")
        )
        if (csrf.setCookie) response.headers.append("set-cookie", csrf.setCookie)
        return response
      },
      { detail: { hide: true } }
    )
    .post(
      "/auth/device",
      async ({ body, request }) => {
        const parsed = DeviceAuthorizationDecisionBodySchema.parse(body)
        const session = await host.auth.getSession(request)
        // Every signed-in user may approve their own CLI login.
        if (!session.authenticated) return authPageResponse("<h1>Authentication required</h1>", 401)
        const csrfCookieName = host.auth.getCookieOptions().csrfCookieName
        if (!verifyCsrfToken(request, { cookieName: csrfCookieName, token: parsed.csrfToken })) {
          return devicePageResponse(
            [
              deviceTileEmblem("alert"),
              "<h1>Invalid authorization request</h1>",
              "<p>Reload the approval page and try again.</p>",
            ].join(""),
            { status: 403 }
          )
        }
        const storage = requireAuthStorage(host)
        const authorization = await storage.deviceAuthorizations.getByUserCode({
          projectId: host.id,
          userCode: parsed.userCode,
        })
        if (!authorization) return invalidDeviceAuthorizationResponse()
        const decidedAt = new Date()
        try {
          if (parsed.decision === "approve") {
            await storage.deviceAuthorizations.approve({
              projectId: host.id,
              id: authorization.id,
              userId: session.user.id,
              sessionId: session.session.id,
              approvedAt: decidedAt,
            })
          } else {
            await storage.deviceAuthorizations.deny({
              projectId: host.id,
              id: authorization.id,
              deniedAt: decidedAt,
            })
          }
        } catch (error) {
          // The authorization expired or was decided after this page rendered.
          if (error instanceof AuthStorageError && error.code === "invalid_device_authorization") {
            return expiredDeviceAuthorizationResponse()
          }
          throw error
        }
        const client = `<strong>${escapeHtml(authorization.clientName)}</strong>`
        return devicePageResponse(
          (parsed.decision === "approve"
            ? [
                deviceLinkEmblem("approved", accountInitials(session.user)),
                "<h1>Device authorized</h1>",
                `<p>${client} is signed in as you.</p>`,
                '<p class="footnote">You can close this window.<br>Sign it out anytime from Settings &rsaquo; Personal.</p>',
              ]
            : [
                deviceLinkEmblem("denied", accountInitials(session.user)),
                "<h1>Authorization denied</h1>",
                `<p>${client} was not signed in.</p>`,
                '<p class="footnote">You can close this window.</p>',
              ]
          ).join("")
        )
      },
      {
        body: t.Object({
          userCode: t.String(),
          decision: t.Union([t.Literal("approve"), t.Literal("deny")]),
          csrfToken: t.String(),
        }),
        parse: "urlencoded",
        detail: { hide: true },
      }
    )
    .get(
      "/auth/sign-in/device",
      async ({ request }) => {
        const url = new URL(request.url)
        const authRedirect = resolveAuthRedirectContext(options, request, {
          returnTo: url.searchParams.get("returnTo"),
        })
        if (authRedirect instanceof Response) return authRedirect

        const current = await host.auth.getSession(request)
        if (current.authenticated) return redirectResponse(authRedirect.returnTo)

        const storage = requireAuthStorage(host)
        const now = new Date()
        const deviceCode = getCookie(request, DEVICE_SIGN_IN_COOKIE_NAME)?.trim()
        const id = deviceCode ? parseDeviceAuthorizationId(deviceCode) : null
        const held = id
          ? await storage.deviceAuthorizations.getById({ projectId: host.id, id })
          : null
        const authorization =
          held && deviceCode && held.deviceCodeHash === hashDeviceCode(deviceCode) ? held : null
        const clearCookie = deviceSignInCookieHeader({ request, host, value: "", maxAgeSeconds: 0 })

        if (authorization?.status === "approved" && authorization.approvedUserId && deviceCode) {
          const sessionCredential = createSessionCredential()
          try {
            const completed = await storage.completeDeviceAuthorization({
              projectId: host.id,
              id: authorization.id,
              deviceCodeHash: hashDeviceCode(deviceCode),
              completedAt: now,
              session: {
                id: sessionCredential.sessionId,
                projectId: host.id,
                userId: authorization.approvedUserId,
                strategyId: "device",
                tokenHash: sessionCredential.tokenHash,
                createdAt: now,
                ...host.auth.createSessionDeadlines(now),
                ...resolveSessionDevice(request),
              },
            })
            const response = sessionCallbackCompletionResponse({
              host,
              request,
              apiOrigin: options.resolveAuthRequestOrigin(request),
              sessionCredential,
              expiresAt: completed.session.expiresAt,
              returnTo: authRedirect.returnTo,
            })
            response.headers.append("set-cookie", clearCookie)
            return response
          } catch (error) {
            if (!(
              error instanceof AuthStorageError &&
              (error.code === "invalid_device_authorization" ||
                error.code === "missing_device_authorization")
            )) {
              throw error
            }
            // Expired or removed since the approval; answer with the expired page below.
          }
        }

        if (authorization?.status === "pending" && authorization.expiresAt > now) {
          // The code in the URL is how an embedding shell learns which approval page to open. It
          // is not a credential: the cookie is what ties this browser to the authorization.
          if (url.searchParams.get("user_code") !== authorization.userCode) {
            return redirectResponse(deviceSignInPath(url, authorization.userCode))
          }
          return deviceSignInPendingResponse(
            authorization.userCode,
            deviceVerificationUrl(options, request, authorization.userCode)
          )
        }

        // A URL that still names a code belongs to an authorization this browser no longer holds.
        // Stop here rather than start another: a page left open must not keep minting requests.
        if (authorization || url.searchParams.has("user_code")) {
          const response = devicePageResponse(
            [
              ...(authorization?.status === "denied"
                ? [deviceLinkEmblem("denied", null), "<h1>Sign-in was denied</h1>"]
                : [deviceTileEmblem("clock"), "<h1>This sign-in request has expired</h1>"]),
              "<p>Start again to get a new code.</p>",
              `<a class="button" href="${escapeHtml(deviceSignInPath(url, null))}">Try again</a>`,
            ].join(""),
            { status: 400, title: "Sign in" }
          )
          response.headers.append("set-cookie", clearCookie)
          return response
        }

        if (
          !deviceAuthorizationLimiter.tryConsume(getRequestClientAddress(request), now.getTime())
        ) {
          return authPageResponse("<h1>Too many sign-in requests</h1><p>Try again later.</p>", 429)
        }
        const client = CreateDeviceAuthorizationBodySchema.safeParse({
          clientName: url.searchParams.get("client") ?? "",
        })
        const newId = `dva_${randomUUID()}`
        const newDeviceCode = `${newId}.${randomBytes(32).toString("base64url")}`
        const userCode = createDeviceUserCode()
        try {
          await storage.deviceAuthorizations.create({
            id: newId,
            projectId: host.id,
            deviceCodeHash: hashDeviceCode(newDeviceCode),
            userCode,
            clientName: client.success ? client.data.clientName : "A web browser",
            createdAt: now,
            expiresAt: new Date(now.getTime() + DEVICE_AUTHORIZATION_TTL_MS),
          })
        } catch (error) {
          return authRouteErrorResponse(error)
        }
        const response = redirectResponse(deviceSignInPath(url, userCode))
        response.headers.append(
          "set-cookie",
          deviceSignInCookieHeader({
            request,
            host,
            value: newDeviceCode,
            maxAgeSeconds: DEVICE_AUTHORIZATION_TTL_MS / 1000,
          })
        )
        return response
      },
      { detail: { hide: true } }
    )
    .get(
      "/api/auth/session",
      async ({ request }) => {
        const caller = await host.auth.getSession(request, { credentialSource: "any" })
        // Access tokens are not sessions; a native client's session has no cookies to renew.
        if (!caller.authenticated || caller.credentialSource !== "session") {
          return signedOutSessionResponse(host)
        }
        if (caller.session.bearer) {
          return jsonResponse(authSessionBody(host, caller), 200)
        }

        const session = hasForegroundSessionActivity(request)
          ? await host.auth.getSession(request, { sessionActivity: "foreground" })
          : caller
        if (!session.authenticated) {
          return signedOutSessionResponse(host)
        }

        const cookieOptions = host.auth.getCookieOptions()
        const csrf = resolveSessionCsrfToken({
          request,
          cookieOptions,
          expiresAt: session.session.expiresAt,
        })
        const renewal =
          session.sessionRenewed === true
            ? createSessionRenewalCookieHeaders({
                host,
                request,
                session,
                csrfToken: csrf.token,
              })
            : null
        return authSessionJsonResponse(
          { ...authSessionBody(host, session), csrfToken: csrf.token },
          renewal?.headers ?? (csrf.setCookie ? [csrf.setCookie] : [])
        )
      },
      {
        response: { 200: AuthSessionResponseSchema },
        detail: {
          summary: "Get current auth session",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "getAuthSession",
          security: SIXB_OPTIONAL_SESSION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/sign-out",
      async ({ request }) => {
        const result = await host.auth.getSession(request, { credentialSource: "any" })
        // Access tokens are not sessions; revoke those through their own route.
        const session =
          result.authenticated && result.credentialSource === "session" ? result : null
        const cookieOptions = host.auth.getCookieOptions()
        if (
          session &&
          !session.session.bearer &&
          !verifyDoubleSubmitCsrf(request, {
            cookieName: cookieOptions.csrfCookieName,
          })
        ) {
          return jsonResponse({ error: "CSRF verification failed" }, 403)
        }

        if (session) {
          await host.auth.revokeSession(session, session.session.id)
        }

        return signedOutResponse(request, cookieOptions, { success: true })
      },
      {
        response: {
          200: AuthSignOutResponseSchema,
          403: ErrorResponseSchema,
        },
        detail: {
          summary: "Sign out current auth session",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "signOut",
          security: SIXB_OPTIONAL_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .get(
      "/api/auth/sessions",
      async (context) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        const sessions = await host.auth.listSessions(session)
        return jsonResponse(
          {
            sessions: sessions.map((entry) => ({
              id: entry.id,
              current: entry.id === session.session.id,
              createdAt: toIsoString(entry.createdAt),
              expiresAt: toIsoString(entry.expiresAt),
              lastSeenAt: entry.lastSeenAt ? toIsoString(entry.lastSeenAt) : undefined,
              userAgent: entry.userAgent,
              ipAddress: entry.ipAddress,
              clientName: entry.bearer?.clientName,
            })),
          },
          200
        )
      },
      {
        response: {
          200: ListAuthSessionsResponseSchema,
          401: ErrorResponseSchema,
        },
        detail: {
          summary: "List active sessions for the current user",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "listAuthSessions",
        },
      }
    )
    .post(
      "/api/auth/sessions/:sessionId/revoke",
      async ({ request, params, ...context }) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        const { sessionId } = RevokeAuthSessionParamsSchema.parse(params)
        if (!(await host.auth.revokeSession(session, sessionId))) {
          return jsonResponse({ error: "Session not found" }, 404)
        }

        if (sessionId !== session.session.id) {
          return jsonResponse({ success: true }, 200)
        }
        const cookieOptions = host.auth.getCookieOptions()
        return signedOutResponse(request, cookieOptions, { success: true })
      },
      {
        params: RevokeAuthSessionParamsSchema,
        response: {
          200: RevokeAuthSessionResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
        detail: {
          summary: "Revoke one of the current user's sessions",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "revokeAuthSession",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/sign-out-all",
      async ({ request, ...context }) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        // Other browsers keep their cookies, but their sessions are revoked, so the next request
        // there re-authenticates.
        const revokedCount = await host.auth.revokeAllSessions(session)
        const cookieOptions = host.auth.getCookieOptions()
        return signedOutResponse(request, cookieOptions, { success: true, revokedCount })
      },
      {
        response: {
          200: SignOutAllResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
        detail: {
          summary: "Sign out the current user everywhere (all devices and apps)",
          tags: [OPENAPI_TAGS.sessions.name],
          operationId: "signOutAll",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .get(
      "/api/auth/profile",
      async (context) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        try {
          return jsonResponse(serializeOwnProfile(await host.auth.getProfile(session)), 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: AuthProfileResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
        detail: {
          summary: "Get the current user's profile",
          tags: [OPENAPI_TAGS.profile.name],
          operationId: "getAuthProfile",
        },
      }
    )
    .patch(
      "/api/auth/profile",
      async ({ body, ...context }) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        try {
          const changes = UpdateAuthProfileBodySchema.parse(body)
          return jsonResponse(
            serializeOwnProfile(await host.auth.updateProfile(session, changes)),
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        body: UpdateAuthProfileBodySchema,
        response: {
          200: AuthProfileResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
        detail: {
          summary: "Update the current user's name or picture",
          description:
            "Fields the identity provider manages, listed in `managedFields`, are refused with 403.",
          tags: [OPENAPI_TAGS.profile.name],
          operationId: "updateAuthProfile",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .put(
      "/api/auth/profile/avatar",
      async (context) => {
        const session = requireSessionCaller(context)
        if (session instanceof Response) {
          return session
        }

        try {
          const picture = await readRequestBodyWithLimit(
            context.request,
            MAX_AVATAR_UPLOAD_BYTES,
            `[SixbServer] A picture can be at most ${MAX_AVATAR_UPLOAD_BYTES / 1024 / 1024} MB.`
          )
          return jsonResponse(
            serializeOwnProfile(await host.auth.uploadAvatar(session, picture)),
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        // The handler reads the picture itself, once it knows the caller.
        parse: "none",
        response: {
          200: AuthProfileResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          413: ErrorResponseSchema,
        },
        detail: {
          summary: "Upload the current user's picture",
          description:
            "The body is the picture itself: JPEG, PNG or WebP, at most 5 MB. It is stored at " +
            "most 512 pixels a side, without its metadata. Refused with 403 when `managedFields` " +
            "lists `avatarUrl`. To remove it, set `avatarUrl` to `null` on the profile.",
          tags: [OPENAPI_TAGS.profile.name],
          operationId: "uploadAuthProfileAvatar",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
          requestBody: {
            required: true,
            content: {
              "application/octet-stream": {
                schema: { type: "string", format: "binary" },
              },
            },
          },
        },
      }
    )
    .get(
      "/api/auth/access-management-options",
      async (context) => {
        try {
          const caller = requireUserCaller(context)

          const assignableGroupIds = new Set(caller.groupIds)

          return jsonResponse(
            {
              groups: host.definitions.security
                .listGroups()
                // V1 avoids privilege escalation by only offering groups the
                // current session already has. Runtime token auth still
                // intersects groups at request time as a second boundary.
                .filter((group) => assignableGroupIds.has(group.id))
                .map(serializeGroupOption),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: GetAuthAccessManagementOptionsResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Get auth access-token management options",
          tags: [OPENAPI_TAGS.accessTokens.name],
          operationId: "getAuthAccessManagementOptions",
          security: accessTokenSecurityRequirement("getAuthAccessManagementOptions"),
        },
      }
    )
    .get(
      "/api/auth/access-tokens",
      async ({ ...context }) => {
        try {
          const caller = requireUserCaller(context)

          const { accessTokens } = await host.auth.listPersonalAccessTokens(caller)

          return jsonResponse(
            {
              accessTokens: accessTokens.map((accessToken) =>
                serializeAccessToken(accessToken, { subjectLabel: caller.user.email })
              ),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: ListAuthAccessTokensResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "List personal access tokens for the current user",
          tags: [OPENAPI_TAGS.accessTokens.name],
          operationId: "listAuthAccessTokens",
          security: accessTokenSecurityRequirement("listAuthAccessTokens"),
        },
      }
    )
    .post(
      "/api/auth/access-tokens",
      async ({ body, ...context }) => {
        try {
          const parsed = CreateAuthPersonalAccessTokenBodySchema.parse(body)
          const caller = requireUserCaller(context)

          const expiresAt = parseRequiredFutureDate(parsed.expiresAt)
          const result = await host.auth.createPersonalAccessToken(caller, {
            name: parsed.name,
            expiresAt,
            groupIds: parsed.groupIds,
          })

          // The raw token is only returned on creation. Storage keeps a hash, so
          // nothing can reveal it again after this response leaves the page.
          return jsonResponse(
            {
              accessToken: serializeAccessToken(result.accessToken, {
                subjectLabel: caller.user.email,
              }),
              tokenValue: result.tokenValue,
            },
            201
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        body: CreateAuthPersonalAccessTokenBodySchema,
        response: {
          201: CreateAuthPersonalAccessTokenResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Create a personal access token",
          tags: [OPENAPI_TAGS.accessTokens.name],
          operationId: "createAuthPersonalAccessToken",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/access-tokens/:tokenId/revoke",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)

          const { tokenId } = RevokeAuthAccessTokenParamsSchema.parse(params)
          const result = await host.auth.revokePersonalAccessToken(caller, { tokenId })
          return jsonResponse(
            {
              accessToken: serializeAccessToken(result.accessToken, {
                subjectLabel: caller.user.email,
              }),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: RevokeAuthAccessTokenParamsSchema,
        response: {
          200: RevokeAuthAccessTokenResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Revoke one of the current user's personal access tokens",
          tags: [OPENAPI_TAGS.accessTokens.name],
          operationId: "revokeAuthAccessToken",
          security: accessTokenSecurityRequirement("revokeAuthAccessToken"),
        },
      }
    )
    .get(
      "/api/auth/service-accounts",
      async ({ ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const { serviceAccounts } = await host.auth.listServiceAccounts(caller)

          return jsonResponse(
            {
              serviceAccounts: serviceAccounts.map(({ serviceAccount, groupIds }) =>
                serializeServiceAccount(serviceAccount, groupIds)
              ),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: ListAuthServiceAccountsResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "List auth service accounts",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "listAuthServiceAccounts",
          security: accessTokenSecurityRequirement("listAuthServiceAccounts"),
        },
      }
    )
    .post(
      "/api/auth/service-accounts",
      async ({ body, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = CreateAuthServiceAccountBodySchema.parse(body)
          const result = await host.auth.createServiceAccount(caller, {
            id: parsed.id,
            name: parsed.name,
            description: optionalTrimmed(parsed.description),
            groupIds: parsed.groupIds,
          })

          return jsonResponse(
            {
              serviceAccount: serializeServiceAccount(
                result.serviceAccount,
                result.groupMemberships.map((membership) => membership.groupId)
              ),
            },
            201
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        body: CreateAuthServiceAccountBodySchema,
        response: {
          201: CreateAuthServiceAccountResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Create an auth service account",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "createAuthServiceAccount",
          security: accessTokenSecurityRequirement("createAuthServiceAccount"),
        },
      }
    )
    .post(
      "/api/auth/service-accounts/:serviceAccountId/disable",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const { serviceAccountId } = AuthServiceAccountParamsSchema.parse(params)
          const result = await host.auth.disableServiceAccount(caller, { serviceAccountId })

          return jsonResponse(
            {
              serviceAccount: serializeServiceAccount(result.serviceAccount, result.groupIds),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthServiceAccountParamsSchema,
        response: {
          200: DisableAuthServiceAccountResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Disable an auth service account",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "disableAuthServiceAccount",
          security: accessTokenSecurityRequirement("disableAuthServiceAccount"),
        },
      }
    )
    .get(
      "/api/auth/service-accounts/:serviceAccountId/access-tokens",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const { serviceAccountId } = AuthServiceAccountParamsSchema.parse(params)
          const { serviceAccount, accessTokens } = await host.auth.listServiceAccountAccessTokens(
            caller,
            { serviceAccountId }
          )

          return jsonResponse(
            {
              accessTokens: accessTokens.map((accessToken) =>
                serializeAccessToken(accessToken, { subjectLabel: serviceAccount.name })
              ),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthServiceAccountParamsSchema,
        response: {
          200: ListAuthServiceAccountAccessTokensResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "List access tokens for an auth service account",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "listAuthServiceAccountAccessTokens",
          security: accessTokenSecurityRequirement("listAuthServiceAccountAccessTokens"),
        },
      }
    )
    .post(
      "/api/auth/service-accounts/:serviceAccountId/access-tokens",
      async ({ params, body, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsedParams = AuthServiceAccountParamsSchema.parse(params)
          const parsed = CreateAuthServiceAccountAccessTokenBodySchema.parse(body)
          const expiresAt = parseRequiredFutureDate(parsed.expiresAt)
          const result = await host.auth.createServiceAccountAccessToken(caller, {
            serviceAccountId: parsedParams.serviceAccountId,
            name: parsed.name,
            expiresAt,
            groupIds: parsed.groupIds,
          })

          return jsonResponse(
            {
              accessToken: serializeAccessToken(result.accessToken, {
                subjectLabel: result.serviceAccount.name,
              }),
              tokenValue: result.tokenValue,
            },
            201
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthServiceAccountParamsSchema,
        body: CreateAuthServiceAccountAccessTokenBodySchema,
        response: {
          201: CreateAuthServiceAccountAccessTokenResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Create an access token for an auth service account",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "createAuthServiceAccountAccessToken",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/service-accounts/:serviceAccountId/access-tokens/:tokenId/revoke",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = RevokeAuthServiceAccountAccessTokenParamsSchema.parse(params)
          const result = await host.auth.revokeServiceAccountAccessToken(caller, {
            serviceAccountId: parsed.serviceAccountId,
            tokenId: parsed.tokenId,
          })

          return jsonResponse(
            {
              accessToken: serializeAccessToken(result.accessToken, {
                subjectLabel: result.serviceAccount.name,
              }),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: RevokeAuthServiceAccountAccessTokenParamsSchema,
        response: {
          200: RevokeAuthServiceAccountAccessTokenResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Revoke an access token for an auth service account",
          tags: [OPENAPI_TAGS.serviceAccounts.name],
          operationId: "revokeAuthServiceAccountAccessToken",
          security: accessTokenSecurityRequirement("revokeAuthServiceAccountAccessToken"),
        },
      }
    )
    .post(
      "/api/auth/invitations",
      async ({ request, body, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = CreateAuthInvitationBodySchema.parse(body)
          const deliveryContext = resolveInvitationDeliveryContext(options, request, {
            returnTo: parsed.returnTo,
          })
          if (deliveryContext instanceof Response) {
            return deliveryContext
          }

          const result = await host.auth.invite(
            caller,
            {
              email: parsed.email,
              groupIds: parsed.groupIds,
              expiresAt: parseDate(parsed.expiresAt),
              revealLink: parsed.revealLink,
            },
            deliveryContext
          )

          return jsonResponse(
            {
              invitation: serializeInvitation(result.invitation),
              delivery: serializeInvitationDelivery(result.delivery),
            },
            201
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        body: CreateAuthInvitationBodySchema,
        response: {
          201: CreateAuthInvitationResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Create an auth invitation",
          tags: [OPENAPI_TAGS.invitations.name],
          operationId: "createAuthInvitation",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .get(
      "/api/auth/invitation-options",
      async ({ request, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          return jsonResponse(await host.auth.getInvitationOptions(caller), 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: GetAuthInvitationOptionsResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Get auth invitation options",
          tags: [OPENAPI_TAGS.invitations.name],
          operationId: "getAuthInvitationOptions",
        },
      }
    )
    .get(
      "/api/auth/invitations",
      async ({ query, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = ListAuthInvitationsQuerySchema.parse(query)
          const result = await host.auth.listInvitations(caller, {
            email: parsed.email,
            statuses: parsed.status ? [parsed.status] : undefined,
            limit: parseOptionalInt(parsed.limit),
            offset: parseOptionalInt(parsed.offset),
            order: parsed.order,
          })

          return jsonResponse(
            {
              invitations: result.invitations.map(serializeInvitation),
              hasMore: result.hasMore,
              total: result.total,
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        query: ListAuthInvitationsQuerySchema,
        response: {
          200: ListAuthInvitationsResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "List auth invitations",
          tags: [OPENAPI_TAGS.invitations.name],
          operationId: "listAuthInvitations",
        },
      }
    )
    .post(
      "/api/auth/invitations/:invitationId/revoke",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = RevokeAuthInvitationParamsSchema.parse(params)
          const result = await host.auth.revokeInvitation(caller, {
            invitationId: parsed.invitationId,
          })

          return jsonResponse(
            {
              invitation: serializeInvitation(result.invitation),
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: RevokeAuthInvitationParamsSchema,
        response: {
          200: RevokeAuthInvitationResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Revoke an auth invitation",
          tags: [OPENAPI_TAGS.invitations.name],
          operationId: "revokeAuthInvitation",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .get(
      "/api/auth/membership-options",
      async ({ ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const { userAttributes, ...membership } = await host.auth.getMembershipOptions(caller)
          return jsonResponse(
            { ...membership, userAttributes: userAttributes.map(serializeUserAttribute) },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        response: {
          200: GetAuthMembershipOptionsResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Get auth membership management options",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "getAuthMembershipOptions",
        },
      }
    )
    .get(
      "/api/auth/members",
      async ({ query, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = ListAuthMembersQuerySchema.parse(query)
          const result = await host.auth.listMembers(caller, {
            limit: parseOptionalInt(parsed.limit),
            offset: parseOptionalInt(parsed.offset),
            order: parsed.order,
          })

          return jsonResponse(
            {
              members: result.members.map((member) => serializeMemberSummary(host.auth, member)),
              hasMore: result.hasMore,
              total: result.total,
            },
            200
          )
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        query: ListAuthMembersQuerySchema,
        response: {
          200: ListAuthMembersResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "List auth members",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "listAuthMembers",
        },
      }
    )
    .patch(
      "/api/auth/members/:userId",
      async ({ params, body, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const { userId } = AuthMemberParamsSchema.parse(params)
          const changes = UpdateAuthMemberBodySchema.parse(body)
          const result = await host.auth.updateMember(caller, { ...changes, userId })

          return jsonResponse({ member: serializeManagedMember(host.auth, result) }, 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthMemberParamsSchema,
        body: UpdateAuthMemberBodySchema,
        response: {
          200: UpdateAuthMemberResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Update an auth member's profile",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "updateAuthMember",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .patch(
      "/api/auth/members/:userId/groups",
      async ({ params, body, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsedParams = AuthMemberParamsSchema.parse(params)
          const parsed = UpdateAuthMemberGroupsBodySchema.parse(body)
          const result = await host.auth.updateMemberGroups(caller, {
            userId: parsedParams.userId,
            groupIds: parsed.groupIds,
          })

          return jsonResponse({ member: serializeManagedMember(host.auth, result) }, 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthMemberParamsSchema,
        body: UpdateAuthMemberGroupsBodySchema,
        response: {
          200: UpdateAuthMemberGroupsResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Update an auth member's groups",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "updateAuthMemberGroups",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/members/:userId/suspend",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = AuthMemberParamsSchema.parse(params)
          const result = await host.auth.suspendMember(caller, { userId: parsed.userId })

          return jsonResponse({ member: serializeManagedMember(host.auth, result) }, 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthMemberParamsSchema,
        response: {
          200: SuspendAuthMemberResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Suspend an auth member",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "suspendAuthMember",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/auth/members/:userId/reactivate",
      async ({ params, ...context }) => {
        try {
          const caller = requireUserCaller(context)
          const parsed = AuthMemberParamsSchema.parse(params)
          const result = await host.auth.reactivateMember(caller, { userId: parsed.userId })

          return jsonResponse({ member: serializeManagedMember(host.auth, result) }, 200)
        } catch (error) {
          return authRouteErrorResponse(error)
        }
      },
      {
        params: AuthMemberParamsSchema,
        response: {
          200: ReactivateAuthMemberResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
        detail: {
          summary: "Reactivate an auth member",
          tags: [OPENAPI_TAGS.membership.name],
          operationId: "reactivateAuthMember",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/auth/sign-in",
      async ({ body, request }) => {
        const strategy = host.auth.getStrategy()
        const authRedirect = resolveAuthRedirectContext(options, request, {
          returnTo: body.returnTo,
        })
        if (authRedirect instanceof Response) {
          return authRedirect
        }

        const authStorage = requireAuthStorage(host)

        if (isMagicLinkAuthStrategy(strategy)) {
          const pending = createMagicLinkPendingCredential()
          const result = await strategy.requestMagicLink({
            projectId: host.id,
            authStorage,
            email: body.email ?? "",
            returnTo: authRedirect.returnTo,
            requestOrigin: authRedirect.requestOrigin,
            requesterHash: pending.hash,
          })

          const response = await magicLinkRequestedResponse(options, authRedirect)
          // Same-device fast path: this browser keeps the preimage of the
          // `requester` hash embedded in the emailed callback URL, so opening
          // the link here signs in without the confirmation click. Always
          // answer with a pending cookie of identical shape (a missing
          // Set-Cookie for ineligible emails would leak which addresses can
          // sign in), but only rotate the stored secret when a link was
          // actually delivered — a rate-limited or skipped request must not
          // orphan the hash in the previously emailed, still-valid link.
          const existingPending = getCookie(request, MAGIC_LINK_PENDING_COOKIE_NAME)?.trim()
          response.headers.append(
            "set-cookie",
            callbackCookieHeader({
              request,
              host,
              name: MAGIC_LINK_PENDING_COOKIE_NAME,
              value: result.status === "sent" ? pending.secret : existingPending || pending.secret,
              maxAgeSeconds: magicLinkPendingCookieMaxAgeSeconds(strategy),
            })
          )
          return response
        }

        if (isOidcAuthStrategy(strategy)) {
          const result = await strategy.startOidcSignIn({
            projectId: host.id,
            authStorage,
            returnTo: authRedirect.returnTo,
            requestOrigin: authRedirect.requestOrigin,
          })
          return oidcSignInRedirect(request, host, result)
        }

        return strategyNotImplementedResponse("Sign-in is not implemented yet.")
      },
      {
        body: t.Object({
          email: t.Optional(t.String()),
          returnTo: t.Optional(t.String()),
        }),
        parse: "urlencoded",
        detail: { hide: true },
      }
    )
    .get(
      "/auth/sign-in",
      async ({ request }) => {
        const strategy = host.auth.getStrategy()
        const url = new URL(request.url)
        const authRedirect = resolveAuthRedirectContext(options, request, {
          returnTo: url.searchParams.get("returnTo"),
        })
        if (authRedirect instanceof Response) {
          return authRedirect
        }

        if (isMagicLinkAuthStrategy(strategy)) {
          return await signInFormResponse(options, authRedirect)
        }

        if (isOidcAuthStrategy(strategy)) {
          const result = await strategy.startOidcSignIn({
            projectId: host.id,
            authStorage: requireAuthStorage(host),
            returnTo: authRedirect.returnTo,
            requestOrigin: authRedirect.requestOrigin,
          })
          return oidcSignInRedirect(request, host, result)
        }

        return strategyNotImplementedResponse("Sign-in is not implemented yet.")
      },
      { detail: { hide: true } }
    )
    .get(
      "/auth/callback",
      async ({ request }) => {
        const strategy = host.auth.getStrategy()

        if (isMagicLinkAuthStrategy(strategy)) {
          const url = new URL(request.url)
          const magicLinkId = url.searchParams.get("magicLinkId")?.trim()
          const token = url.searchParams.get("token")?.trim()
          const authRedirectHint = resolveAuthExperienceRedirectHint(options, request)

          if (!magicLinkId || !token) {
            return await invalidMagicLinkResponse(options, authRedirectHint)
          }

          // Read-only peek so the page can greet the user by email and dead
          // links fail before the confirmation click. Email security scanners
          // (Safe Links, Avanan, Mimecast, ...) prefetch emailed URLs, so this
          // GET must not consume the single-use token — a scanner would
          // invalidate the link before the user ever opens it. The strategy
          // owns the validity rules (including token verification, so a bare
          // magicLinkId cannot disclose the account email).
          let email: string | undefined
          let firstSignIn = false
          if (strategy.peekMagicLink) {
            try {
              const peeked = await strategy.peekMagicLink({
                projectId: host.id,
                authStorage: requireAuthStorage(host),
                magicLinkId,
                token,
              })
              if (!peeked) {
                return await invalidMagicLinkResponse(options, authRedirectHint)
              }
              email = peeked.email
              firstSignIn = peeked.firstSignIn === true
            } catch (error) {
              logAuthCallbackError("Magic-link", error)
              return await authExperienceErrorResponse(options, authRedirectHint)
            }
          }

          // Same-device fast path: only the browser that requested this link
          // holds the preimage of the URL's `requester` hash, so it may sign in
          // straight from the navigation. Scanners and other browsers get the
          // confirmation page; POST /auth/callback completes the sign-in there.
          // The first sign-in of someone without a name always shows it, to ask for one.
          const requesterHash = url.searchParams.get("requester")?.trim()
          const pendingSecret = getCookie(request, MAGIC_LINK_PENDING_COOKIE_NAME)?.trim()
          if (
            !firstSignIn &&
            requesterHash &&
            pendingSecret &&
            matchesMagicLinkRequester(pendingSecret, requesterHash)
          ) {
            return completeMagicLinkCallback({
              host,
              options,
              request,
              magicLinkId,
              token,
              clearPendingCookie: true,
              authRedirectHint,
            })
          }

          return await magicLinkConfirmResponse(options, {
            magicLinkId,
            token,
            email,
            firstSignIn,
            authRedirect: authRedirectHint,
          })
        }

        if (isOidcAuthStrategy(strategy)) {
          const now = new Date()
          const sessionCredential = createSessionCredential()
          const device = resolveSessionDevice(request)
          const state = new URL(request.url).searchParams.get("state")

          let response: Response
          try {
            if (!state || !matchesOidcStateCookie(request, state)) {
              throw new Error(
                "[SixbServer] OIDC callback reached a browser that did not start this sign-in."
              )
            }
            const result = await host.auth.completeOidcSignIn({
              requestUrl: request.url,
              requestOrigin: options.resolveAuthRequestOrigin(request),
              session: {
                id: sessionCredential.sessionId,
                tokenHash: sessionCredential.tokenHash,
                createdAt: now,
                ...host.auth.createSessionDeadlines(now),
                ...device,
              },
            })

            response = sessionCallbackCompletionResponse({
              host,
              request,
              apiOrigin: options.resolveAuthRequestOrigin(request),
              sessionCredential,
              expiresAt: result.session.expiresAt,
              returnTo: result.returnTo,
            })
          } catch (error) {
            logAuthCallbackError("OIDC", error)
            response =
              error instanceof SignInRefusedError
                ? htmlMessageResponse(signInRefusalMessage(error), 403, "You can't sign in")
                : htmlMessageResponse("This sign-in attempt could not be completed.", 400)
          }
          // Completed or refused, this attempt is over for this browser.
          if (state) {
            response.headers.append(
              "set-cookie",
              callbackCookieHeader({
                request,
                host,
                name: oidcStateCookieName(state),
                value: "",
                maxAgeSeconds: 0,
              })
            )
          }
          return response
        }

        return strategyNotImplementedResponse("Auth callback is not implemented yet.")
      },
      { detail: { hide: true } }
    )
    .post(
      "/auth/callback",
      async ({ body, request }) => {
        const strategy = host.auth.getStrategy()

        if (!isMagicLinkAuthStrategy(strategy)) {
          return strategyNotImplementedResponse("Auth callback is not implemented yet.")
        }

        const magicLinkId = body.magicLinkId?.trim()
        const token = body.token?.trim()
        const authRedirectHint = resolveAuthExperienceRedirectHint(options, request)
        if (!magicLinkId || !token) {
          return await invalidMagicLinkResponse(options, authRedirectHint)
        }

        return completeMagicLinkCallback({
          host,
          options,
          request,
          magicLinkId,
          token,
          displayName: body.displayName,
          // Someone asked for their name confirms here even in the browser that asked for the link.
          clearPendingCookie: getCookie(request, MAGIC_LINK_PENDING_COOKIE_NAME) !== undefined,
          authRedirectHint,
        })
      },
      {
        body: t.Object({
          magicLinkId: t.Optional(t.String()),
          token: t.Optional(t.String()),
          // Asked on the confirmation page at the first sign-in of someone without a name.
          displayName: t.Optional(t.String()),
        }),
        parse: "urlencoded",
        detail: { hide: true },
      }
    )
}

const DEVICE_AUTHORIZATION_TTL_MS = 10 * 60 * 1000
const DEVICE_AUTHORIZATIONS_PER_ADDRESS = 10
const DEVICE_AUTHORIZATION_POLL_INTERVAL_SECONDS = 2
const DEVICE_USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789"

function hashDeviceCode(deviceCode: string): string {
  return createHash("sha256").update(deviceCode).digest("base64url")
}

function parseDeviceAuthorizationId(deviceCode: string): string | null {
  const separator = deviceCode.indexOf(".")
  if (separator <= 0 || separator !== deviceCode.lastIndexOf(".")) return null
  const id = deviceCode.slice(0, separator)
  return /^dva_[A-Za-z0-9-]+$/.test(id) ? id : null
}

function createDeviceUserCode(): string {
  const bytes = randomBytes(8)
  const characters = [...bytes].map(
    (value) => DEVICE_USER_CODE_ALPHABET[value % DEVICE_USER_CODE_ALPHABET.length]
  )
  return `${characters.slice(0, 4).join("")}-${characters.slice(4).join("")}`
}

function normalizeDeviceUserCode(value: string): string | null {
  const compact = value.toUpperCase().replaceAll(/[^A-Z0-9]/g, "")
  if (compact.length !== 8) return null
  return `${compact.slice(0, 4)}-${compact.slice(4)}`
}

// A browser that cannot finish a sign-in itself, such as one embedded in another program, waits on
// GET /auth/sign-in/device while a browser the user is signed in to approves it at /auth/device.
// This cookie holds its device code, so only the browser that started the request can collect the
// session: a link to someone else's pending page arrives without it, and one's own approved code
// cannot be planted in another browser.
const DEVICE_SIGN_IN_COOKIE_NAME = "sixb_device"

// SameSite=Lax, not Strict: an embedding shell may send the browser here from the app's origin.
function deviceSignInCookieHeader(params: {
  readonly request: Request
  readonly host: SixbHostView
  readonly value: string
  readonly maxAgeSeconds: number
}): string {
  const parts = [
    `${DEVICE_SIGN_IN_COOKIE_NAME}=${params.value}`,
    "Path=/auth/sign-in/device",
    "SameSite=Lax",
    "HttpOnly",
    `Max-Age=${params.maxAgeSeconds}`,
  ]
  if (shouldUseSecureCookies(params.request, params.host.auth.getCookieOptions())) {
    parts.push("Secure")
  }
  return parts.join("; ")
}

/** This page's own address, naming `userCode` or, with `null`, starting a new request. */
function deviceSignInPath(url: URL, userCode: string | null): string {
  const next = new URL(url)
  if (userCode) next.searchParams.set("user_code", userCode)
  else next.searchParams.delete("user_code")
  return `${next.pathname}${next.search}`
}

function deviceVerificationUrl(
  options: AuthRoutesOptions,
  request: Request,
  userCode: string
): string {
  const url = new URL("/auth/device", options.resolveAuthRequestOrigin(request))
  url.searchParams.set("user_code", userCode)
  return url.toString()
}

// Reloads itself instead of polling from a script, so the page stays script-free like the other
// auth pages; the reload that follows the approval is the request that signs the browser in.
function deviceSignInPendingResponse(userCode: string, verificationUrl: string): Response {
  return devicePageResponse(
    [
      deviceLinkEmblem("waiting", null),
      "<h1>Continue in your browser</h1>",
      "<p>Approve this sign-in from a browser where you are signed in. This page continues on its own.</p>",
      deviceUserCodeHtml(userCode),
      `<a class="button secondary" href="${escapeHtml(verificationUrl)}" target="_blank" rel="noopener">Open the approval page</a>`,
      '<p class="status">Waiting for approval</p>',
    ].join(""),
    {
      title: "Sign in",
      head: `<meta http-equiv="refresh" content="${DEVICE_AUTHORIZATION_POLL_INTERVAL_SECONDS}">`,
    }
  )
}

function devicePageResponse(
  body: string,
  options: { readonly status?: number; readonly title?: string; readonly head?: string } = {}
): Response {
  return new Response(
    authPageDocument(
      `<div class="device">${body}</div>`,
      options.title ?? "Authorize device",
      `${DEVICE_PAGE_STYLE}${options.head ?? ""}`
    ),
    {
      status: options.status ?? 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    }
  )
}

function expiredDeviceAuthorizationResponse(): Response {
  return devicePageResponse(
    [
      deviceTileEmblem("clock"),
      "<h1>This authorization has expired</h1>",
      "<p>Start the sign-in again on your device to get a new code.</p>",
    ].join(""),
    { status: 400 }
  )
}

function invalidDeviceAuthorizationResponse(): Response {
  return devicePageResponse(
    [
      deviceTileEmblem("alert"),
      "<h1>Invalid authorization</h1>",
      "<p>Check the code shown on your device and enter it again.</p>",
      '<a class="button" href="/auth/device">Enter the code</a>',
    ].join(""),
    { status: 400 }
  )
}

// Lucide's outlines, drawn inline so the pages keep loading nothing.
const DEVICE_ICONS = {
  monitor:
    '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  cross: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
} as const

function deviceIcon(name: keyof typeof DEVICE_ICONS): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${DEVICE_ICONS[name]}</svg>`
}

/** The device, the state of its link, and the account: initials, or a person when signed out. */
function deviceLinkEmblem(
  state: "waiting" | "approved" | "denied",
  initials: string | null
): string {
  const badge =
    state === "waiting"
      ? ""
      : `<span class="badge">${deviceIcon(state === "approved" ? "check" : "cross")}</span>`
  return [
    `<div class="emblem emblem-${state}" aria-hidden="true">`,
    `<span class="tile">${deviceIcon("monitor")}</span>`,
    `<span class="link">${badge}</span>`,
    `<span class="tile tile-account">${initials ? escapeHtml(initials) : deviceIcon("user")}</span>`,
    "</div>",
  ].join("")
}

function deviceTileEmblem(icon: keyof typeof DEVICE_ICONS): string {
  return `<div class="emblem" aria-hidden="true"><span class="tile">${deviceIcon(icon)}</span></div>`
}

/** One cell per character, so the code reads the same at a glance on both screens. */
function deviceUserCodeHtml(userCode: string): string {
  const cells = [...userCode].map((character) =>
    character === "-" ? '<span class="code-dash"></span>' : `<span>${escapeHtml(character)}</span>`
  )
  return [
    `<p class="sr-only">Code: ${escapeHtml(userCode)}</p>`,
    `<div class="code" aria-hidden="true">${cells.join("")}</div>`,
  ].join("")
}

function accountInitials(user: UserRecord): string {
  const words = (user.displayName?.trim() || user.email).split(/\s+/)
  const first = words[0] ?? ""
  const last = words.length > 1 ? (words.at(-1) ?? "") : ""
  return `${[...first][0] ?? ""}${[...last][0] ?? ""}`.toUpperCase()
}

// The pending cookie carries the preimage of the `requester` hash embedded in
// the emailed callback URL. Only the browser that requested the link holds it,
// so GET /auth/callback can distinguish that browser (sign in immediately) from
// scanners and other devices (confirmation page). It is an anti-burn shortcut,
// not an auth credential — the magic-link token still authenticates the sign-in.
const MAGIC_LINK_PENDING_COOKIE_NAME = "sixb_pending"
// Fallback when a strategy doesn't expose its link TTL; matches the default
// magic-link TTL. An expired cookie only costs the confirmation click.
const MAGIC_LINK_PENDING_COOKIE_FALLBACK_MAX_AGE_SECONDS = 15 * 60

function magicLinkPendingCookieMaxAgeSeconds(strategy: MagicLinkAuthStrategy): number {
  return strategy.magicLinkTtlMs && strategy.magicLinkTtlMs > 0
    ? Math.max(1, Math.trunc(strategy.magicLinkTtlMs / 1000))
    : MAGIC_LINK_PENDING_COOKIE_FALLBACK_MAX_AGE_SECONDS
}

function createMagicLinkPendingCredential(): {
  readonly secret: string
  readonly hash: string
} {
  const secret = randomBytes(32).toString("base64url")
  return { secret, hash: hashMagicLinkPendingSecret(secret) }
}

function hashMagicLinkPendingSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("base64url")
}

function matchesMagicLinkRequester(pendingSecret: string, requesterHash: string): boolean {
  const expected = Buffer.from(hashMagicLinkPendingSecret(pendingSecret))
  const provided = Buffer.from(requesterHash)
  return expected.length === provided.length && timingSafeEqual(expected, provided)
}

// SameSite=Lax, not Strict: the emailed link and the identity provider's redirect arrive as
// cross-site top-level navigations, and the cookie must accompany that GET.
function callbackCookieHeader(params: {
  readonly request: Request
  readonly host: SixbHostView
  readonly name: string
  readonly value: string
  readonly maxAgeSeconds: number
}): string {
  const parts = [
    `${params.name}=${params.value}`,
    "Path=/auth/callback",
    "SameSite=Lax",
    "HttpOnly",
    `Max-Age=${params.maxAgeSeconds}`,
  ]
  if (shouldUseSecureCookies(params.request, params.host.auth.getCookieOptions())) {
    parts.push("Secure")
  }
  return parts.join("; ")
}

// Shared by POST /auth/callback (confirmation click) and the same-device fast
// path on GET. Consumes the single-use token and mints the session cookies.
async function completeMagicLinkCallback(input: {
  readonly host: SixbHostView
  readonly options: AuthRoutesOptions
  readonly request: Request
  readonly magicLinkId: string
  readonly token: string
  readonly displayName?: string
  readonly clearPendingCookie?: boolean
  readonly authRedirectHint?: AuthRedirectContext
}): Promise<Response> {
  const now = new Date()
  const sessionCredential = createSessionCredential()
  const device = resolveSessionDevice(input.request)

  try {
    const result = await input.host.auth.completeMagicLinkSignIn({
      magicLinkId: input.magicLinkId,
      token: input.token,
      displayName: input.displayName,
      session: {
        id: sessionCredential.sessionId,
        tokenHash: sessionCredential.tokenHash,
        createdAt: now,
        ...input.host.auth.createSessionDeadlines(now),
        ...device,
      },
    })

    const response = sessionCallbackCompletionResponse({
      host: input.host,
      request: input.request,
      apiOrigin: input.options.resolveAuthRequestOrigin(input.request),
      sessionCredential,
      expiresAt: result.session.expiresAt,
      returnTo: result.returnTo,
    })
    if (input.clearPendingCookie) {
      response.headers.append(
        "set-cookie",
        callbackCookieHeader({
          request: input.request,
          host: input.host,
          name: MAGIC_LINK_PENDING_COOKIE_NAME,
          value: "",
          maxAgeSeconds: 0,
        })
      )
    }
    return response
  } catch {
    return await invalidMagicLinkResponse(input.options, input.authRedirectHint)
  }
}

// Binds an OIDC sign-in to the browser that started it: only that browser holds a cookie carrying
// the attempt's state, so the callback URL completes nowhere else. Each attempt has its own cookie,
// so a sign-in in another tab doesn't displace it. The name is a digest and the value is encoded
// because the strategy owns the state's format.
function oidcStateCookieName(state: string): string {
  return `sixb_oidc_${createHash("sha256").update(state).digest("base64url").slice(0, 22)}`
}

function oidcSignInRedirect(
  request: Request,
  host: SixbHostView,
  result: OidcStartSignInResult
): Response {
  const response = redirectResponse(result.redirectTo)
  response.headers.append(
    "set-cookie",
    callbackCookieHeader({
      request,
      host,
      name: oidcStateCookieName(result.state),
      value: encodeURIComponent(result.state),
      maxAgeSeconds: Math.max(0, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000)),
    })
  )
  return response
}

function matchesOidcStateCookie(request: Request, state: string): boolean {
  const held = getCookie(request, oidcStateCookieName(state))
  if (!held) return false
  const expected = Buffer.from(encodeURIComponent(state))
  const provided = Buffer.from(held)
  return expected.length === provided.length && timingSafeEqual(expected, provided)
}

function bearerTokensBody(
  tokens: { readonly accessToken: string; readonly refreshToken: string },
  bearer: { readonly accessExpiresAt: Date },
  issuedAt: Date
) {
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresIn: Math.round((bearer.accessExpiresAt.getTime() - issuedAt.getTime()) / 1000),
  }
}

// Client metadata for the active-sessions view. Display only; never used for authorization.
function resolveSessionDevice(request: Request): {
  readonly userAgent?: string
  readonly ipAddress?: string
} {
  return {
    userAgent: request.headers.get("user-agent")?.trim() || undefined,
    ipAddress: getRequestClientAddress(request),
  }
}

export function sessionCallbackCompletionResponse(input: {
  readonly host: SixbHostView
  readonly request: Request
  readonly apiOrigin: string
  readonly sessionCredential: ReturnType<typeof createSessionCredential>
  readonly expiresAt: Date
  readonly returnTo: string
}): Response {
  const cookieOptions = input.host.auth.getCookieOptions()
  const headers = new Headers({
    "cache-control": "no-store",
  })
  headers.append(
    "set-cookie",
    createSessionCookieHeader({
      request: input.request,
      value: input.sessionCredential.cookieValue,
      expiresAt: input.expiresAt,
      options: cookieOptions,
    })
  )
  headers.append(
    "set-cookie",
    createCsrfCookieHeader({
      request: input.request,
      value: generateCsrfToken(),
      expiresAt: input.expiresAt,
      options: cookieOptions,
    })
  )

  return authCallbackCompletionResponse(input.returnTo, headers, input.apiOrigin)
}

// OAuth and magic-link callbacks can arrive as a cross-site navigation, and a direct
// 3xx after setting SameSite=Strict cookies keeps the chained request cross-site — the
// cookies get dropped. That only matters when the return target is on the API origin
// itself (e.g. /docs); there, finish on a Sixb document first and navigate from it.
// Any other origin doesn't need our cookies on the navigation, so redirect straight
// through — the page the user is on (email client or the confirmation page with its
// loading button) stays visible until the app renders.
function authCallbackCompletionResponse(
  returnTo: string,
  headers: Headers,
  apiOrigin: string
): Response {
  if (!isSameOriginReturnTarget(returnTo, apiOrigin)) {
    headers.set("location", returnTo)
    return new Response(null, { status: 303, headers })
  }

  return authCallbackCompletionDocumentResponse(returnTo, headers)
}

function isSameOriginReturnTarget(returnTo: string, apiOrigin: string): boolean {
  try {
    return new URL(returnTo).origin === apiOrigin
  } catch {
    return true
  }
}

// `style-src 'unsafe-inline'` lets the shared auth-page stylesheet apply; the page
// stays script-free and everything else is locked down by `default-src 'none'`.
function authCallbackCompletionDocumentResponse(returnTo: string, headers: Headers): Response {
  headers.set("content-type", "text/html; charset=utf-8")
  headers.set(
    "content-security-policy",
    `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; navigate-to ${resolveNavigateToSources(
      returnTo
    )}`
  )
  headers.set("referrer-policy", "no-referrer")
  headers.set("x-content-type-options", "nosniff")

  return new Response(
    authPageDocument(
      [
        "<h1>Signing you in&hellip;</h1>",
        `<p>If you are not redirected automatically, <a href="${escapeHtml(returnTo)}">continue</a>.</p>`,
      ].join(""),
      "Signing in",
      [
        '<meta name="referrer" content="no-referrer">',
        `<meta http-equiv="refresh" content="0;url=${escapeHtml(returnTo)}">`,
      ].join("")
    ),
    {
      status: 200,
      headers,
    }
  )
}

function resolveAuthRedirectContext(
  options: AuthRoutesOptions,
  request: Request,
  input: Parameters<ResolveAuthRedirectContext>[1]
): AuthRedirectContext | Response {
  try {
    return options.resolveAuthRedirectContext(request, input)
  } catch (error) {
    if (error instanceof BrowserOriginError) {
      return htmlMessageResponse("This sign-in request is invalid.", 400)
    }

    throw error
  }
}

function resolveInvitationDeliveryContext(
  options: AuthRoutesOptions,
  request: Request,
  input: AuthInvitationRedirectInput
): AuthInvitationRedirectContext | Response {
  try {
    return options.resolveInvitationRedirectContext(request, input)
  } catch (error) {
    if (error instanceof BrowserOriginError) {
      return jsonResponse({ error: "Invitation return target is not allowed" }, 400)
    }

    throw error
  }
}

function resolveSessionCsrfToken(input: {
  readonly request: Request
  readonly cookieOptions: ResolvedCookieOptions
  readonly expiresAt: Date
}): { readonly token: string; readonly setCookie?: string } {
  const existing = getCookie(input.request, input.cookieOptions.csrfCookieName)
  if (existing) {
    return { token: existing }
  }

  const token = generateCsrfToken()
  return {
    token,
    setCookie: createCsrfCookieHeader({
      request: input.request,
      value: token,
      expiresAt: input.expiresAt,
      options: input.cookieOptions,
    }),
  }
}

function authSessionBody(
  host: SixbHostView,
  session: AuthenticatedAuthSession
): Omit<AuthenticatedAuthSessionResponse, "csrfToken"> {
  // The same policies and grants the pages' own routes check.
  const capabilities = host.auth.getMembershipCapabilities({ callerGroups: session.groupIds }).holds
  const authorization = host.auth.contextFromSession(session)
  return {
    authenticated: true,
    user: {
      id: session.user.id,
      email: session.user.email,
      displayName: session.user.displayName,
      avatarUrl: host.auth.avatarUrlOf(session.user),
      // Those the project defines, as an action's `user` has them: storage keeps the memberships of
      // a group the code removed.
      groupIds: session.groupIds.filter((id) => host.definitions.security.getGroupById(id)),
    },
    access: {
      members:
        capabilities.invite ||
        capabilities.editProfiles ||
        capabilities.assignGroups ||
        capabilities.suspend,
      serviceAccounts: capabilities.serviceAccounts,
      usage: isAllowed(authorization, { kind: "aiUsage.observe" }),
      activity: isAllowed(authorization, { kind: "activity.observe" }),
      console: isAllowed(authorization, { kind: "console.observe" }),
      logs: isAllowed(authorization, { kind: "logs.observe" }),
      // On a branch's app too: its bar offers Refresh to those who may refresh it in production.
      branches: isAllowed(authorization, { kind: "source.manage" }),
    },
    session: { id: session.session.id, expiresAt: toIsoString(session.session.expiresAt) },
  }
}

/**
 * No session. Says whether auth is on, so a browser shell knows whether to ask for sign-in. On a
 * branch there is no sign-in to ask for: people come in through the handover's one-time link.
 */
function signedOutSessionResponse(host: SixbHostView): Response {
  if (!host.branch) {
    return jsonResponse({ authenticated: false as const, authEnabled: host.auth.isEnabled() }, 200)
  }

  // Nobody signs in here but through whoever started the branch: the page says how to get back in.
  const runtime = branchRuntimeOf(host)
  const branch = {
    name: host.branch.name,
    onThisComputer: !runtime?.origin,
    productionUrl: runtime?.productionOrigin ?? null,
  }
  return jsonResponse({ authenticated: false as const, authEnabled: false, branch }, 200)
}

function authSessionJsonResponse(
  body: AuthenticatedAuthSessionResponse,
  setCookies: readonly string[]
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    [CSRF_TOKEN_RESPONSE_HEADER_NAME]: body.csrfToken,
  })
  for (const setCookie of setCookies) headers.append("set-cookie", setCookie)
  return jsonResponse(body, 200, headers)
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "cache-control": "no-store",
    },
  })
}

function strategyNotImplementedResponse(message: string): Response {
  return new Response(message, {
    status: 501,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

// Mirrors the app's design tokens (packages/ui/src/styles/globals.css) so the
// server-rendered auth pages feel familiar. Self-contained: no external CSS, and dark mode
// follows the system preference since these standalone pages have no client theme runtime.
const AUTH_PAGE_STYLE = `<style>
:root {
  color-scheme: light dark;
  --background: #fafafa;
  --foreground: #101010;
  --card: #ffffff;
  --primary: #0a0a0a;
  --primary-foreground: #ffffff;
  --border: #e2e2e2;
  --muted: #f4f4f4;
  --muted-foreground: #5f5f5f;
  --success: #16a34a;
  --ring: #0a0a0a;
  --radius: 0.5rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #0a0a0a;
    --foreground: #f4f4f4;
    --card: #141414;
    --primary: #f4f4f4;
    --primary-foreground: #0a0a0a;
    --border: #262626;
    --muted: #1c1c1c;
    --muted-foreground: #8a8a8a;
    --success: #22c55e;
    --ring: #f4f4f4;
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  font-family: "SF Pro Text", "SF Pro Display", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
  background: var(--background);
  color: var(--foreground);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
.shell {
  min-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
}
.card {
  width: 100%;
  max-width: 20rem;
  /* Nudge above dead-center so the form sits a touch higher on the page. */
  transform: translateY(-6vh);
}
h1 {
  margin: 0 0 0.5rem;
  font-size: 1.25rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}
p {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 0.875rem;
}
p strong {
  color: var(--foreground);
  font-weight: 500;
}
a {
  color: var(--foreground);
  text-underline-offset: 0.2em;
}
form { margin: 1.75rem 0 0; }
input[type="email"],
input[type="text"] {
  width: 100%;
  height: 2.5rem;
  padding: 0 0.875rem;
  font: inherit;
  font-size: 0.9375rem;
  color: var(--foreground);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 2px);
}
input[type="email"]::placeholder,
input[type="text"]::placeholder { color: var(--muted-foreground); }
input[type="email"]:focus,
input[type="text"]:focus {
  outline: none;
  border-color: var(--ring);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 18%, transparent);
}
button {
  width: 100%;
  height: 2.5rem;
  margin-top: 0.75rem;
  font: inherit;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--primary-foreground);
  background: var(--primary);
  border: none;
  border-radius: calc(var(--radius) - 2px);
  cursor: pointer;
}
button:hover:not(:disabled) { opacity: 0.9; }
button:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
button:disabled { cursor: default; }
.spinner {
  display: inline-block;
  width: 1rem;
  height: 1rem;
  vertical-align: -0.2em;
  border: 2px solid color-mix(in srgb, var(--primary-foreground) 35%, transparent);
  border-top-color: var(--primary-foreground);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
</style>`

// The device sign-in pages, centered on one picture: the device, the account, and the state of the
// link between them. Their animations stay on the 2-second cycle of the waiting page's reload, so
// each reload picks them up where the last one left off.
const DEVICE_PAGE_STYLE = `<style>
.device {
  --line: color-mix(in srgb, var(--muted-foreground) 55%, transparent);
  text-align: center;
}
.device h1 { margin-top: 1.5rem; }
.device h1,
.device p { text-wrap: balance; }
.device p strong { overflow-wrap: anywhere; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
.emblem {
  display: flex;
  align-items: center;
  justify-content: center;
}
.tile {
  display: grid;
  flex: none;
  place-items: center;
  width: 3rem;
  height: 3rem;
  color: var(--foreground);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 0.875rem;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.04), 0 6px 16px -8px rgb(0 0 0 / 0.14);
}
.tile svg { width: 1.375rem; height: 1.375rem; }
.tile-account {
  color: var(--primary-foreground);
  background: var(--primary);
  border-color: var(--primary);
  font-size: 0.9375rem;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.link {
  position: relative;
  width: 4rem;
  height: 1px;
  margin: 0 0.5rem;
  background: linear-gradient(to right, var(--line) 50%, transparent 0) 50% 0 / 6px 1px repeat-x;
}
.emblem-waiting .link::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 0;
  width: 5px;
  height: 5px;
  margin: -2.5px 0 0 -2.5px;
  background: var(--foreground);
  border-radius: 50%;
  animation: travel 2s cubic-bezier(0.45, 0, 0.55, 1) infinite;
}
.emblem-approved .link { background: var(--success); }
.badge {
  position: absolute;
  top: 50%;
  left: 50%;
  display: grid;
  place-items: center;
  width: 1.5rem;
  height: 1.5rem;
  margin: -0.75rem 0 0 -0.75rem;
  border-radius: 50%;
  box-shadow: 0 0 0 4px var(--background);
  animation: pop 0.5s 0.15s cubic-bezier(0.34, 1.56, 0.64, 1) both;
}
.badge svg { width: 0.875rem; height: 0.875rem; stroke-width: 3; }
.badge path {
  stroke-dasharray: 24;
  stroke-dashoffset: 24;
  animation: draw 0.35s 0.4s ease-out forwards;
}
.emblem-approved .badge { color: #ffffff; background: var(--success); }
.emblem-denied .badge {
  color: var(--muted-foreground);
  background: var(--muted);
  box-shadow: 0 0 0 4px var(--background), inset 0 0 0 1px var(--border);
}
.code {
  display: grid;
  grid-template-columns: repeat(4, 1fr) 0.75rem repeat(4, 1fr);
  gap: 0.25rem;
  margin-top: 1.5rem;
}
.code span {
  display: grid;
  place-items: center;
  height: 2.75rem;
  font-family: "SF Mono", "Geist Mono", "JetBrains Mono", ui-monospace, monospace;
  font-size: 1.125rem;
  font-weight: 500;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 2px);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);
}
.code .code-dash {
  align-self: center;
  height: 2px;
  background: var(--border);
  border: 0;
  border-radius: 1px;
  box-shadow: none;
}
.hint { margin-top: 0.875rem; font-size: 0.8125rem; }
.details {
  margin: 1.5rem 0 0;
  padding: 0 0.875rem;
  text-align: left;
  font-size: 0.8125rem;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.details div {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.625rem 0;
}
.details div + div { border-top: 1px solid var(--border); }
.details dt { flex: none; color: var(--muted-foreground); }
.details dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.device form { margin-top: 1.5rem; }
.device input.code-input {
  height: 3rem;
  font-family: "SF Mono", "Geist Mono", "JetBrains Mono", ui-monospace, monospace;
  font-size: 1.25rem;
  font-weight: 500;
  text-align: center;
  /* Letter spacing trails the last character; the indent balances it. */
  text-indent: 0.2em;
  letter-spacing: 0.2em;
  text-transform: uppercase;
}
.device input.code-input::placeholder {
  color: color-mix(in srgb, var(--muted-foreground) 50%, transparent);
}
.actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.5rem;
}
.actions button { margin-top: 0; }
.button {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 2.5rem;
  margin-top: 1.5rem;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--primary-foreground);
  text-decoration: none;
  background: var(--primary);
  border-radius: calc(var(--radius) - 2px);
}
.button:hover { opacity: 0.9; }
.button:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.device button,
.button { transition: opacity 0.15s, background-color 0.15s, transform 0.1s; }
.device button:active,
.button:active { transform: scale(0.98); }
.secondary {
  color: var(--foreground);
  background: var(--card);
  border: 1px solid var(--border);
}
.secondary:hover:not(:disabled) { opacity: 1; background: var(--muted); }
.footnote { margin-top: 1.25rem; font-size: 0.75rem; }
.status {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 1.25rem;
  font-size: 0.8125rem;
}
.status::before {
  content: "";
  width: 0.375rem;
  height: 0.375rem;
  background: currentColor;
  border-radius: 50%;
  animation: pulse 2s ease-in-out infinite;
}
@keyframes travel {
  0% { opacity: 0; transform: translateX(0); }
  20%, 80% { opacity: 1; }
  100% { opacity: 0; transform: translateX(4rem); }
}
@keyframes pop {
  from { opacity: 0; transform: scale(0.4); }
  to { opacity: 1; transform: scale(1); }
}
@keyframes draw { to { stroke-dashoffset: 0; } }
@keyframes pulse { 50% { opacity: 0.3; } }
@media (prefers-reduced-motion: reduce) {
  .emblem-waiting .link::after { display: none; }
  .badge,
  .badge path,
  .status::before { animation: none; }
  .badge path { stroke-dashoffset: 0; }
}
</style>`

function authPageDocument(body: string, title = "Sign in", head = ""): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    AUTH_PAGE_STYLE,
    head,
    "</head>",
    "<body>",
    '<main class="shell">',
    '<section class="card">',
    body,
    "</section>",
    "</main>",
    "</body>",
    "</html>",
  ].join("")
}

function authPageResponse(body: string, status = 200): Response {
  return new Response(authPageDocument(body), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

async function signInFormResponse(
  options: AuthRoutesOptions,
  context: AuthRedirectContext
): Promise<Response> {
  return (
    (await customAuthExperienceResponse(options.authExperience, {
      state: { kind: "signIn" },
      signInUrl: authExperienceSignInUrl(context),
      submission: {
        kind: "requestMagicLink",
        action: "/auth/sign-in",
        fields: { returnTo: context.returnTo },
      },
      // Native POST forms inherit the document's referrer policy when
      // constructing their Origin header. `no-referrer` produces
      // `Origin: null`, which the API origin guard correctly rejects.
      referrerPolicy: "same-origin",
    })) ??
    authPageResponse(
      [
        "<h1>Sign in</h1>",
        "<p>We'll email you a sign-in link.</p>",
        '<form method="post" action="/auth/sign-in">',
        `<input type="hidden" name="returnTo" value="${escapeHtml(context.returnTo)}">`,
        '<input name="email" type="email" autocomplete="email" placeholder="you@example.com" aria-label="Email address" required autofocus>',
        '<button type="submit">Send sign-in link</button>',
        "</form>",
      ].join("")
    )
  )
}

async function magicLinkRequestedResponse(
  options: AuthRoutesOptions,
  context: AuthRedirectContext
): Promise<Response> {
  return (
    (await customAuthExperienceResponse(options.authExperience, {
      state: { kind: "checkEmail" },
      signInUrl: authExperienceSignInUrl(context),
    })) ??
    htmlMessageResponse(
      "If this email can sign in, we sent a link. Check your inbox to continue.",
      200,
      "Check your email"
    )
  )
}

async function invalidMagicLinkResponse(
  options: AuthRoutesOptions,
  context: AuthRedirectContext | undefined
): Promise<Response> {
  if (context) {
    const custom = await customAuthExperienceResponse(options.authExperience, {
      state: { kind: "invalidLink" },
      signInUrl: authExperienceSignInUrl(context),
      status: 400,
    })
    if (custom) return custom
  }

  return htmlMessageResponse("This sign-in link is invalid or expired.", 400)
}

async function authExperienceErrorResponse(
  options: AuthRoutesOptions,
  context: AuthRedirectContext | undefined
): Promise<Response> {
  if (context) {
    const custom = await customAuthExperienceResponse(options.authExperience, {
      state: { kind: "error" },
      signInUrl: authExperienceSignInUrl(context),
      status: 500,
    })
    if (custom) return custom
  }

  return await invalidMagicLinkResponse(options, undefined)
}

function authExperienceSignInUrl(context: AuthRedirectContext): string {
  const params = new URLSearchParams({ returnTo: context.returnTo })
  return `/auth/sign-in?${params.toString()}`
}

// A magic link's own page carries no return target, so the app's custom pages get the app's home.
function resolveAuthExperienceRedirectHint(
  options: AuthRoutesOptions,
  request: Request
): AuthRedirectContext | undefined {
  const context = resolveInvitationDeliveryContext(options, request, {})
  return context instanceof Response ? undefined : context
}

// Deliberately a plain form with no auto-submit: link scanners that execute
// pages headlessly still won't press the button, so the token survives until a
// person clicks Continue. The extra click also keeps the link reusable when a
// phone opens it in a preview or hands it to a different default browser. The
// inline script never submits anything — it only turns the clicked button into
// a disabled spinner. The form POST is a normal navigation, so this page stays
// visible (spinner and all) until the server responds; the pageshow handler
// resets the button when the page is restored from the back/forward cache.
async function magicLinkConfirmResponse(
  options: AuthRoutesOptions,
  input: {
    readonly magicLinkId: string
    readonly token: string
    // Absent when the strategy doesn't support the read-only peek.
    readonly email?: string
    // The first sign-in of someone without a name, so the page asks for it.
    readonly firstSignIn: boolean
    readonly authRedirect?: AuthRedirectContext
  }
): Promise<Response> {
  if (input.authRedirect) {
    const custom = await customAuthExperienceResponse(options.authExperience, {
      state: {
        kind: "confirm",
        ...(input.email ? { email: input.email } : {}),
        ...(input.firstSignIn ? { firstSignIn: true } : {}),
      },
      signInUrl: authExperienceSignInUrl(input.authRedirect),
      submission: {
        kind: "confirmSignIn",
        action: "/auth/callback",
        fields: {
          magicLinkId: input.magicLinkId,
          token: input.token,
        },
      },
      referrerPolicy: "same-origin",
      // The callback POST is same-origin, but its successful 303 continues to
      // the validated custom-app origin. CSP applies form-action across that
      // redirect chain, so permit that exact origin for this state only.
      formActionOrigins: [new URL(input.authRedirect.returnTo).origin],
    })
    if (custom) return custom
  }

  return confirmPageResponse({
    action: "/auth/callback",
    lead: input.email
      ? `<p>You're signing in as <strong>${escapeHtml(input.email)}</strong>.</p>`
      : "<p>Click continue to finish signing in.</p>",
    fields: { magicLinkId: input.magicLinkId, token: input.token },
    // The server drops a name it refuses here without a word, so the field stops at the limit.
    // Settings › Personal shows the server's error instead, so its field has no cap.
    ...(input.firstSignIn
      ? {
          input:
            '<input name="displayName" type="text" autocomplete="name" maxlength="100" placeholder="Your name (optional)" aria-label="Your name (optional)" autofocus>',
        }
      : {}),
  })
}

/**
 * A branch's sign-in page: the magic link's own confirm page, for the one-time code production
 * handed over, posted as the page loads. Only the POST spends the code, so a browser that loads the
 * link twice, as one does when a service worker's navigation preload goes unused, still signs in
 * once. Production opens the link in the person's own tab, never in an email a link scanner reads,
 * so nobody has to press Continue.
 */
export function branchSignInPageResponse(input: {
  readonly action: string
  readonly code: string
}): Response {
  return confirmPageResponse({
    action: input.action,
    lead: "<p>Signing you in to this branch.</p>",
    fields: { code: input.code },
    autoSubmit: true,
  })
}

/**
 * Sign-in's confirm page: a form that posts one-time `fields` to `action`, its button turned into
 * a spinner once pressed. `autoSubmit` presses it as the page loads, after taking the fields out of
 * the address, so going back to the page never posts a spent one.
 */
function confirmPageResponse(input: {
  readonly action: string
  /** What the page says above the button, as HTML. */
  readonly lead: string
  readonly fields: Readonly<Record<string, string>>
  /** A field the person fills in, as HTML. */
  readonly input?: string
  readonly autoSubmit?: boolean
}): Response {
  const response = authPageResponse(
    [
      "<h1>Sign in</h1>",
      input.lead,
      `<form method="post" action="${escapeHtml(input.action)}" id="confirm">`,
      ...Object.entries(input.fields).map(
        ([name, value]) =>
          `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`
      ),
      input.input ?? "",
      '<button type="submit" id="confirm-button">Continue</button>',
      "</form>",
      "<script>",
      '(function () {var form = document.getElementById("confirm");',
      'var button = document.getElementById("confirm-button");',
      'form.addEventListener("submit", function () {',
      "button.disabled = true;",
      'button.setAttribute("aria-busy", "true");',
      'button.innerHTML = \'<span class="spinner" aria-hidden="true"></span>\';',
      "});",
      'window.addEventListener("pageshow", function (event) {',
      "if (!event.persisted) return;",
      "button.disabled = false;",
      'button.removeAttribute("aria-busy");',
      'button.textContent = "Continue";',
      "});",
      input.autoSubmit
        ? 'history.replaceState(null, "", location.pathname);form.requestSubmit();'
        : "",
      "})();",
      "</script>",
    ].join("")
  )
  // The single-use token is in this page's URL; keep it out of cross-origin
  // referrers. Must stay `same-origin`, not `no-referrer` — a no-referrer policy
  // makes browsers send `Origin: null` on the form POST, which the browser-origin
  // guard rejects before the callback route runs.
  response.headers.set("referrer-policy", "same-origin")
  return response
}

function resolveNavigateToSources(returnTo: string): string {
  try {
    return `'self' ${new URL(returnTo).origin}`
  } catch {
    return "'self'"
  }
}

export function htmlMessageResponse(message: string, status = 200, heading?: string): Response {
  return authPageResponse(
    [heading ? `<h1>${escapeHtml(heading)}</h1>` : "", `<p>${escapeHtml(message)}</p>`].join(""),
    status
  )
}

function requireAuthStorage(host: SixbHostView): AuthStorage {
  if (!host.storage.auth) {
    throw new Error("[SixbServer] Auth storage is required for auth routes.")
  }

  return host.storage.auth
}

function serializeGroupOption(group: GroupDefinition) {
  return {
    id: group.id,
    ...(group.label !== undefined ? { label: group.label } : {}),
    ...(group.description !== undefined ? { description: group.description } : {}),
  }
}

function serializeUserAttribute({ id, schema, label, description }: UserAttributeDefinition) {
  return {
    id,
    schema,
    ...(label === undefined ? {} : { label }),
    ...(description === undefined ? {} : { description }),
  }
}

function serializeAccessToken(
  accessToken: AccessTokenRecord,
  options: { readonly subjectLabel?: string } = {}
) {
  const now = Date.now()
  const status = accessToken.revokedAt
    ? "revoked"
    : accessToken.expiresAt.getTime() <= now
      ? "expired"
      : "active"

  return {
    id: accessToken.id,
    name: accessToken.name,
    kind: accessToken.kind,
    status,
    subject: { type: accessToken.subject.type, id: accessToken.subject.id },
    subjectLabel: options.subjectLabel,
    groupIds: accessToken.groupIds ? [...accessToken.groupIds] : undefined,
    createdAt: toIsoString(accessToken.createdAt),
    expiresAt: toIsoString(accessToken.expiresAt),
    revokedAt: accessToken.revokedAt ? toIsoString(accessToken.revokedAt) : undefined,
    lastUsedAt: accessToken.lastUsedAt ? toIsoString(accessToken.lastUsedAt) : undefined,
    lastUsedUserAgent: accessToken.lastUsedUserAgent,
    lastUsedIpAddress: accessToken.lastUsedIpAddress,
  }
}

function serializeServiceAccount(
  serviceAccount: ServiceAccountRecord,
  groupIds: readonly string[]
) {
  return {
    id: serviceAccount.id,
    name: serviceAccount.name,
    description: serviceAccount.description,
    status: serviceAccount.status,
    groupIds: [...groupIds],
    createdAt: toIsoString(serviceAccount.createdAt),
    updatedAt: toIsoString(serviceAccount.updatedAt),
  }
}

function parseRequiredFutureDate(value: string): Date {
  const date = parseDate(value)
  if (!date) {
    throw new Error("Expiration is required.")
  }

  if (date.getTime() <= Date.now()) {
    throw new Error("Expiration must be in the future.")
  }

  return date
}

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

// Management routes act for the caller the guard resolved: a browser session, or a personal access
// token on bearer routes. Service-account tokens are runtime credentials and must not mint or
// manage further credentials. The route's catch maps these errors to 401 and 403.
function requireUserCaller(context: unknown): AuthenticatedUserRequestSession {
  const caller = requestCaller(context)
  if (!caller) {
    throw new AuthRuntimeError("authentication_required", "Authentication required")
  }
  if (!("user" in caller)) {
    throw new AuthRuntimeError("authorization_denied", "User authentication is required")
  }
  return caller
}

// Session management routes are cookie-only; the guard rejects tokens before they get here.
function requireSessionCaller(context: unknown): AuthenticatedAuthSession | Response {
  const caller = requestCaller(context)
  return caller?.credentialSource === "session"
    ? caller
    : jsonResponse({ error: "Authentication required" }, 401)
}

// Ending the session behind this request also clears its cookies.
function signedOutResponse(
  request: Request,
  cookieOptions: ResolvedCookieOptions,
  body: Record<string, unknown>
): Response {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" })
  headers.append("set-cookie", clearSessionCookieHeader({ request, options: cookieOptions }))
  headers.append("set-cookie", clearCsrfCookieHeader({ request, options: cookieOptions }))
  return new Response(JSON.stringify(body), { status: 200, headers })
}

function serializeInvitation(invitation: InvitationRecord) {
  return {
    id: invitation.id,
    email: invitation.email,
    groupIds: [...invitation.groupIds],
    status: invitation.status,
    createdAt: toIsoString(invitation.createdAt),
    updatedAt: toIsoString(invitation.updatedAt),
    expiresAt: toIsoString(invitation.expiresAt),
    acceptedAt: invitation.acceptedAt ? toIsoString(invitation.acceptedAt) : undefined,
    revokedAt: invitation.revokedAt ? toIsoString(invitation.revokedAt) : undefined,
  }
}

function serializeInvitationDelivery(delivery: InviteDeliveryResult) {
  return {
    status: delivery.status,
    ...(delivery.link
      ? {
          link: {
            url: delivery.link.url,
            expiresAt: delivery.link.expiresAt ? toIsoString(delivery.link.expiresAt) : undefined,
          },
        }
      : {}),
  }
}

function serializeMemberSummary(auth: SixbHostView["auth"], member: MemberSummary) {
  return {
    ...serializeManagedMember(auth, member),
    managedAttributeIds: [...member.managedAttributeIds],
    capabilities: member.capabilities,
    ...(member.lastActiveAt ? { lastActiveAt: toIsoString(member.lastActiveAt) } : {}),
  }
}

function serializeManagedMember(
  auth: SixbHostView["auth"],
  member: Pick<MemberSummary, "user" | "groupIds" | "managedGroupIds">
) {
  return {
    user: serializeMemberUser(auth, member.user),
    groupIds: [...member.groupIds],
    managedGroupIds: [...member.managedGroupIds],
  }
}

function serializeOwnProfile(own: OwnProfile) {
  return { profile: own.profile, managedFields: [...own.managedFields] }
}

function serializeMemberUser(auth: SixbHostView["auth"], user: UserRecord) {
  return {
    ...auth.profileOf(user),
    ...(user.joinedAt ? { joinedAt: toIsoString(user.joinedAt) } : {}),
    createdAt: toIsoString(user.createdAt),
    updatedAt: toIsoString(user.updatedAt),
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

function authRouteErrorResponse(error: unknown): Response {
  if (error instanceof AuthRuntimeError) {
    if (error.code === "authentication_required") {
      return jsonResponse({ error: error.message }, 401)
    }

    if (error.code === "authorization_denied") {
      return jsonResponse({ error: error.message }, 403)
    }

    if (error.code === "invalid_auth_input") {
      return jsonResponse({ error: error.message }, 400)
    }

    if (error.code === "rate_limited") {
      return jsonResponse({ error: error.message }, 429)
    }

    return jsonResponse({ error: error.message }, 500)
  }

  if (error instanceof AuthStorageError) {
    if (error.code === "device_authorization_limit_exceeded") {
      return jsonResponse({ error: error.message }, 429)
    }
    if (
      error.code === "missing_invitation" ||
      error.code === "missing_access_token" ||
      error.code === "missing_service_account" ||
      error.code === "missing_user"
    ) {
      return jsonResponse({ error: error.message }, 404)
    }

    return jsonResponse({ error: error.message }, 400)
  }

  if (error instanceof RequestBodyTooLargeError) {
    return jsonResponse({ error: error.message }, 413)
  }

  if (error instanceof Error) {
    const status =
      error.message.startsWith("Invalid date:") ||
      error.message.startsWith("Invalid integer:") ||
      error.message.startsWith("Expiration ")
        ? 400
        : 500
    return jsonResponse({ error: error.message }, status)
  }

  return jsonResponse({ error: String(error) }, 500)
}

function signInRefusalMessage(error: SignInRefusedError): string {
  const who = error.email ?? "This account"
  switch (error.reason) {
    case "not_invited":
      return `${who} hasn't been invited. Ask an administrator to invite this address.`
    case "suspended":
      return `${who} has been suspended. Ask an administrator to reactivate it.`
    case "domain_not_allowed":
      return `${who} isn't on a domain that can sign in here.`
    case "no_trusted_address":
      return "Your identity provider didn't share an email address this app trusts. Ask an administrator to check the sign-in setup."
  }
}

function logAuthCallbackError(kind: string, error: unknown): void {
  // A provider that vouches for no address is a setup mistake nobody signing in can fix, so it is
  // logged even without SIXB_AUTH_DEBUG.
  const setupMistake = error instanceof SignInRefusedError && error.reason === "no_trusted_address"
  if (
    !setupMistake &&
    process.env.NODE_ENV !== "development" &&
    process.env.SIXB_AUTH_DEBUG !== "1"
  ) {
    return
  }

  const detail =
    error instanceof AuthStorageError
      ? `${error.name}(${error.code}): ${error.message}`
      : error instanceof SignInRefusedError
        ? `${error.name}(${error.reason}): ${error.message}`
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)

  console.error(`[SixbServer] ${kind} auth callback failed: ${detail}`)
}

function jsonResponse(body: unknown, status: number, headersInit?: HeadersInit): Response {
  const headers = new Headers(headersInit)
  headers.set("content-type", headers.get("content-type") ?? "application/json; charset=utf-8")
  headers.set("cache-control", headers.get("cache-control") ?? "no-store")

  return new Response(JSON.stringify(body), {
    status,
    headers,
  })
}
