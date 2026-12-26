import { cors } from "@elysiajs/cors"
import { openapi } from "@elysiajs/openapi"
import type { OntologyMaintenanceHandle, SixbHostView } from "@sixb/core"
import { MAX_FILE_UPLOAD_BYTES } from "@sixb/core/blob-storage"
import { ACTION_RUN_DRAIN_TIMEOUT_MS } from "@sixb/core/internal/actions"
import { bindAgentRunRequestExecution } from "@sixb/core/internal/agent-execution"
import { ARTIFACT_FRAME_ROUTE_PREFIX } from "@sixb/core/internal/artifacts/frames"
import { CSRF_HEADER_NAME, setRequestClientAddress } from "@sixb/core/internal/auth"
import {
  assertPreviewSiteApart,
  branchRuntimeOf,
  PREVIEW_DOMAIN_ENV,
} from "@sixb/core/internal/branches"
import { moveOutboxBeforeStart } from "@sixb/core/internal/events"
import { isSixbServerPath } from "@sixb/core/internal/http"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import { findDatasetIngestRuntime, setApiPublicOrigin } from "@sixb/core/internal/runtime"
import { checkPipelineMarkings, warmAppliedMarkings } from "@sixb/core/internal/security"
import type { Server, ServerWebSocket } from "bun"
import { Elysia, ParseError } from "elysia"
import { websocket as elysiaWebSocket } from "elysia/ws"
import {
  type AuthInvitationRedirectContext,
  type AuthInvitationRedirectInput,
  createApiBrowserAuthContextResolver,
  createApiBrowserAuthRedirectContextResolver,
  isAllowedApiBrowserOrigin,
  type RequestAuthContext,
  type ResolveAuthRedirectContext,
  type ResolvedSixbApiBrowserPolicy,
  type ResolveRequestAuthContext,
  resolveApiBrowserInvitationRedirectContext,
  resolveApiBrowserPolicy,
  resolveApiBrowserPublicOrigin,
  type SixbApiBrowserPolicy,
  shareOriginOf,
} from "./auth/browser-origin"
import {
  type ClientAddressResolver,
  createClientAddressResolver,
  PRIVATE_NETWORKS,
} from "./auth/client-address"
import { CSRF_TOKEN_RESPONSE_HEADER_NAME } from "./auth/csrf"
import type { SixbAuthExperienceOptions } from "./auth/experience"
import { ServerAuthGuard } from "./auth/guard"
import { jsonForbiddenResponse } from "./auth/responses"
import { type RunTokenDecision, requestRunToken, resolveRunTokenRequest } from "./auth/run-token"
import { SESSION_ACTIVITY_HEADER_NAME } from "./auth/session-activity"
import { createSessionRenewalCookieHeaders } from "./auth/session-cookies"
import {
  SHARED_ACCESS_GRANT_HEADER_NAME,
  SharedAccessBoundary,
  type SixbSharedAccessOptions,
} from "./auth/shared-access"
import { NamedOpenApiSchemas, openApiJsonSchema } from "./openapi/components"
import {
  SIXB_ACCESS_TOKEN_SECURITY_SCHEME,
  SIXB_ACCESS_TOKEN_SECURITY_SCHEME_ID,
  SIXB_CSRF_SECURITY_SCHEME,
  SIXB_CSRF_SECURITY_SCHEME_ID,
  SIXB_SESSION_SECURITY_REQUIREMENT,
  SIXB_SESSION_SECURITY_SCHEME,
  SIXB_SESSION_SECURITY_SCHEME_ID,
  SIXB_SHARED_GRANT_SECURITY_SCHEME,
  SIXB_SHARED_GRANT_SECURITY_SCHEME_ID,
} from "./openapi/security"
import { OPENAPI_DOCUMENT_TAGS } from "./openapi/tags"
import { registerHttpRoutes } from "./registerRoutes"
import { agentRunSessionHandler } from "./routes/agent-runners"
import { registerAuthRoutes } from "./routes/auth"
import { registerBranchHandoverRoutes } from "./routes/branch-handover"
import { BranchPreview, PreviewSocket } from "./routes/branch-preview"
import { registerWebhookRoutes } from "./routes/webhooks"
import { registerWebSocketRoutes } from "./routes/ws"
import { ObjectQueryOpenApiSchemas } from "./schemas/objects"
import { closeAfterOwnTimeout, serverForApp } from "./utils/idle-timeout"
import {
  declaredBodyTooLarge,
  limitRequestBody,
  RequestBodyTooLargeError,
} from "./utils/request-body"
import {
  markRequestAuthorized,
  type SixbRequestTimingOptions,
  timeRequest,
} from "./utils/request-timing"

const API_DESCRIPTION = [
  "The HTTP API of a Sixb project: its ontology, data, Agent, and content.",
  "Browsers authenticate with the session cookie and send the CSRF header on every write. " +
    "Scripts and services send an access token, on the operations that accept one.",
  "Live updates stream over WebSockets, which this reference does not list: " +
    "`/ws/events`, `/ws/logs`, `/ws/agents`, and `/ws/artifacts`.",
].join("\n\n")

