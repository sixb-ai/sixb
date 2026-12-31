import {
  rest,
  type RestClient,
  type RestConnectorOptions,
  type RestRequestContext,
  type RestRetryContext,
  shouldRetryRestRequest,
} from "@sixb/connector-rest"
import {
  type ConnectorAccessToken,
  type ConnectorAdapter,
  type ConnectorContext,
  type OAuthConnectorAdapter,
  requireInProduction,
  resolveWebhookVerification,
} from "@sixb/core"
import {
  type AppInstallations,
  type AppInstallationTokenSource,
  AppInstallationUnavailableError,
  createAppInstallations,
  githubAppOptionsOf,
  type InstallationTokenHandle,
} from "./app-auth"
import { createGitHubClient } from "./client"
import { assertNonEmpty } from "./http"
import { createGitHubOAuth } from "./oauth"
import { registerGitHubOAuthClient } from "./oauth-client"
import { createAppInstallationsApi, createInstallationRepositoriesApi } from "./resources/apps"
import type { GitHubAppClient, GitHubInstallationClient } from "./types/apps"
import type { GitHubClient } from "./types/client"
import type {
  GitHubAppConnectorOptions,
  GitHubCommonOptions,
  GitHubConnectorOptions,
  GitHubOAuthConnectorOptions,
} from "./types/options"
import { createGitHubEventsWebhook, GITHUB_CONNECTOR_WEBHOOK } from "./webhook"

const GITHUB_API_BASE = "https://api.github.com/"
const GITHUB_API_VERSION = "2022-11-28"

export type GitHubConnector = ConnectorAdapter<"github", GitHubClient>
export type GitHubOAuthConnector = OAuthConnectorAdapter<"github", GitHubClient>
export type GitHubAppConnector = ConnectorAdapter<"github", GitHubAppClient>

type GitHubRequestAuth = Pick<RestConnectorOptions, "headers" | "onUnauthorized">

/** GitHub REST API and webhooks, authenticated by Sixb-managed OAuth connections. */
export function github(options: GitHubOAuthConnectorOptions): GitHubOAuthConnector
/**
 * GitHub REST API and webhooks, authenticated as a GitHub App: through one installation, or
 * through whichever installation covers each request's repository or organization.
 */
export function github(options: GitHubAppConnectorOptions): GitHubAppConnector
/** GitHub REST API and webhooks, authenticated by a static token or GitHub App installation. */
export function github(options: GitHubConnectorOptions): GitHubConnector
export function github(
  options: GitHubConnectorOptions | GitHubOAuthConnectorOptions
): GitHubConnector | GitHubOAuthConnector | GitHubAppConnector {
  if (options.token !== undefined && options.auth !== undefined) {
    throw new Error("[SixbGitHub] Specify either token or auth, not both.")
  }

  const baseUrl = options.baseUrl ?? GITHUB_API_BASE
  const apiBaseUrl = ensureTrailingSlash(new URL(baseUrl))
  const webhooks = resolveWebhooks(options)

  if (isOAuthOptions(options)) {
    const { authentication, discoverAccounts, client } = createGitHubOAuth(
      options.auth.oauth,
      apiBaseUrl
    )
    const adapter: GitHubOAuthConnector = {
      type: "github",
      authentication,
      discoverAccounts,
      webhooks,
      connect(context) {
        const requestTokens = new WeakMap<RestRequestContext, ConnectorAccessToken>()
        return connectGitHub(context, baseUrl, apiBaseUrl, {
          async headers(request) {
            const token = await context.tokenSource.get()
            requestTokens.set(request, token)
            return githubHeaders(token.accessToken)
          },
          onUnauthorized: (request) => requestTokens.get(request)?.invalidate(),
        })
      },
    }

    // `githubOAuth()` scopes each run's token with this same client.
    registerGitHubOAuthClient(adapter, client)

    return adapter
  }

  if (options.auth && "app" in options.auth && options.auth.app !== undefined) {
    const installations = createAppInstallations(githubAppOptionsOf(options.auth.app), apiBaseUrl)
    const adapter: GitHubAppConnector = {
      type: "github",
      webhooks,
      async connect(context) {
        // Checked before any request: the transport would retry one whose JWT cannot be signed.
        installations.signer.assertCredentials()

        return connectGitHubApp(context, baseUrl, apiBaseUrl, installations)
      },
      async disconnect() {
        await installations.revokeAll()
      },
    }
    return adapter
  }

  const token = options.auth && "token" in options.auth ? options.auth.token : options.token
  if (token !== undefined && typeof token !== "string") {
    throw new Error("[SixbGitHub] token must be a string.")
  }
  requireInProduction("SixbGitHub", { token })

  return {
    type: "github",
    webhooks,
    async connect(context) {
      // Here rather than above: a project loads without the token.
      assertNonEmpty(token ?? "", "token")

      return connectGitHub(context, baseUrl, apiBaseUrl, {
        headers: githubHeaders(token as string),
      })
    },
  }
}

