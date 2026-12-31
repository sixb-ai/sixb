import type { SixbErrorCode } from "@sixb/core"
import type {
  ConnectorAccessToken,
  ConnectorConnectionSelector,
  SandboxOAuthConnector,
  SandboxRequestCredential,
  SandboxSourceAuth,
  SandboxSourceAuthInput,
  SandboxSourceCredentials,
} from "@sixb/core/sandboxes"
import { createAppJwtSigner, registerGitHubApp } from "./app-auth"
import { type GitHubOAuthClient, githubOAuthClientOf } from "./oauth-client"
import type { GitHubApp, GitHubAppAuthOptions } from "./types/options"

/** The options of `githubApp()`, as `@sixb/connector-github/sandbox` names them. */
export type GitHubAppOptions = GitHubAppAuthOptions

export interface GitHubOAuthSandboxOptions {
  /**
   * The registered `github({ auth: { oauth } })` connector. Its connection supplies the user's
   * token, and its OAuth client scopes and revokes each run's token.
   */
  readonly connector: SandboxOAuthConnector
  /**
   * Connection slot to read for the user (or project when `owner` is `"project"`).
   * Defaults to `"default"`.
   */
  readonly slot?: string
  /**
   * Whose connection to use: `"user"` (the default) uses the run requester's personal connection
   * so commits and pushes come from them; `"project"` uses a shared project connection.
   */
  readonly owner?: "user" | "project"
  /**
   * Optional access, such as `githubApp()`, used when `owner` is `"user"` and no user requested the
   * run, such as a scheduled or event-driven workflow step.
   */
  readonly fallback?: SandboxSourceAuth
  /**
   * What the run of a person without a connected account does: `"fail"` (the default), so nobody's
   * work silently becomes a bot's, or `"fallback"`, which uses `fallback` for them too. An account
   * that has to be reconnected, or a suspended member's, always fails. The identity is chosen
   * when the run's sandbox session starts and kept until it ends, whatever the person connects or
   * disconnects meanwhile. Only for `owner: "user"`, on a connector whose `owners` include it.
   */
  readonly whenNotConnected?: "fail" | "fallback"
}

const API = "https://api.github.com"
const REQUEST_TIMEOUT_MS = 30_000

/**
 * Value of GH_TOKEN and GITHUB_TOKEN inside the sandbox. GitHub tools refuse to start without a
 * token, but the real one never enters the sandbox: the host replaces this value in the
 * Authorization header of requests to the GitHub API. Anywhere else, GitHub rejects it.
 *
 * The `ghp_` shape is for a sandbox whose `gh` still reads a credential's prefix before it
 * uploads an attachment; v2.103.2 left that to the server. The prefix never reaches GitHub.
 */
const TOKEN_PLACEHOLDER = "ghp_placeholder-replaced-outside-the-sandbox"

/**
 * What each source access may do. `permissions` is requested for the scoped token and
 * checked in GitHub's answer; `label` names them when the App or account has not granted them.
 */
const ACCESS = {
  read: { permissions: { contents: "read" }, label: "Contents: read" },
  write: {
    permissions: { contents: "write", pull_requests: "write" },
    label: "Contents and Pull requests: write",
  },
} as const

type Access = keyof typeof ACCESS

type GitIdentity = Readonly<Record<string, string>>

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/**
 * A GitHub App, set up once for everything that acts as it: a `github()` connector (`auth.app`),
 * and the `auth` of a `source`, the project's or a sandbox's. A repository on github.com is reached
 * with a short-lived token for it alone.
 */