// Clients send only subscription messages; Bun's default would buffer up to 16 MB for one.
export const MAX_WEBSOCKET_MESSAGE_BYTES = 64 * 1024
/** RFC 6455 Service Restart: tells clients to hand off immediately to the new release. */
const SERVICE_RESTART_CLOSE_CODE = 1012

export interface SixbWebAppAttachRuntime {
  /** Loopback URL where this server listens, for dev HTML bundle self-fetches. */
  readonly internalOrigin: string
  /** Re-applies the server's routes after an in-place dev rebuild. */
  reload(): void
}

/**
 * A browser app served on the API's `Bun.serve`, its port and its origin: the built app in
 * production, the dev bundle in `sixb dev`. It answers every path that is not the server's
 * (`isSixbServerPath`), and whoever made it stops it after the server.
 */
export interface SixbWebAppMount {
  /** Turns on Bun's development bundling and hot reload for the whole server. */
  readonly development?: boolean
  /**
   * Routes Bun matches before `fetch`, so ahead of every check on the request's host: for the dev
   * bundle, which needs them. A branch serving this computer only refuses them, and one on a
   * server path is left out.
   */
  routes?(): NonNullable<Parameters<typeof Bun.serve>[0]["routes"]>
  fetch(request: Request): Response | Promise<Response>
  /** Called once the server listens, with where it can reach itself and how to reload routes. */
  attach?(runtime: SixbWebAppAttachRuntime): void | Promise<void>
}

export interface SixbServerOptions {
  host: SixbHostView
  port?: number
  hostname?: string
  quiet?: boolean
  browser: SixbApiBrowserPolicy
  /** Optional browser app served on the same port and origin as the API. */
  webApp?: SixbWebAppMount
  /** Optional custom-app auth bundle mounted under the API's `/auth` routes. */
  authExperience?: SixbAuthExperienceOptions
  /** Optional server limits for short-lived shared-access sessions. */
  sharedAccess?: SixbSharedAccessOptions
  /**
   * Proxies whose `x-forwarded-for` entries identify the client: IP addresses, CIDR ranges, or
   * `"private"` for loopback, private, and link-local networks. Defaults to `["private"]`.
   */
  trustedProxies?: readonly string[]
  /** Where requests spend their time: a `Server-Timing` header and a log of slow requests. */
  timing?: SixbRequestTimingOptions
  /**
   * Whether this server delivers the events a commit left undelivered and purges expired records,
   * every minute. Defaults to true; set it to false when an orchestrator runs for the project.
   * Schedules, jobs and agent repairs run only in the orchestrator.
   */
  ontologyMaintenance?: boolean
  /**
   * Whether `sixb.datasets.ingest` in this server writes what it stored before it returns, as no
   * worker will. Defaults to true; set it to false when a lake worker runs for the project.
   */
  ingestFlush?: boolean
  /**
   * Whether the project runs in other processes too: its workers, or more servers. They then reach
   * this one through the project's broker, and what a broker in their own memory keeps from it is
   * read again from storage. Defaults to false.
   */
  otherProcesses?: boolean
}

export interface SixbServerStopOptions {
  /**
   * How long in-flight HTTP requests may take to finish before remaining connections are closed.
   * Defaults to 65 seconds, matching the Action drain window; `0` closes them at once. A stop
   * called while another one drains joins it, and a shorter timeout brings its deadline closer.
   */
  readonly timeoutMs?: number
}

export function createSixbServer(options: SixbServerOptions): SixbServer {
  return new SixbServer(options)
}

export class SixbServer {
  private readonly hostRuntime: SixbHostView
  private readonly port: number
  private readonly hostname: string
  private readonly quiet: boolean
  private readonly apiBrowserPolicy: ResolvedSixbApiBrowserPolicy
  private readonly authContextResolver: ResolveRequestAuthContext
  private readonly authRedirectContextResolver: ResolveAuthRedirectContext
  private readonly webApp?: SixbWebAppMount
  private readonly authExperience?: SixbAuthExperienceOptions
  private readonly sharedAccessOptions: SixbSharedAccessOptions
  private readonly resolveClientAddress: ClientAddressResolver
  private readonly timing: SixbRequestTimingOptions
  private app: SixbApp | null = null
  private bunServer: ReturnType<typeof Bun.serve> | null = null
  private closeWebSockets: (() => void) | null = null
  private stopping = false
  private readonly hostsOntologyMaintenance: boolean
  private readonly flushesIngestion: boolean
  private readonly otherProcesses: boolean
  private maintenance: OntologyMaintenanceHandle | null = null
  private inProgressStop: InProgressStop | null = null