async function connectGitHub(
  context: ConnectorContext,
  baseUrl: string,
  apiBaseUrl: URL,
  auth: GitHubRequestAuth
): Promise<GitHubClient> {
  const http = rest({
    baseUrl,
    ...auth,
    retry: { maxRetries: 2 },
  })
  return createGitHubClient(await http.connect(context), apiBaseUrl)
}

/**
 * The App's client: requests use the configured installation or the one covering their
 * repository or organization, `installations` reads with the App's JWT, and `installation(id)`
 * pins every request to one installation.
 */
function connectGitHubApp(
  context: ConnectorContext,
  baseUrl: string,
  apiBaseUrl: URL,
  installations: AppInstallations
): GitHubAppClient {
  const retry = {
    maxRetries: 2,
    shouldRetry: (attempt: RestRetryContext) =>
      !(attempt.error instanceof AppInstallationUnavailableError) &&
      shouldRetryRestRequest(attempt),
  }
  const connectRest = (auth: GitHubRequestAuth) =>
    lazyRestClient(() => rest({ baseUrl, ...auth, retry }).connect(context))

  const routed = connectRest(
    installationAuth((request) =>
      installations.sourceFor(request.path, request.init.signal ?? undefined)
    )
  )
  const app = connectRest({ headers: () => githubHeaders(installations.signer.signJwt()) })
  const pinned = new Map<string, GitHubInstallationClient>()

  return {
    ...createGitHubClient(routed, apiBaseUrl),
    installations: createAppInstallationsApi({ http: app, apiBaseUrl }),
    installation(id) {
      // Validates the ID before any request is made.
      installations.source(id)
      const key = String(id)
      let client = pinned.get(key)
      if (!client) {
        const http = connectRest(installationAuth(async () => installations.source(id)))
        client = {
          ...createGitHubClient(http, apiBaseUrl),
          repositories: createInstallationRepositoriesApi({ http, apiBaseUrl }),
        }
        pinned.set(key, client)
      }
      return client
    },
  }
}

/** Sends each request with a token from the installation `select` picks for it. */
function installationAuth(
  select: (request: RestRequestContext) => Promise<AppInstallationTokenSource>
): GitHubRequestAuth {
  const requestTokens = new WeakMap<RestRequestContext, InstallationTokenHandle>()
  return {
    async headers(request) {
      const source = await select(request)
      const token = await source.get(request.init.signal ?? undefined)
      requestTokens.set(request, token)
      return githubHeaders(token.accessToken)
    },
    onUnauthorized: (request) => requestTokens.get(request)?.invalidate(),
  }
}

/** A REST client connected on its first request, so that a client can be handed out at once. */
function lazyRestClient(connect: () => RestClient | Promise<RestClient>): RestClient {
  let connected: Promise<RestClient> | undefined
  const client = () => {
    connected ??= Promise.resolve(connect())
    return connected
  }
  return {
    request: async (...args) => (await client()).request(...args),
    get: async (...args) => (await client()).get(...args),
    post: async (...args) => (await client()).post(...args),
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  }
}

function resolveWebhooks(options: GitHubCommonOptions) {
  if (!options.onEvent) return undefined
  return [
    createGitHubEventsWebhook(
      {
        // The secret usually arrives from the environment, so the decision is made
        // here rather than by the type: a secret, an explicit opt-in, or no webhook.
        ...resolveWebhookVerification(GITHUB_CONNECTOR_WEBHOOK, {
          credential: options.webhookSecret,
          allowUnverified: options.webhookAllowUnverified,
        }),
        onEvent: options.onEvent,
      },
      GITHUB_CONNECTOR_WEBHOOK
    ),
  ]
}

function ensureTrailingSlash(url: URL): URL {
  return url.pathname.endsWith("/") ? url : new URL(`${url.href}/`)
}

function isOAuthOptions(
  options: GitHubConnectorOptions | GitHubOAuthConnectorOptions
): options is GitHubOAuthConnectorOptions {
  return options.auth !== undefined && "oauth" in options.auth && options.auth.oauth !== undefined
}
