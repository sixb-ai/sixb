const SERVER_PATH_PREFIXES = ["/api/", "/auth/", "/ws/", "/docs/"]
const SERVER_PATHS = new Set(["/api", "/auth", "/ws", "/docs", "/health", "/ready"])

/**
 * Whether a request path is Sixb's server's — the API, sign-in, WebSockets, API docs and the status
 * checks — rather than the app's. The one list the server routes by, the app keeps its files and
 * pages out of, and a branch's front counts as use.
 *
 * Read decoded, so `/%61pi/project` is the API's too: whatever decodes to one of these never
 * reaches the app.
 */
export function isSixbServerPath(pathname: string): boolean {
  const path = decodedPath(pathname)
  return SERVER_PATHS.has(path) || SERVER_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))
}

function decodedPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname).replaceAll("\\", "/")
  } catch {
    return pathname
  }
}