export function githubApp(options: GitHubAppAuthOptions): GitHubApp {
  const signer = createAppJwtSigner(options)
  const jwt = () => signer.signJwt()

  // The bot identity belongs to the App, not to a repository, so one lookup serves every run of
  // this instance. Concurrent runs share the pending lookup, which reads the bot user with the
  // first caller's installation token. A failed lookup is forgotten so that a later run retries.
  let lookup: Promise<GitIdentity> | undefined
  const gitIdentity = (token: string) => {
    if (!lookup) {
      const pending = botIdentity(signer.appId, jwt(), token)
      lookup = pending
      pending.catch(() => {
        if (lookup === pending) lookup = undefined
      })
    }

    return lookup
  }

  const app: GitHubApp = Object.freeze({
    type: "github-app",
    async authorize({ source, signal }: SandboxSourceAuthInput): Promise<SandboxSourceCredentials> {
      const { owner, repo, path } = repository(source.url)
      const access = parseAccess(source)
      const installation = await request(`/repos/${owner}/${repo}/installation`, {
        authorization: `Bearer ${jwt()}`,
        method: "GET",
        signal,
      })
      if (
        !record(installation) ||
        !Number.isSafeInteger(installation.id) ||
        Number(installation.id) <= 0
      ) {
        throw new Error("[SixbGitHub] Repository installation response is invalid.")
      }

      const { permissions, label } = ACCESS[access]
      const grant = await request(`/app/installations/${installation.id}/access_tokens`, {
        authorization: `Bearer ${jwt()}`,
        method: "POST",
        signal,
        body: { repositories: [repo], permissions },
        failures: {
          // GitHub answers 422 when the installation has not granted a requested permission.
          422:
            `[SixbGitHub] The App installation does not grant the permissions this workspace ` +
            `needs (${label}). Update the App's permissions and approve them on the installation.`,
        },
      })
      if (
        !record(grant) ||
        typeof grant.token !== "string" ||
        !grant.token ||
        /[\r\n]/.test(grant.token)
      ) {
        throw new Error("[SixbGitHub] Installation token response is invalid.")
      }
      const token = grant.token
      let revoked = false
      const revoke = async () => {
        if (revoked) return
        // Cleanup must remain possible after the run's signal was aborted.
        await request("/installation/token", {
          authorization: `Bearer ${token}`,
          method: "DELETE",
          revokeStatuses: [204, 401],
        })
        revoked = true
      }
      const expiresAt = new Date(typeof grant.expires_at === "string" ? grant.expires_at : "")
      if (
        !Number.isFinite(expiresAt.getTime()) ||
        expiresAt.getTime() <= Date.now() + 60_000 ||
        !grantsExactly(grant.permissions, permissions) ||
        !Array.isArray(grant.repositories) ||
        grant.repositories.length !== 1 ||
        !record(grant.repositories[0]) ||
        typeof grant.repositories[0].full_name !== "string" ||
        grant.repositories[0].full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
        signal.aborted
      ) {
        await revokeAfterFailure(revoke, "Installation token")
        throw new Error(
          "[SixbGitHub] Installation token did not match the requested repository, permissions or lifetime."
        )
      }

      let identity: GitIdentity
      try {
        identity = await gitIdentity(token)
      } catch (error) {
        await revokeAfterFailure(revoke, "Installation token")
        throw error
      }

      // The shared lookup does not follow this run's signal: check it again before handing out
      // access that nobody would revoke.
      if (signal.aborted) {
        await revokeAfterFailure(revoke, "Installation token")
        signal.throwIfAborted()
      }

      return {
        requests: gitRequests(path, token, access),
        env: guestEnv(identity, access),
        expiresAt,
        revoke,
      }
    },
  })
  registerGitHubApp(app, options)
  return app
}

/**
 * GitHub.com Git access through a connected user's (or project's) GitHub App OAuth token,
 * narrowed per run to one repository and the requested permissions so commits and pushes come
 * from the connected user while keeping repository isolation and per-run revocation.
 */