  constructor(options: SixbServerOptions) {
    this.hostRuntime = options.host
    this.port = options.port ?? 3000
    this.hostname = options.hostname ?? "0.0.0.0"
    this.quiet = options.quiet ?? false
    this.timing = options.timing ?? {}
    this.hostsOntologyMaintenance = options.ontologyMaintenance ?? true
    this.flushesIngestion = options.ingestFlush ?? true
    this.otherProcesses = options.otherProcesses ?? false
    this.apiBrowserPolicy = ownOriginOnBranch(
      this.hostRuntime,
      resolveApiBrowserPolicy(options.browser)
    )
    assertPreviewDomainApart(this.hostRuntime, this.apiBrowserPolicy)
    // URLs the API hands to third parties, such as file download URLs, name this origin.
    if (this.apiBrowserPolicy.publicOrigin) {
      setApiPublicOrigin(this.hostRuntime, this.apiBrowserPolicy.publicOrigin)
    }
    this.authContextResolver = createApiBrowserAuthContextResolver(this.apiBrowserPolicy)
    this.authRedirectContextResolver = createApiBrowserAuthRedirectContextResolver(
      this.apiBrowserPolicy
    )
    this.webApp = options.webApp
    this.authExperience = options.authExperience
    this.sharedAccessOptions = options.sharedAccess ?? {}
    this.resolveClientAddress = createClientAddressResolver(
      options.trustedProxies ?? [PRIVATE_NETWORKS]
    )
  }

  /** Whether other processes of the project say things on a broker that stays in their memory. */
  hasUnheardProcesses(): boolean {
    return this.otherProcesses && this.hostRuntime.broker.scope === "process"
  }

  getHost(): SixbHostView {
    return this.hostRuntime
  }

  /** The port the server listens on once started, so `port: 0` reports the one it bound. */
  getPort(): number {
    return this.bunServer?.port ?? this.port
  }

  resolveAuthContext(request: Request): RequestAuthContext {
    return this.authContextResolver(request)
  }

  resolveAuthRedirectContext(
    request: Parameters<ResolveAuthRedirectContext>[0],
    input: Parameters<ResolveAuthRedirectContext>[1]
  ): ReturnType<ResolveAuthRedirectContext> {
    return this.authRedirectContextResolver(request, input)
  }

  resolveAuthRequestOrigin(request: Request): string {
    return resolveApiBrowserPublicOrigin(this.apiBrowserPolicy, request)
  }

  resolveInvitationRedirectContext(
    request: Request,
    input: AuthInvitationRedirectInput
  ): AuthInvitationRedirectContext {
    return resolveApiBrowserInvitationRedirectContext(this.apiBrowserPolicy, request, input)
  }

  getApiBrowserPolicy(): ResolvedSixbApiBrowserPolicy {
    return this.apiBrowserPolicy
  }

  getAuthExperience(): SixbAuthExperienceOptions | undefined {
    return this.authExperience
  }

  getSharedAccessOptions(): SixbSharedAccessOptions {
    return this.sharedAccessOptions
  }

  /** Marks the server as stopping so `/ready` answers `503` before connections close. */
  markStopping(): void {
    this.stopping = true
  }

  isStopping(): boolean {
    return this.stopping
  }

  async start(): Promise<void> {
    if (this.app !== null || this.bunServer !== null || this.maintenance !== null) {
      throw new Error("[SixbServer] Server is already running.")
    }
    this.stopping = false

    // Startup cannot see through SQL steps: check what they derive before serving any request.
    await checkPipelineMarkings({
      definitions: this.hostRuntime.definitions,
      lakeStorage: this.hostRuntime.lakeStorage,
    })

    // Before a request, the ingest flush or the maintenance writes anything: an embedded host has
    // no role command to do it.
    await moveOutboxBeforeStart(this.hostRuntime)

    // Objects keep the markings of the versions they were projected from. The first read that
    // needs them waits for them; reading them now spares that read the wait.
    warmAppliedMarkings(this.hostRuntime)

    this.hostRuntime.prepareReadiness()
    this.setIngestFlush(this.flushesIngestion)

    const maintenance = this.hostsOntologyMaintenance
      ? await this.hostRuntime.startOntologyMaintenance()
      : null
    this.maintenance = maintenance

    try {
      this.app = createSixbApi(this)
      const started = await startApiServer(this.app, {
        host: this.hostname,
        port: this.port,
        resolveClientAddress: this.resolveClientAddress,
        timing: this.timing,
        preview: new BranchPreview(this.hostRuntime),
        webApp: this.webApp,
        servesThisComputerOnly: servesThisComputerOnly(this.hostRuntime),
      })
      this.bunServer = started.bunServer
      this.closeWebSockets = started.closeWebSockets
    } catch (error) {
      this.app = null
      this.bunServer = null
      this.closeWebSockets = null
      this.maintenance = null
      await maintenance?.stop()
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`[SixbServer] Failed to listen on ${this.hostname}:${this.port}: ${message}`)
    }

