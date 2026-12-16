import { SixbCliError } from "./errors"
import { configuredOrigin, normalizeOrigin } from "./public-origin"

/**
 * The process resolving the HTTP topology. Both `dev` and `web` serve the app and the API on one
 * port and one origin; `dev` defaults to loopback and infers `http://localhost:<port>`, while
 * `web` listens on every interface and requires an explicit public origin.
 */
export type BrowserRole = "dev" | "web"

export interface BrowserTopologyOptions {
  readonly role: BrowserRole
  readonly host?: string
  readonly port?: string
  readonly publicOrigin?: string
  /** The web role serves the API alone: its public origin is no app's. */
  readonly apiOnly?: boolean
}

export interface BrowserTopology {
  readonly host: string
  readonly port: number
  readonly publicOrigin: string
  /** Where shared links open, from `SIXB_SHARE_PUBLIC_ORIGIN`; `null` opens them on `publicOrigin`. */
  readonly sharePublicOrigin: string | null
  /**
   * The browser origins that may call the API with a session, the app's first: the public origin
   * unless the role serves the API alone, `http://localhost:<port>` in `sixb dev` behind a tunnel,
   * then `SIXB_ALLOWED_ORIGINS`, for an app served somewhere else.
   */
  readonly allowedBrowserOrigins: readonly string[]
}

/**
 * A production role sits behind a load balancer and has to accept its traffic. A dev
 * server does not: binding every interface put the project's data — and an API that is
 * usually running with auth disabled — on the local network, which on a café or office
 * network means anyone on it. `--host 0.0.0.0` opts back in.
 */
const DEFAULT_PRODUCTION_HOST = "0.0.0.0"
const DEFAULT_DEVELOPMENT_HOST = "127.0.0.1"
const DEFAULT_PORT = 3000

export function resolveBrowserTopology(options: BrowserTopologyOptions): BrowserTopology {
  const host =
    options.host ?? (options.role === "dev" ? DEFAULT_DEVELOPMENT_HOST : DEFAULT_PRODUCTION_HOST)
  const port = parsePort(options.port, "port") ?? DEFAULT_PORT

  const publicOrigin =
    configuredOrigin(options.publicOrigin, "SIXB_PUBLIC_ORIGIN", "public origin") ??
    localOrigin(options.role, port) ??
    refusePublicOrigin("SIXB_PUBLIC_ORIGIN")

  // Only a deployment has a share domain: `sixb dev` opens links on the app it serves.
  const sharePublicOrigin =
    options.role === "dev"
      ? null
      : configuredOrigin(undefined, "SIXB_SHARE_PUBLIC_ORIGIN", "share public origin")

  const local = localOrigin(options.role, port)
  const allowedBrowserOrigins = [
    ...new Set([
      ...(options.apiOnly ? [] : [publicOrigin]),
      ...(local ? [local] : []),
      ...listedOrigins("SIXB_ALLOWED_ORIGINS"),
    ]),
  ]

  return {
    host,
    port,
    publicOrigin,
    sharePublicOrigin,
    allowedBrowserOrigins,
  }
}

/**
 * Where a `sixb dev` page calls the API, or `undefined` for the origin it was opened on. Behind a
 * tunnel the server signs in and frames artifacts on the public origin, so a page opened on
 * localhost calls it there too, as an allowed origin.
 */
export function devAppApiBaseUrl(topology: BrowserTopology): string | undefined {
  return topology.publicOrigin === localOrigin("dev", topology.port)
    ? undefined
    : topology.publicOrigin
}

export function servedUrl(topology: BrowserTopology): string {
  return topology.publicOrigin
}

export function apiUrl(topology: BrowserTopology): string {
  return new URL("/api", topology.publicOrigin).toString().replace(/\/$/, "")
}

export function apiDocsUrl(topology: BrowserTopology): string {
  return new URL("/docs", topology.publicOrigin).toString()
}

export function apiEventsUrl(topology: BrowserTopology): string {
  const url = new URL("/ws/events", topology.publicOrigin)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url.toString()
}

/** Every origin a comma-separated variable lists. */
function listedOrigins(envName: string): string[] {
  return (process.env[envName] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => normalizeOrigin(value, envName))
}

/** The local default, or `null` outside `sixb dev`, where an origin behind a proxy is a guess. */
function localOrigin(role: BrowserRole, port: number): string | null {
  return role === "dev" ? `http://localhost:${port}` : null
}

function refusePublicOrigin(envName: string): never {
  throw new Error(
    `[SixbCLI] Production serving requires ${envName} or --${toKebabCase(envName.replace(/^SIXB_/, "").toLowerCase())}.`
  )
}

/** The port a flag set, or `undefined` when it did not. `label` names the flag in the error. */
function parsePort(value: string | undefined, label: string): number | undefined {
  if (!value) {
    return undefined
  }

  const port = Number.parseInt(value, 10)
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || String(port) !== value.trim()) {
    throw new Error(`[SixbCLI] --${label} must be a valid TCP port.`)
  }

  return port
}

function toKebabCase(value: string): string {
  return value.replaceAll("_", "-")
}

/**
 * What a branch's runtime on this computer would expose beyond it: a bind address or a public
 * origin, from a flag or from `SIXB_PUBLIC_ORIGIN`. Only the person who attached the branch signs
 * in there, through the link the supervisor hands this computer's browser, and the runtime answers
 * this computer's names only: anything that exposes it is refused.
 */
export function exposedBeyondThisMachine(topology: BrowserTopology): string[] {
  return [topology.host, topology.publicOrigin].filter((value) => !namesThisMachine(value))
}

/** Refuses a topology a branch would serve beyond this computer on, saying what to drop. */
export function assertServedHereOnly(topology: BrowserTopology): void {
  const exposed = exposedBeyondThisMachine(topology)
  if (exposed.length === 0) return

  throw new SixbCliError(
    `[SixbDev] A branch runs on this computer only, since it serves production's data over plain http: ${exposed.join(", ")} would let others reach it.`,
    {
      remediation:
        "Drop --host and --public-origin (or SIXB_PUBLIC_ORIGIN), or point them at localhost.",
    }
  )
}

function namesThisMachine(value: string): boolean {
  const host = (/^[a-z]+:\/\//i.test(value) ? new URL(value).hostname : value).toLowerCase()
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  )
}