export function githubOAuth(options: GitHubOAuthSandboxOptions): SandboxSourceAuth {
  const { connector, client } = parseOAuthConnector(options.connector)
  const slot = parseSlot(options.slot)
  const ownerMode = parseOwnerMode(options.owner)
  const fallback = parseFallback(options.fallback)
  const notConnectedFallback = parseWhenNotConnected(options.whenNotConnected, fallback, ownerMode)
  // Nobody could connect: everyone would work as the fallback, and nothing would say why.
  if (notConnectedFallback && !connector.owners?.includes("user")) {
    throw new Error(
      `[SixbGitHub] whenNotConnected: "fallback" is for people's connections, which connector '${connector.id}' does not allow. Add owners: ["user"] to its definition.`
    )
  }

  // Who each person's run works as, by its signal: a renewal changes the token, not the author of
  // the sandbox's commits.
  const identities = new WeakMap<AbortSignal, "person" | "fallback">()

  return Object.freeze({
    async authorize(input: SandboxSourceAuthInput): Promise<SandboxSourceCredentials> {
      const { source, signal, requestedBy, connectionToken } = input
      const { owner, repo, path } = repository(source.url)
      const access = parseAccess(source)

      let selector: ConnectorConnectionSelector
      if (ownerMode === "project") {
        selector = { owner: { type: "project" }, slot }
      } else if (requestedBy?.type === "user") {
        selector = { owner: { type: "user", id: requestedBy.id }, slot }
      } else if (fallback) {
        return fallback.authorize(input)
      } else {
        throw new Error(
          "[SixbGitHub] githubOAuth() works as the person who requested the run, and no person did. " +
            "Give it a `fallback`, such as githubApp()."
        )
      }

      if (typeof connectionToken !== "function") {
        throw new Error(
          "[SixbGitHub] githubOAuth() only works in a sandbox's `source`, where connected accounts " +
            "can be read. Use githubApp() here."
        )
      }

      const began = identities.get(signal)
      let parentToken: ConnectorAccessToken
      try {
        parentToken = await connectionToken(connector, selector)
      } catch (error) {
        // A run that began as the fallback stays it, whatever became of the person's account.
        const usesFallback =
          began === "fallback" ? isAccountFailure(error) : !began && isNotConnected(error)
        if (!notConnectedFallback || !usesFallback) throw error

        identities.set(signal, "fallback")
        return notConnectedFallback.authorize(input)
      }
      // They connected their account during the run, whose commits are the fallback's.
      if (notConnectedFallback && began === "fallback") return notConnectedFallback.authorize(input)
      identities.set(signal, "person")

      // The client that issued the person's token is the only one GitHub lets scope or revoke it.
      const { clientId, authorization: basicAuth } = client
      const encodedClientId = encodeURIComponent(clientId)

      const { permissions, label } = ACCESS[access]
      const scopeToken = (accessToken: string) =>
        request(`/applications/${encodedClientId}/token/scoped`, {
          authorization: basicAuth,
          method: "POST",
          signal,
          body: {
            access_token: accessToken,
            target: owner,
            repositories: [repo],
            permissions,
          },
          failures: {
            401: "[SixbGitHub] GitHub rejected the OAuth client credentials.",
            403:
              "[SixbGitHub] Either the GitHub App is not installed on this repository or the " +
              "connected GitHub account cannot access it.",
            404:
              "[SixbGitHub] Connected GitHub token is no longer valid; reconnect the GitHub " +
              "account.",
            422:
              "[SixbGitHub] The GitHub App or connected account does not grant the permissions " +
              `this workspace needs (${label}).`,
          },
        })

      let grant: unknown
      try {
        grant = await scopeToken(parentToken.accessToken)
      } catch (error) {
        // GitHub answers 404 on /token/scoped when the parent user token expired or was invalidated.
        if (!(error instanceof HttpStatusError) || error.status !== 404) throw error
        parentToken.invalidate()
        parentToken = await connectionToken(connector, selector)
        grant = await scopeToken(parentToken.accessToken)
      }

      if (
        !record(grant) ||
        typeof grant.token !== "string" ||
        !grant.token ||
        /[\r\n]/.test(grant.token)
      ) {
        throw new Error("[SixbGitHub] Scoped user token response is invalid.")
      }
      const token = grant.token
      let revoked = false
      const revoke = async () => {
        if (revoked) return
        // Revokes only this scoped child token, leaving the stored connection and refresh token intact.
        await request(`/applications/${encodedClientId}/token`, {
          authorization: basicAuth,
          method: "DELETE",
          body: { access_token: token },
          revokeStatuses: [204, 404],
        })
        revoked = true
      }

      if (grant.expires_at === null) {
        await revokeAfterFailure(revoke, "Scoped user token")
        throw new Error(
          "[SixbGitHub] Scoped user token must expire; enable expiring user authorization tokens on the GitHub App."
        )
      }

      const expiresAt = new Date(typeof grant.expires_at === "string" ? grant.expires_at : "")
      const installation = record(grant.installation) ? grant.installation : undefined
      const installationAccount =
        installation && record(installation.account) ? installation.account : undefined
      if (
        !Number.isFinite(expiresAt.getTime()) ||
        expiresAt.getTime() <= Date.now() + 60_000 ||
        !record(grant.app) ||
        grant.app.client_id !== clientId ||
        !installation ||
        installation.repository_selection !== "selected" ||
        !grantsExactly(installation.permissions, permissions) ||
        !installationAccount ||
        typeof installationAccount.login !== "string" ||
        installationAccount.login.toLowerCase() !== owner.toLowerCase() ||
        signal.aborted
      ) {
        await revokeAfterFailure(revoke, "Scoped user token")
        throw new Error(
          "[SixbGitHub] Scoped user token did not match the requested repository, permissions or lifetime."
        )
      }

      let identity: GitIdentity
      try {
        identity = userIdentity(grant.user)
      } catch (error) {
        await revokeAfterFailure(revoke, "Scoped user token")
        throw error
      }

      return {
        requests: gitRequests(path, token, access),
        env: guestEnv(identity, access),
        expiresAt,
        revoke,
      }
    },
  })
}

function parseAccess(source: SandboxSourceAuthInput["source"]): Access {
  const access = source.access ?? "read"
  if (source.type !== "git" || (access !== "read" && access !== "write")) {
    throw new Error("[SixbGitHub] Workspace source must use Git with read or write access.")
  }
  return access
}

