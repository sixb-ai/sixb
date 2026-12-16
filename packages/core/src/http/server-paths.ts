const SERVER_TREES = ["/api", "/auth", "/ws", "/docs"]

/** Every top-level path Sixb's server answers: the four trees above and the status checks. */
export const SIXB_SERVER_ROOTS: readonly string[] = [...SERVER_TREES, "/health", "/ready"]

/**
 * Whether a request path is Sixb's server's — the API, sign-in, WebSockets, API docs and the status
 * checks — rather than the app's. The one list the server routes by and a branch's front counts as
 * use. `@sixb/app` cannot import it, so it keeps a copy that a test holds to `SIXB_SERVER_ROOTS`.
 *
 * Read decoded, so `/%61pi/project` is the API's too: whatever decodes to one of these never
 * reaches the app.
 */
export function isSixbServerPath(pathname: string): boolean {
  const path = decodedPath(pathname)
  return (
    SIXB_SERVER_ROOTS.includes(path) || SERVER_TREES.some((tree) => path.startsWith(`${tree}/`))
  )
}

function decodedPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname).replaceAll("\\", "/")
  } catch {
    return pathname
  }
}