    if (!this.quiet) {
      const base = `http://${this.hostname}:${this.getPort()}`
      console.log(`Sixb server running at ${base}`)
      console.log(`OpenAPI docs at ${base}/docs`)
    }
  }

  private setIngestFlush(inline: boolean): void {
    const ingest = findDatasetIngestRuntime(this.hostRuntime)
    if (ingest) ingest.writesInline = inline
  }

  async stop(options: SixbServerStopOptions = {}): Promise<void> {
    const timeoutMs = resolveStopTimeoutMs(options.timeoutMs, ACTION_RUN_DRAIN_TIMEOUT_MS)

    // A stop that arrives while another one drains joins it, and can only bring its deadline
    // closer: `sixb serve web` passes `timeoutMs: 0` when SIGINT follows SIGTERM.
    if (this.inProgressStop) {
      this.inProgressStop.deadline.bringForward(timeoutMs)
      return this.inProgressStop.done
    }

    const deadline = new StopDeadline(timeoutMs)
    const done = this.stopUntil(deadline).finally(() => {
      this.inProgressStop = null
    })
    this.inProgressStop = { deadline, done }
    return done
  }

  private async stopUntil(deadline: StopDeadline): Promise<void> {
    this.stopping = true
    this.setIngestFlush(false)

    const bunServer = this.bunServer
    const closeWebSockets = this.closeWebSockets
    const app = this.app
    this.bunServer = null
    this.closeWebSockets = null
    this.app = null

    const stopAppAndSockets = async () => {
      try {
        if (app) await stopElysiaHooks(app)
      } finally {
        closeWebSockets?.()
      }
    }

    if (bunServer) {
      await drainBunServer(bunServer, deadline, stopAppAndSockets)
    } else {
      await stopAppAndSockets()
    }

    const maintenance = this.maintenance
    this.maintenance = null
    await maintenance?.stop()
  }
}

