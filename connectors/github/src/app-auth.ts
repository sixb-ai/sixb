import { createPrivateKey, type KeyObject, sign } from "node:crypto"
import { requireInProduction } from "@sixb/core"
import type { GitHubApp, GitHubAppAuthOptions } from "./types/options"

const GITHUB_API_VERSION = "2022-11-28"
const REQUEST_TIMEOUT_MS = 30_000
const REFRESH_SKEW_MS = 60_000

/**
 * Each `githubApp()`'s credentials, for the connector that is given one. Kept here rather than on
 * the object, which project code may log or serialize.
 */
const appCredentials = new WeakMap<GitHubApp, GitHubAppAuthOptions>()

export function registerGitHubApp(app: GitHubApp, options: GitHubAppAuthOptions): void {
  appCredentials.set(app, { ...options })
}

export function githubAppOptionsOf(app: GitHubApp | GitHubAppAuthOptions): GitHubAppAuthOptions {
  if (!("authorize" in app)) return app

  const options = appCredentials.get(app)
  if (!options) {
    throw new Error(
      "[SixbGitHub] auth.app must be what githubApp() returned, or the App's appId and privateKey."
    )
  }
  return options
}

export interface AppJwtSigner {
  readonly appId: string
  /** Throws when the App ID or private key is absent. */
  assertCredentials(): void
  signJwt(): string
}