function parseOAuthConnector(value: unknown): {
  connector: SandboxOAuthConnector
  client: GitHubOAuthClient
} {
  const client = record(value) ? githubOAuthClientOf(value.adapter) : undefined
  if (
    !record(value) ||
    value.kind !== "connector" ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    !client
  ) {
    throw new Error(
      "[SixbGitHub] Sandbox OAuth requires a GitHub OAuth connector: one defined with " +
        "github({ auth: { oauth } })."
    )
  }

  // Scoped tokens exist on github.com only, and `repository()` accepts github.com URLs only.
  if (client.apiBaseUrl !== `${API}/`) {
    throw new Error(
      "[SixbGitHub] Sandbox OAuth supports github.com only; the connector's baseUrl points " +
        "to another GitHub host."
    )
  }

  return { connector: value as unknown as SandboxOAuthConnector, client }
}

function parseSlot(value: string | undefined): string {
  if (value === undefined) return "default"
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("[SixbGitHub] Connection slot must be a non-empty string.")
  }
  return value.trim()
}

function parseOwnerMode(value: "user" | "project" | undefined): "user" | "project" {
  if (value === undefined || value === "user" || value === "project") return value ?? "user"
  throw new Error('[SixbGitHub] Connection owner must be "user" or "project".')
}

function parseFallback(value: SandboxSourceAuth | undefined): SandboxSourceAuth | undefined {
  if (value === undefined) return undefined
  if (typeof value?.authorize !== "function") {
    throw new Error("[SixbGitHub] Sandbox fallback auth requires an authorize function.")
  }
  const authorize = value.authorize.bind(value)
  return Object.freeze({ authorize })
}

/** The access of a person without a connected account: `fallback`, when the project says so. */
function parseWhenNotConnected(
  value: "fail" | "fallback" | undefined,
  fallback: SandboxSourceAuth | undefined,
  owner: "user" | "project"
): SandboxSourceAuth | undefined {
  if (value === undefined || value === "fail") return undefined
  if (value !== "fallback") {
    throw new Error('[SixbGitHub] whenNotConnected must be "fail" or "fallback".')
  }
  if (!fallback) {
    throw new Error('[SixbGitHub] whenNotConnected: "fallback" requires a fallback.')
  }
  if (owner === "project") {
    throw new Error(
      '[SixbGitHub] whenNotConnected: "fallback" is for people\'s connections, not owner: "project".'
    )
  }
  return fallback
}

/** The person has no account connected in the slot: they never connected one, or disconnected it. */
function isNotConnected(error: unknown): boolean {
  const notFound: SixbErrorCode = "connector.not_found"
  return record(error) && error.code === notFound
}

/**
 * The person's account is what fails, not the person: the host checks that they are not suspended
 * before it looks at the account. A failure of that check is no `connector.*` error, so it never
 * counts as one of these.
 */
function isAccountFailure(error: unknown): boolean {
  const suspended: SixbErrorCode = "connector.authorization_invalid"
  return (
    record(error) &&
    typeof error.code === "string" &&
    error.code.startsWith("connector.") &&
    error.code !== suspended
  )
}

/**
 * The requests the host injects the token into: Git fetch, plus push, the whole API and attachment
 * uploads with write access. GitHub limits the token to this repository and to the permissions
 * above, so no list of API endpoints is needed, whatever client the agent uses.
 */
function gitRequests(path: string, token: string, access: Access): SandboxRequestCredential[] {
  const headers = {
    Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  }
  const fetchRequests: SandboxRequestCredential[] = [
    { origin: "https://github.com", path: `${path}/info/refs`, method: "GET", headers },
    { origin: "https://github.com", path: `${path}/git-upload-pack`, method: "POST", headers },
  ]
  if (access === "read") return fetchRequests

  return [
    ...fetchRequests,
    { origin: "https://github.com", path: `${path}/git-receive-pack`, method: "POST", headers },
    {
      origin: API,
      path: { prefix: "/" },
      method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      headers: { Authorization: `Bearer ${token}` },
    },
    // Attachments post to their own host, not the API, so naming it here is also what opens the
    // origin in the run's network. This lets a client put a file in an issue or pull request.
    {
      origin: "https://uploads.github.com",
      path: "/user-attachments/assets",
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
  ]
}

/** The Git identity, plus the token placeholder GitHub clients need with write access. */
function guestEnv(identity: GitIdentity, access: Access): GitIdentity {
  if (access === "read") return { ...identity }

  return { ...identity, GH_TOKEN: TOKEN_PLACEHOLDER, GITHUB_TOKEN: TOKEN_PLACEHOLDER }
}

/** Revoke after a failure without masking it: the original error is the one to report. */
async function revokeAfterFailure(revoke: () => Promise<void>, label: string): Promise<void> {
  try {
    await revoke()
  } catch {
    console.error(`[SixbGitHub] ${label} revocation failed after an authorization error.`)
  }
}

function repository(value: string): { owner: string; repo: string; path: string } {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("[SixbGitHub] Workspace repository URL is invalid.")
  }
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.pathname)
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !match ||
    !match[1] ||
    !match[2] ||
    [".", ".."].includes(match[2])
  ) {
    throw new Error(
      "[SixbGitHub] Workspace auth requires a credential-free https://github.com/owner/repo URL."
    )
  }
  return { owner: match[1], repo: match[2], path: url.pathname.replace(/\/$/, "") }
}