export function createSixbApi(server: SixbServer) {
  const host = server.getHost()
  const guard = new ServerAuthGuard({
    host,
    resolveAuthContext: (request) => server.resolveAuthContext(request),
  })
  const apiBrowserPolicy = server.getApiBrowserPolicy()
  const sharedAccess = new SharedAccessBoundary(
    host,
    server.getSharedAccessOptions(),
    (request) => shareOriginOf(apiBrowserPolicy, request) !== undefined
  )
  const preparedSharedAccess = new WeakMap<
    Request,
    Awaited<ReturnType<SharedAccessBoundary["resolveRequest"]>>
  >()
  const preparedRunToken = new WeakMap<Request, RunTokenDecision>()
  guard.assertCanServeHttp({ production: process.env.NODE_ENV === "production" })

  const app = new Elysia()

  const thisComputerOnly = servesThisComputerOnly(host)

  app.onRequest(({ request }) => {
    if (thisComputerOnly && !isLoopbackHost(request)) {
      return jsonForbiddenResponse("A branch answers this computer only")
    }

    const response = rejectDisallowedBrowserOrigin(request, apiBrowserPolicy)
    if (response) {
      return response
    }
  })
  app.use(
    cors({
      origin: (request) => isAllowedApiBrowserOrigin(apiBrowserPolicy, request),
      credentials: true,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "authorization",
        "content-type",
        CSRF_HEADER_NAME,
        SESSION_ACTIVITY_HEADER_NAME,
        SHARED_ACCESS_GRANT_HEADER_NAME,
      ],
      exposeHeaders: [CSRF_TOKEN_RESPONSE_HEADER_NAME],
      maxAge: 600,
    })
  )
  // A runner's session requests, before anything parses them: a runner token speaks only there.
  const serveRunnerSession = agentRunSessionHandler(host)
  app.onRequest(
    async ({ request, server }) => (await serveRunnerSession(request, server)) ?? undefined
  )
  app.onRequest(async ({ request }) => {
    // An Agent's commands, as their run: decided before Elysia parses the body, which the approval
    // gate reads from a copy. No session, share or cookie speaks for such a request.
    const runToken = requestRunToken(request)
    if (runToken === undefined) return undefined
    const decision = await resolveRunTokenRequest({ host, request, token: runToken })
    preparedRunToken.set(request, decision)
    return decision.kind === "deny" ? decision.response : undefined
  })
  app.onRequest(async ({ request, set }) => {
    if (preparedRunToken.has(request)) return undefined
    // Resolve Share intent before Elysia parses route inputs. Otherwise an unsupported route or an
    // invalid shared session could escape through a route-specific 4xx before this boundary ran.
    // CORS is registered first so allowed app origins can read these generic boundary responses.
    const shared = await sharedAccess.resolveRequest(request)
    preparedSharedAccess.set(request, shared)
    if (shared.kind === "allow") {
      // Route parsing happens after onRequest but before derive. Set this here so parse/schema
      // failures from an authenticated shared request cannot become cacheable.
      setResponseHeader(set, "cache-control", "no-store")
    }
    return shared.kind === "deny" ? shared.response : undefined
  })
  // A body over its limit fails while Elysia parses it, before the auth guard or handler runs.
  app.onError(({ error, set }) => {
    if (error instanceof ParseError && error.cause instanceof RequestBodyTooLargeError) {
      set.status = 413
      return { error: error.cause.message }
    }
  })

  // Resolve authentication and bind one execution SDK at the request boundary. Protected routes
  // never choose between a principal SDK and the ambient runtime themselves.
  app
    .derive(async ({ request }) => {
      const runToken = preparedRunToken.get(request)
      preparedRunToken.delete(request)
      if (runToken?.kind === "allow") {
        const { runExecution, ...agentState } = runToken.state
        return {
          auth: { kind: "allow" as const, session: null },
          sharedAccessCookies: null,
          sharedSession: null,
          ...agentState,
          sixb: bindAgentRunRequestExecution(host, { signal: request.signal, ...runExecution }),
        }
      }

      const shared =
        preparedSharedAccess.get(request) ?? (await sharedAccess.resolveRequest(request))
      preparedSharedAccess.delete(request)
      if (shared.kind === "deny") {
        return {
          auth: { kind: "deny" as const, response: shared.response },
          sharedAccessCookies: null,
          sharedSession: null,
          sixb: null,
        }
      }
      if (shared.kind === "allow") {
        return {
          auth: { kind: "allow" as const, session: null },
          sharedAccessCookies: shared.cookies,
          // A socket keeps the session it opened under, to check it still holds.
          sharedSession: shared.context,
          sixb: bindRequestExecution(host, {
            request,
            authorization: {
              type: "delegated",
              access: shared.context.access,
              delegation: {
                kind: "share",
                grantId: shared.context.grantId,
                sessionId: shared.context.sessionId,
              },
            },
          }),
        }
      }

      const auth = await guard.resolve(request)
      if (auth.kind === "deny" || !auth.session?.authenticated) {
        return {
          auth,
          sharedAccessCookies: null,
          sharedSession: null,
          sixb:
            auth.kind === "allow" && !guard.isAuthEnabled()
              ? bindRequestExecution(host, {
                  request,
                  authorization: { type: "disabled" },
                })
              : null,
        }
      }

      const authz = host.auth.contextFromSession(auth.session)
      const credential =
        auth.session.credentialSource === "session"
          ? { type: "session" as const, id: auth.session.session.id }
          : { type: "accessToken" as const, id: auth.session.accessToken.id }
      return {
        auth,
        sharedAccessCookies: null,
        sharedSession: null,
        sixb: bindRequestExecution(host, {
          request,
          authorization: { type: "principal", context: authz, credential },
        }),
      }
    })
    .onBeforeHandle(({ auth, route }) => {
      // A share or an Agent's run token speaks for someone who has not signed in here.
      const signedIn = auth.kind === "allow" && auth.session?.authenticated === true
      markRequestAuthorized(route, signedIn || (auth.kind === "allow" && !guard.isAuthEnabled()))
      return auth.kind === "deny" ? auth.response : undefined
    })
    .mapResponse(({ auth, request, responseValue, set, sharedAccessCookies }) => {
      if (sharedAccessCookies) {
        if (sharedAccessCookies.setCookies.length > 0) {
          appendSetCookieHeaders(set, sharedAccessCookies.setCookies)
        }
        setResponseHeader(set, CSRF_TOKEN_RESPONSE_HEADER_NAME, sharedAccessCookies.csrfToken)
        setResponseHeader(set, "cache-control", "no-store")

        // Elysia intentionally gives headers from an explicit Response precedence over `set`.
        // File reads carry their normal long-lived private cache policy on such a Response, so
        // rebuild it with `no-store` at the same boundary that selected the Share authority.
        if (responseValue instanceof Response) {
          const headers = new Headers(responseValue.headers)
          headers.set("cache-control", "no-store")
          return new Response(responseValue.body, {
            status: responseValue.status,
            statusText: responseValue.statusText,
            headers,
          })
        }
        return
      }

      if (
        !auth ||
        auth.kind !== "allow" ||
        auth.session?.credentialSource !== "session" ||
        auth.session.sessionRenewed !== true
      ) {
        return
      }

      const renewal = createSessionRenewalCookieHeaders({
        host: host,
        request,
        session: auth.session,
      })
      if (!renewal) {
        return
      }

      appendSetCookieHeaders(set, renewal.headers)
      setResponseHeader(set, CSRF_TOKEN_RESPONSE_HEADER_NAME, renewal.csrfToken)
    })

  app.use(
    openapi({
      path: "/docs",
      provider: "scalar",
      scalar: {
        cdn: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.82.1/dist/browser/standalone.js",
        // Scalar's own toolbar, and its hosted assistant, which would receive the document.
        showDeveloperTools: "never",
        agent: { disabled: true },
        // Its default, "Models", reads as the AI group's Models tag.
        modelsSectionLabel: "Schemas",
      },
      // openApiJsonSchema below emits OpenAPI 3.0 nullable schemas.
      openapiVersion: "3.0.3",
      // OpenAPI cannot describe a WebSocket, so API_DESCRIPTION names the sockets instead.
      exclude: { methods: ["options", "ws"] },
      documentation: {
        info: {
          title: "Sixb API",
          version: "0.1.0",
          description: API_DESCRIPTION,
        },
        components: {
          securitySchemes: {
            [SIXB_CSRF_SECURITY_SCHEME_ID]: SIXB_CSRF_SECURITY_SCHEME,
            [SIXB_SESSION_SECURITY_SCHEME_ID]: SIXB_SESSION_SECURITY_SCHEME,
            [SIXB_ACCESS_TOKEN_SECURITY_SCHEME_ID]: SIXB_ACCESS_TOKEN_SECURITY_SCHEME,
            [SIXB_SHARED_GRANT_SECURITY_SCHEME_ID]: SIXB_SHARED_GRANT_SECURITY_SCHEME,
          },
          schemas: { ...ObjectQueryOpenApiSchemas, ...NamedOpenApiSchemas },
        },
        // Every operation needs a session unless it says otherwise; public ones declare `[]`.
        security: SIXB_SESSION_SECURITY_REQUIREMENT,
        ...OPENAPI_DOCUMENT_TAGS,
      },
      mapJsonSchema: {
        zod: openApiJsonSchema,
      },
    })
  )

  const authExperience = server.getAuthExperience()
  registerAuthRoutes(app, host, {
    resolveAuthRedirectContext: (request, input) =>
      server.resolveAuthRedirectContext(request, input),
    resolveAuthRequestOrigin: (request) => server.resolveAuthRequestOrigin(request),
    authExperience: authExperience && { ...authExperience, locale: host.locale },
    resolveInvitationRedirectContext: (request, input) =>
      server.resolveInvitationRedirectContext(request, input),
  })
  registerHttpRoutes(app, host, {
    sharedAccess,
    browserPolicy: apiBrowserPolicy,
    isStopping: () => server.isStopping(),
    connectorConnections: {
      resolveReturnTo: (request, returnTo) =>
        server.resolveAuthRedirectContext(request, { returnTo }).returnTo,
      resolveCallbackUrl: (request) =>
        new URL("/auth/connectors/callback", server.resolveAuthRequestOrigin(request)).toString(),
    },
  })
  // A branch lets people in only through the handover, with the key whoever started it holds:
  // production for a branch it runs, `sixb dev --branch` on a developer's computer.
  const branchKey = host.branch ? branchRuntimeOf(host)?.key : null
  if (branchKey) {
    registerBranchHandoverRoutes(app, host, {
      key: branchKey,
      apiOrigin: (request) => server.resolveAuthRequestOrigin(request),
      // The app: on the branch's own origin where production runs it, beside the API otherwise.
      appOrigin: apiBrowserPolicy.allowedOrigins[0] ?? null,
    })
  }
  registerWebhookRoutes(app, host)
  registerWebSocketRoutes(app, server, sharedAccess)

  return app
}