export function createAppJwtSigner(options: GitHubAppAuthOptions): AppJwtSigner {
  // Malformed credentials fail here; absent ones fail on use, so a project loads without them.
  const configuredId = isAbsent(options.appId) ? undefined : parseAppId(options.appId)
  const configuredKey = isAbsent(options.privateKey)
    ? undefined
    : parseAppPrivateKey(options.privateKey)

  requireInProduction(
    "SixbGitHub",
    { appId: options.appId, privateKey: options.privateKey },
    { installationId: options.installationId }
  )

  const credentials = () => ({
    appId: configuredId ?? parseAppId(options.appId),
    key: configuredKey ?? parseAppPrivateKey(options.privateKey),
  })

  return {
    get appId() {
      return credentials().appId
    },
    assertCredentials() {
      credentials()
    },
    signJwt() {
      const { appId, key } = credentials()
      const now = Math.floor(Date.now() / 1000)
      const input = [
        Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url"),
        Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })).toString(
          "base64url"
        ),
      ].join(".")
      return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`
    },
  }
}

/** Unset, or set to nothing, as opposed to malformed. */
export function isAbsent(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && !value.trim())
}

export function parseAppId(appId: unknown): string {
  if (typeof appId !== "string" || !/^[1-9][0-9]*$/.test(appId)) {
    throw new Error("[SixbGitHub] App ID must be a positive numeric string.")
  }
  return appId
}

/** Accept newlines escaped as a literal `\n`: a PEM key never contains a backslash. */
export function parseAppPrivateKey(value: unknown): KeyObject {
  try {
    const key = createPrivateKey(String(value).replaceAll("\\n", "\n"))
    if (key.asymmetricKeyType !== "rsa") throw new Error()
    return key
  } catch {
    throw new Error(
      "[SixbGitHub] App private key must be a valid RSA PEM key (escaped \\n newlines are accepted)."
    )
  }
}

export interface InstallationTokenHandle {
  readonly accessToken: string
  invalidate(): void
}

export interface AppInstallationTokenSource {
  get(signal?: AbortSignal): Promise<InstallationTokenHandle>
  revokeCurrent(): Promise<void>
}

interface CachedInstallationToken {
  readonly accessToken: string
  readonly expiresAtMs: number
  readonly revision: number
}

/** The token source of the one installation `options.installationId` names. */
export function createAppInstallationTokenSource(
  options: GitHubAppAuthOptions,
  apiBaseUrl: URL
): AppInstallationTokenSource {
  return installationTokenSource(
    createAppJwtSigner(options),
    parseInstallationId(options.installationId),
    apiBaseUrl
  )
}

function installationTokenSource(
  signer: AppJwtSigner,
  installationId: string,
  apiBaseUrl: URL,
  onGone: () => void = () => {}
): AppInstallationTokenSource {
  let current: CachedInstallationToken | undefined
  let inflight: Promise<CachedInstallationToken> | undefined
  let nextRevision = 0
  let rejectedRevision = -1

  // Every caller waiting for a token shares this request, so only its own timeout bounds it: one
  // caller's abort must not fail the others.
  const fetchFresh = async (): Promise<CachedInstallationToken> => {
    const response = await fetch(
      new URL(`app/installations/${installationId}/access_tokens`, apiBaseUrl),
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${signer.signJwt()}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
      }
    )
    if (!response.ok) {
      // 404: the account uninstalled the App. 403: it suspended it.
      if (response.status === 403 || response.status === 404) onGone()
      const body = await response.text().catch(() => "")
      throw new Error(
        `[SixbGitHub] GitHub App installation token request failed with ${response.status}: ${body}`
      )
    }
    const payload: unknown = await response.json()
    if (
      typeof payload !== "object" ||
      payload === null ||
      typeof (payload as Record<string, unknown>).token !== "string" ||
      !(payload as Record<string, unknown>).token ||
      /[\r\n]/.test((payload as Record<string, unknown>).token as string) ||
      typeof (payload as Record<string, unknown>).expires_at !== "string"
    ) {
      throw new Error("[SixbGitHub] GitHub App installation token response is invalid.")
    }
    const accessToken = (payload as Record<string, unknown>).token as string
    const expiresAtMs = new Date(
      (payload as Record<string, unknown>).expires_at as string
    ).getTime()
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new Error("[SixbGitHub] GitHub App installation token expiry is invalid.")
    }
    const entry: CachedInstallationToken = {
      accessToken,
      expiresAtMs,
      revision: ++nextRevision,
    }
    current = entry
    return entry
  }

  return {
    async get(signal?: AbortSignal): Promise<InstallationTokenHandle> {
      // Before any request starts: a caller that already gave up must not leave one behind that
      // nobody waits for.
      signal?.throwIfAborted()

      const reusable =
        current !== undefined &&
        current.revision > rejectedRevision &&
        current.expiresAtMs > Date.now() + REFRESH_SKEW_MS
      let resolved: CachedInstallationToken
      if (reusable && current) {
        resolved = current
      } else {
        inflight ??= fetchFresh().finally(() => {
          inflight = undefined
        })
        resolved = await waitUnlessAborted(inflight, signal)
      }
      return {
        accessToken: resolved.accessToken,
        invalidate() {
          rejectedRevision = Math.max(rejectedRevision, resolved.revision)
        },
      }
    },
    async revokeCurrent(): Promise<void> {
      const active = current
      current = undefined
      if (!active) return
      await fetch(new URL("installation/token", apiBaseUrl), {
        method: "DELETE",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${active.accessToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
      }).catch(() => undefined)
    },
  }
}

/** No installation can serve the request, so retrying it cannot help. */
export class AppInstallationUnavailableError extends Error {}

export interface AppInstallations {
  readonly signer: AppJwtSigner
  /** One installation's token source, created on first use and kept for the process. */
  source(installationId: string | number): AppInstallationTokenSource
  /**
   * The token source for a request: the configured installation, or else the installation of the
   * repository or organization the request's path addresses.
   */
  sourceFor(path: string, signal?: AbortSignal): Promise<AppInstallationTokenSource>
  revokeAll(): Promise<void>
}

interface InstallationLookup {
  readonly pending: Promise<string>
  installationId?: string
}

/**
 * Every installation of one GitHub App. Each account's installation is looked up once with the
 * App's JWT and remembered; a lookup that fails is forgotten so that the next request retries,
 * and an installation GitHub no longer issues tokens for is forgotten with its accounts so that a
 * reinstall, which gets a new ID, is found again.
 */
export function createAppInstallations(
  options: GitHubAppAuthOptions,
  apiBaseUrl: URL
): AppInstallations {
  const signer = createAppJwtSigner(options)
  const configured = isAbsent(options.installationId)
    ? undefined
    : parseInstallationId(options.installationId)
  const sources = new Map<string, AppInstallationTokenSource>()
  const lookups = new Map<string, InstallationLookup>()

  const forget = (installationId: string) => {
    sources.delete(installationId)
    for (const [account, lookup] of lookups) {
      if (lookup.installationId === installationId) lookups.delete(account)
    }
  }

  const source = (value: string | number) => {
    const installationId = parseInstallationId(value)
    let existing = sources.get(installationId)
    if (!existing) {
      existing = installationTokenSource(signer, installationId, apiBaseUrl, () =>
        forget(installationId)
      )
      sources.set(installationId, existing)
    }
    return existing
  }

  const lookUp = (target: InstallationTarget): Promise<string> => {
    const account = target.account.toLowerCase()
    const known = lookups.get(account)
    if (known) return known.pending

    const pending = findInstallation(signer, apiBaseUrl, target)
    const lookup: InstallationLookup = { pending }
    lookups.set(account, lookup)
    pending.then(
      (installationId) => {
        lookup.installationId = installationId
      },
      () => {
        if (lookups.get(account) === lookup) lookups.delete(account)
      }
    )
    return pending
  }

  return {
    signer,
    source,
    async sourceFor(path, signal) {
      if (configured) return source(configured)

      signal?.throwIfAborted()
      const target = installationTarget(path, apiBaseUrl)
      if (!target) {
        throw new AppInstallationUnavailableError(
          "[SixbGitHub] This request addresses no repository or organization, so no App " +
            "installation applies to it. Set auth.app.installationId, or use client.installation(id)."
        )
      }
      return source(await waitUnlessAborted(lookUp(target), signal))
    },
    async revokeAll() {
      const active = [...sources.values()]
      sources.clear()
      await Promise.all(active.map((entry) => entry.revokeCurrent()))
    },
  }
}

interface InstallationTarget {
  readonly account: string
  /** Where GitHub answers with the installation that covers this target. */
  readonly lookupPath: string
  readonly label: string
}

/** The repository or organization a request path addresses, relative to the API base. */
export function installationTarget(path: string, apiBaseUrl: URL): InstallationTarget | undefined {
  let pathname = new URL(path, apiBaseUrl).pathname
  const base = apiBaseUrl.pathname.replace(/\/$/, "")
  if (base && pathname.startsWith(`${base}/`)) pathname = pathname.slice(base.length)

  const [, scope, account, repo] = pathname.split("/")
  if (scope === "repos" && account && repo) {
    return {
      account: decodeURIComponent(account),
      lookupPath: `repos/${account}/${repo}/installation`,
      label: `${decodeURIComponent(account)}/${decodeURIComponent(repo)}`,
    }
  }
  if (scope === "orgs" && account) {
    return {
      account: decodeURIComponent(account),
      lookupPath: `orgs/${account}/installation`,
      label: decodeURIComponent(account),
    }
  }
  return undefined
}

async function findInstallation(
  signer: AppJwtSigner,
  apiBaseUrl: URL,
  target: InstallationTarget
): Promise<string> {
  // Shared by every request for the same account, so only its own timeout bounds it.
  const response = await fetch(new URL(target.lookupPath, apiBaseUrl), {
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${signer.signJwt()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    },
  })
  if (response.status === 404) {
    await response.body?.cancel()
    throw new AppInstallationUnavailableError(
      `[SixbGitHub] The GitHub App is not installed on ${target.label}.`
    )
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(
      `[SixbGitHub] GitHub App installation lookup for ${target.label} failed with ` +
        `${response.status}: ${body}`
    )
  }
  const payload: unknown = await response.json()
  const id =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>).id
      : undefined
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("[SixbGitHub] GitHub App installation lookup response is invalid.")
  }
  return String(id)
}

/** Waits for a shared request, but stops waiting when this caller's signal aborts. */
function waitUnlessAborted<T>(shared: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return shared

  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })

    shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

function parseInstallationId(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("[SixbGitHub] App installation ID must be a positive integer.")
    }
    return String(value)
  }
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) {
    return value
  }
  throw new Error("[SixbGitHub] App installation ID must be a positive integer.")
}