/**
 * Commits made in the sandbox are attributed to the App's bot account. The email carries the
 * bot's numeric id, so commits stay attributed to it after the App is renamed.
 */
async function botIdentity(appId: string, jwt: string, token: string): Promise<GitIdentity> {
  // Shared by every caller of the instance: bounded by the request timeout, not a run's signal.
  const app = await request("/app", { authorization: `Bearer ${jwt}`, method: "GET" })
  if (
    !record(app) ||
    app.id !== Number(appId) ||
    typeof app.slug !== "string" ||
    !/^[A-Za-z0-9-]+$/.test(app.slug)
  ) {
    throw new Error("[SixbGitHub] App response is invalid.")
  }

  const login = `${app.slug}[bot]`
  const user = await request(`/users/${encodeURIComponent(login)}`, {
    authorization: `Bearer ${token}`,
    method: "GET",
  })
  if (
    !record(user) ||
    typeof user.login !== "string" ||
    user.login.toLowerCase() !== login.toLowerCase() ||
    user.type !== "Bot" ||
    !Number.isSafeInteger(user.id) ||
    Number(user.id) <= 0
  ) {
    throw new Error("[SixbGitHub] App bot user response is invalid.")
  }

  const email = `${user.id}+${user.login}@users.noreply.github.com`
  return {
    GIT_AUTHOR_NAME: user.login,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: user.login,
    GIT_COMMITTER_EMAIL: email,
  }
}

/**
 * Commits made in the sandbox are attributed to the connected GitHub user, using their numeric
 * noreply address so commits link to their GitHub profile without exposing a private email.
 */
function userIdentity(user: unknown): GitIdentity {
  if (
    !record(user) ||
    typeof user.login !== "string" ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(user.login) ||
    user.type !== "User" ||
    !Number.isSafeInteger(user.id) ||
    Number(user.id) <= 0
  ) {
    throw new Error("[SixbGitHub] Connected GitHub user response is invalid.")
  }

  const displayName =
    typeof user.name === "string" ? user.name.replace(/[\x00-\x1f\x7f<>]/g, "").trim() : ""
  const name = displayName || user.login
  const email = `${user.id}+${user.login}@users.noreply.github.com`
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  }
}

/** Every requested permission at its level, nothing else beyond the implicit metadata read. */
function grantsExactly(value: unknown, requested: Readonly<Record<string, string>>): boolean {
  if (!record(value)) return false

  return (
    Object.entries(requested).every(([name, level]) => value[name] === level) &&
    Object.entries(value).every(
      ([name, level]) => Object.hasOwn(requested, name) || (name === "metadata" && level === "read")
    )
  )
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

interface ApiRequest {
  readonly authorization: string
  readonly method: "GET" | "POST" | "DELETE"
  readonly signal?: AbortSignal
  readonly body?: unknown
  /** Statuses treated as idempotent success on DELETE. */
  readonly revokeStatuses?: readonly number[]
  /** Actionable messages for statuses GitHub documents; never the response body. */
  readonly failures?: Readonly<Record<number, string>>
}

async function request(
  path: string,
  { authorization, method, signal, body, revokeStatuses = [204], failures = {} }: ApiRequest
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(`${API}${path}`, {
      method,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Authorization: authorization,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new Error("[SixbGitHub] Workspace authentication request failed.")
  }
  if (method === "DELETE" && revokeStatuses.includes(response.status)) return
  if (!response.ok) {
    throw new HttpStatusError(
      response.status,
      failures[response.status] ??
        `[SixbGitHub] Workspace authentication failed (HTTP ${response.status}).`
    )
  }
  try {
    return await response.json()
  } catch {
    throw new Error("[SixbGitHub] Workspace authentication response is invalid.")
  }
}