interface ElysiaSet {
  headers?: unknown
}

function appendSetCookieHeaders(set: ElysiaSet, values: readonly string[]): void {
  if (set.headers instanceof Headers) {
    for (const value of values) set.headers.append("set-cookie", value)
    return
  }

  if (!set.headers || typeof set.headers !== "object" || Array.isArray(set.headers)) {
    set.headers = {}
  }

  const headers = set.headers as Record<string, string | number | string[] | undefined>
  const existing = headers["set-cookie"]
  headers["set-cookie"] = [
    ...(existing === undefined ? [] : Array.isArray(existing) ? existing : [String(existing)]),
    ...values,
  ]
}

function setResponseHeader(set: ElysiaSet, name: string, value: string): void {
  if (set.headers instanceof Headers) {
    set.headers.set(name, value)
    return
  }

  if (!set.headers || typeof set.headers !== "object" || Array.isArray(set.headers)) {
    set.headers = {}
  }

  const headers = set.headers as Record<string, string | number | string[] | undefined>
  headers[name] = value
}

function rejectDisallowedBrowserOrigin(
  request: Request,
  policy: ResolvedSixbApiBrowserPolicy
): Response | undefined {
  if (!request.headers.has("origin")) {
    return undefined
  }

  // A frame's page has an opaque origin, so what it loads arrives with `Origin: null`. Its token
  // is the credential and no cookie counts there, so frames are the one place that is allowed, and
  // only to read, as `classifyRoute` makes them public.
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    new URL(request.url).pathname.startsWith(ARTIFACT_FRAME_ROUTE_PREFIX)
  ) {
    return undefined
  }

  if (isAllowedApiBrowserOrigin(policy, request)) {
    return undefined
  }

  return new Response(JSON.stringify({ error: "Browser origin is not allowed" }), {
    status: 403,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

export type SixbApp = ReturnType<typeof createSixbApi>

async function startApiServer(
  app: SixbApp,
  options: {
    readonly host: string
    readonly port: number
    readonly resolveClientAddress: ClientAddressResolver
    readonly timing: SixbRequestTimingOptions
    /** Answers a branch's preview host, the branch's and never production's. */
    readonly preview: BranchPreview
    readonly webApp?: SixbWebAppMount
    readonly servesThisComputerOnly: boolean
  }
) {
  if (options.servesThisComputerOnly && options.webApp?.routes) {
    throw new Error(
      "[SixbServer] A branch on this computer serves its app through fetch only: Bun answers routes before the server checks the name a page asked for."
    )
  }

  const openSockets = new Set<ServerWebSocket<unknown>>()
  const websocket = getElysiaWsHandler(app, openSockets, options.preview)
  const buildServeOptions = (): Parameters<typeof Bun.serve>[0] =>
    ({
      port: options.port,
      hostname: options.host,
      ...(options.webApp?.development ? { development: true } : {}),
      ...(options.webApp?.routes ? { routes: appRoutes(options.webApp.routes()) } : {}),
      // No route reads more than a staged upload's content, so Bun rejects anything larger with 413.
      // Every other body is refused below when it declares more than its route reads, and capped by
      // `limitRequestBody` as it streams.
      maxRequestBodySize: MAX_FILE_UPLOAD_BYTES,
      fetch: (incoming: Request, server: Server<unknown>) => {
        // A branch's preview host is the branch's, never production's: it goes to the branch whole.
        const preview = options.preview.fetch(incoming, server)
        if (preview !== null) return preview

        if (options.webApp && !isSixbServerPath(new URL(incoming.url).pathname)) {
          // The API refuses the same in `onRequest`.
          if (options.servesThisComputerOnly && !isLoopbackHost(incoming)) {
            return jsonForbiddenResponse("A branch answers this computer only")
          }
          return options.webApp.fetch(incoming)
        }

        const tooLarge = declaredBodyTooLarge(incoming)
        if (tooLarge) return Response.json({ error: tooLarge.message }, { status: 413 })

        const socketAddress = server.requestIP(incoming)?.address
        // Elysia parses a body before the auth guard runs, so cap it here, as it streams. The capped
        // request replaces this one before any state is keyed to it.
        const request = limitRequestBody(incoming)
        if (socketAddress) {
          const forwardedFor = request.headers.get("x-forwarded-for")
          setRequestClientAddress(
            request,
            options.resolveClientAddress(socketAddress, forwardedFor)
          )
        }
        return timeRequest(request, options.timing, () => app.fetch(request)).then((response) =>
          closeAfterOwnTimeout(incoming, response)
        )
      },
      websocket,
    }) as Parameters<typeof Bun.serve>[0]

  const bunServer = Bun.serve(buildServeOptions())

  attachBunServer(app, bunServer)
  const closeWebSockets = () => {
    for (const ws of [...openSockets]) {
      try {
        ws.close(SERVICE_RESTART_CLOSE_CODE, "Service Restart")
      } catch {
        // Already closed.
      }
    }
    openSockets.clear()
  }

  if (options.webApp?.attach) {
    try {
      const boundPort = bunServer.port ?? options.port
      await options.webApp.attach({
        internalOrigin: serverInternalOrigin(options.host, boundPort),
        reload: () => {
          bunServer.reload(buildServeOptions())
        },
      })
    } catch (error) {
      closeWebSockets()
      await bunServer.stop(true)
      throw error
    }
  }

  return {
    bunServer,
    closeWebSockets,
  }
}

/** Bun matches routes before `fetch`, so one on a server path would take it from the API. */
function appRoutes(
  routes: NonNullable<Parameters<typeof Bun.serve>[0]["routes"]>
): NonNullable<Parameters<typeof Bun.serve>[0]["routes"]> {
  return Object.fromEntries(Object.entries(routes).filter(([path]) => !isSixbServerPath(path)))
}

/**
 * A branch on a developer's computer serves production's data on this computer only: a page
 * elsewhere that resolves its own name to 127.0.0.1 is refused by the name it asks for.
 */
function servesThisComputerOnly(host: SixbHostView): boolean {
  return host.branch !== null && !branchRuntimeOf(host)?.origin
}

function serverInternalOrigin(host: string, port: number): string {
  const normalized = host.trim()
  if (
    normalized === "" ||
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "[::]"
  ) {
    return `http://127.0.0.1:${port}`
  }
  const urlHost =
    normalized.includes(":") && !normalized.startsWith("[") ? `[${normalized}]` : normalized
  return `http://${urlHost}:${port}`
}

function getElysiaWsHandler(
  app: SixbApp,
  openSockets: Set<ServerWebSocket<unknown>>,
  preview: BranchPreview
) {
  const cfg = (app as unknown as { config?: { websocket?: Record<string, unknown> } }).config
  const base = {
    ...elysiaWebSocket,
    ...(cfg?.websocket ?? {}),
  } as NonNullable<Parameters<typeof Bun.serve>[0]["websocket"]>
  return {
    ...base,
    maxPayloadLength: MAX_WEBSOCKET_MESSAGE_BYTES,
    open(ws: ServerWebSocket<unknown>) {
      openSockets.add(ws)
      if (ws.data instanceof PreviewSocket) {
        return preview.websocket.open(ws as ServerWebSocket<PreviewSocket>)
      }
      return base.open?.(ws)
    },
    message(ws: ServerWebSocket<unknown>, message: string | Buffer<ArrayBuffer>) {
      if (ws.data instanceof PreviewSocket) {
        return preview.websocket.message(ws as ServerWebSocket<PreviewSocket>, message)
      }
      return base.message?.(ws, message)
    },
    close(ws: ServerWebSocket<unknown>, code: number, reason: string) {
      openSockets.delete(ws)
      if (ws.data instanceof PreviewSocket) {
        return preview.websocket.close(ws as ServerWebSocket<PreviewSocket>, code, reason)
      }
      return base.close?.(ws, code, reason)
    },
  } as Parameters<typeof Bun.serve>[0]["websocket"]
}

function resolveStopTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
  const resolved = timeoutMs ?? fallbackMs
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new Error("[SixbServer] Stop timeout must be a non-negative finite number.")
  }
  return resolved
}

