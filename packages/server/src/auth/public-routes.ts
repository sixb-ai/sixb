import { ARTIFACT_FRAME_ROUTE_PREFIX } from "@sixb/core/internal/artifacts/frames"
import { isCsrfExemptMethod } from "@sixb/core/internal/auth"
import { FILE_DOWNLOAD_ROUTE_PREFIX } from "@sixb/core/internal/blob-storage"
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
} from "@sixb/core/internal/branches"
import {
  LAKE_BRANCH_FILES_ROUTE_PREFIX,
  LAKE_SLICE_FILES_ROUTE_PREFIX,
} from "@sixb/core/internal/lake-slices"
import { isSharedAccessPublicPath } from "./shared-access"

const CONNECTOR_OAUTH_CALLBACK_PATH = "/auth/connectors/callback"

export type RouteAccessKind = "public" | "api" | "html" | "websocket"

export interface RouteAccess {
  readonly kind: RouteAccessKind
  readonly csrfProtected: boolean
}

export function classifyRoute(request: Request): RouteAccess {
  const url = new URL(request.url)
  const { pathname } = url

  if (isPublicRoute(pathname, request.method)) {
    return { kind: "public", csrfProtected: false }
  }

  if (pathname.startsWith("/ws/")) {
    return { kind: "websocket", csrfProtected: false }
  }

  if (pathname.startsWith("/api/")) {
    return { kind: "api", csrfProtected: !isCsrfExemptMethod(request.method) }
  }

  if (pathname === "/auth/device" || pathname === "/docs" || pathname.startsWith("/docs/")) {
    return { kind: "html", csrfProtected: !isCsrfExemptMethod(request.method) }
  }

  // Unreachable today — every registered route matches a branch above, and an unregistered
  // path 404s before these hooks run. It defaults to `api` so the next route mounted outside
  // those prefixes is protected until someone puts it on the allow-list, not the reverse.
  return { kind: "api", csrfProtected: !isCsrfExemptMethod(request.method) }
}

export function isPublicRoute(pathname: string, method: string): boolean {
  const normalizedMethod = method.toUpperCase()

  if (normalizedMethod === "OPTIONS") {
    return true
  }

  if (isSharedAccessPublicPath(pathname, method)) {
    return true
  }

  if ((pathname === "/favicon.svg" || pathname === "/favicon.ico") && normalizedMethod === "GET") {
    return true
  }

  if ((pathname === "/health" || pathname === "/ready") && normalizedMethod === "GET") {
    return true
  }

  // A signed download URL is read by services that cannot hold a session, such as a social network
  // fetching media to publish. The signed token in the path is the credential.
  if (
    pathname.startsWith(FILE_DOWNLOAD_ROUTE_PREFIX) &&
    (normalizedMethod === "GET" || normalizedMethod === "HEAD")
  ) {
    return true
  }

  // A branch holds no session in production: it reads its slice's lake files with the slice token
  // it sends as a bearer, which the route checks itself and which reads nothing else.
  if (
    pathname.startsWith(LAKE_SLICE_FILES_ROUTE_PREFIX) &&
    (normalizedMethod === "GET" || normalizedMethod === "HEAD")
  ) {
    return true
  }

  // The same slice token reads, writes and deletes the files the branch writes, under its slice's
  // own prefix, which the route checks itself. It is a bearer no browser sends on its own, so a
  // write here cannot be forged across sites.
  if (
    pathname.startsWith(LAKE_BRANCH_FILES_ROUTE_PREFIX) &&
    ["GET", "HEAD", "PUT", "DELETE"].includes(normalizedMethod)
  ) {
    return true
  }

  // A frame's page is sandboxed with an opaque origin, so it cannot hold a session either. The
  // token in a frame link's path is the credential.
  if (
    pathname.startsWith(ARTIFACT_FRAME_ROUTE_PREFIX) &&
    (normalizedMethod === "GET" || normalizedMethod === "HEAD")
  ) {
    return true
  }

  // Public because a webhook cannot carry a session: the signature its connector
  // verifies is the credential. POST only — `WebhookDefinition.method` is the literal
  // `"POST"`, so nothing else is ever registered here, and the allow-list should not be
  // wider than what it allows.
  if (pathname.startsWith("/api/webhooks/") && normalizedMethod === "POST") {
    return true
  }

  // A branch production runs: production prepares a session with the branch's key, which the
  // route checks itself; a browser trades the code it was given for that session.
  if (pathname === BRANCH_HANDOVER_PREPARE_PATH && normalizedMethod === "POST") {
    return true
  }
  if (pathname === BRANCH_HANDOVER_SIGN_IN_PATH && normalizedMethod === "GET") {
    return true
  }

  if (pathname === "/api/auth/session" && normalizedMethod === "GET") {
    return true
  }

  if (pathname === "/api/auth/sign-out" && normalizedMethod === "POST") {
    return true
  }

  // The refresh token in the body is the credential; the access token it replaces has expired.
  if (
    (pathname === "/api/auth/device-authorizations" ||
      pathname === "/api/auth/device-authorizations/token" ||
      pathname === "/api/auth/refresh") &&
    normalizedMethod === "POST"
  ) {
    return true
  }

  // Native HTML forms cannot set the CSRF header. The handler authenticates the
  // browser session and verifies the submitted token against the CSRF cookie.
  if (pathname === "/auth/device" && normalizedMethod === "POST") {
    return true
  }

  if (
    pathname.startsWith("/auth/assets/") &&
    (normalizedMethod === "GET" || normalizedMethod === "HEAD")
  ) {
    return true
  }

  if (pathname === "/auth/sign-in" && (normalizedMethod === "GET" || normalizedMethod === "POST")) {
    return true
  }

  // Where a signed-out browser waits to be approved from another one. The HttpOnly cookie it was
  // given when it started is the credential, and the page only ever reads.
  if (pathname === "/auth/sign-in/device" && normalizedMethod === "GET") {
    return true
  }

  // GET renders the magic-link confirmation page; POST consumes the emailed
  // token. The token itself is the credential, and no CSRF cookie exists yet.
  if (
    pathname === "/auth/callback" &&
    (normalizedMethod === "GET" || normalizedMethod === "POST")
  ) {
    return true
  }

  // The callback proves one-use OAuth state plus a dedicated HttpOnly browser binding. PKCE then
  // binds the code exchange to the attempt created by the authorized initiating request. Elysia
  // routes both trailing-slash variants; some providers require the slash in the registered URI.
  if (
    (pathname === CONNECTOR_OAUTH_CALLBACK_PATH ||
      pathname === `${CONNECTOR_OAUTH_CALLBACK_PATH}/`) &&
    normalizedMethod === "GET"
  ) {
    return true
  }

  return false
}