/** A stop under way: a later `stop()` joins `done` and may bring `deadline` closer. */
interface InProgressStop {
  readonly deadline: StopDeadline
  readonly done: Promise<void>
}

/** When a stopping server gives up on in-flight requests. A later `stop()` can only bring it closer. */
class StopDeadline {
  private at: number

  constructor(timeoutMs: number) {
    this.at = Date.now() + timeoutMs
  }

  remainingMs(): number {
    return this.at - Date.now()
  }

  bringForward(timeoutMs: number): void {
    this.at = Math.min(this.at, Date.now() + timeoutMs)
  }
}

async function drainBunServer(
  server: ReturnType<typeof Bun.serve>,
  deadline: StopDeadline,
  beforeWait: () => Promise<void>
): Promise<void> {
  if (deadline.remainingMs() <= 0) {
    try {
      await beforeWait()
    } finally {
      await server.stop(true)
    }
    return
  }

  const draining = server.stop(false)
  try {
    await beforeWait()
  } catch (error) {
    await server.stop(true)
    await draining
    throw error
  }

  // Bun's `stop(false)` can stay pending on an already-answered 413 socket whose unread upload
  // body has not hit its idle timeout yet, even though `pendingRequests` is already 0.
  await waitUntilIdleOrTimeout(server, draining, deadline)
  await server.stop(true)
  await draining
}

/** Polls every 25 ms, so a deadline brought forward takes effect within one poll. */
async function waitUntilIdleOrTimeout(
  server: ReturnType<typeof Bun.serve>,
  draining: Promise<void>,
  deadline: StopDeadline
): Promise<void> {
  let settled = false
  void draining.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )

  while (!settled && (server.pendingRequests > 0 || server.pendingWebSockets > 0)) {
    const remaining = deadline.remainingMs()
    if (remaining <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        draining,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(remaining, 25))
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/** The app holds the capped copy of each request, which Bun does not know (see `serverForApp`). */
function attachBunServer(app: SixbApp, bunServer: ReturnType<typeof Bun.serve>) {
  ;(app as unknown as { server: typeof bunServer }).server = serverForApp(bunServer)
}

/**
 * Runs Elysia's `onStop` hooks (such as `LiveRooms.close()`) and awaits their promises without
 * waiting on `bunServer.stop(false)` first, which stays pending while WebSockets are still open.
 */
async function stopElysiaHooks(app: SixbApp): Promise<void> {
  const internal = app as unknown as {
    server: unknown
    event?: { stop?: ReadonlyArray<{ fn: (instance: SixbApp) => unknown }> }
  }
  const hooks = internal.event?.stop ?? []
  internal.server = null
  await Promise.all(hooks.map((hook) => Promise.resolve(hook.fn(app))))
}

/** Whether a request names this computer: localhost (and `*.localhost`), 127.0.0.1 or [::1]. */
function isLoopbackHost(request: Request): boolean {
  const host = (request.headers.get("host") ?? new URL(request.url).host).toLowerCase()
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]
  return (
    name === "localhost" || name.endsWith(".localhost") || name === "127.0.0.1" || name === "[::1]"
  )
}

/**
 * A branch production runs answers browsers on its own origin, where people open it, and on no
 * other, whatever it was given: never production's, whose pages run with production's sessions, so
 * a page there never acts in the branch with the session of whoever opened it. On a developer's
 * computer it answers the origins it serves on, which `sixb dev --branch` keeps on this machine.
 */
function ownOriginOnBranch(
  host: SixbHostView,
  policy: ResolvedSixbApiBrowserPolicy
): ResolvedSixbApiBrowserPolicy {
  const origin = host.branch ? branchRuntimeOf(host)?.origin : null
  if (!origin) return policy
  return resolveApiBrowserPolicy({ publicOrigin: origin, allowedOrigins: [origin] })
}

/** Production refuses to serve branches on its own site: `assertPreviewSiteApart` says why. */
function assertPreviewDomainApart(host: SixbHostView, policy: ResolvedSixbApiBrowserPolicy): void {
  if (host.branch) return

  const origins = [
    ...(policy.publicOrigin ? [{ what: "API", origin: policy.publicOrigin }] : []),
    ...policy.allowedOrigins.map((origin) => ({ what: "app", origin })),
  ]
  const production = origins.flatMap(({ what, origin }) => {
    const host = hostnameOf(origin)
    return host ? [{ what, host }] : []
  })

  const domains = [
    { setting: "source.previewDomain", domain: host.source?.previewDomain },
    { setting: PREVIEW_DOMAIN_ENV, domain: host.previewDomain },
  ]
  for (const { setting, domain } of domains) {
    if (domain) assertPreviewSiteApart(domain, production, setting)
  }
}

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname
  } catch {
    return null
  }
}
