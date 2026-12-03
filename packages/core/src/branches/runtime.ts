import type { HostedBranchError, HostedBranchState } from "../storage/branches"

/**
 * A branch production runs: the project's own `sixb dev`, in branch mode, with production's
 * values, behind a front that answers on one port whatever state the project is in, and only to
 * requests that carry the branch's key. What else it needs is in its environment, never on its
 * command line.
 */

/**
 * The key the handover asks for. On a branch production runs, its front asks every request for it
 * too; `sixb dev --branch` draws one for each run.
 */
export const BRANCH_KEY_ENV = "SIXB_BRANCH_KEY"

/**
 * The port the runtime's front listens on, in the sandbox. The API listens on the next port and
 * the project's app on the one after, both only where the front reaches them.
 */
export const BRANCH_PORT_ENV = "SIXB_BRANCH_PORT"

/** Where the front is reached from outside the sandbox: the app sends its API requests there. */
export const BRANCH_PUBLIC_ORIGIN_ENV = "SIXB_BRANCH_PUBLIC_ORIGIN"

/** Production's app, when the deployment says where: the branch's banner links back to it. */
export const BRANCH_PRODUCTION_ORIGIN_ENV = "SIXB_BRANCH_PRODUCTION_ORIGIN"

/**
 * Paths the front sends to the API; everything else goes to the project's app, the app's own
 * `/__sixb/assets/*` and `/__sixb/dev-reload.js` included. The front answers
 * {@link BRANCH_STATUS_PATH} itself.
 */
export function isBranchApiPath(pathname: string): boolean {
  return (
    BRANCH_API_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ||
    BRANCH_API_PATHS.includes(pathname)
  )
}

const BRANCH_API_PREFIXES = ["/api/", "/auth/", "/ws/", "/docs/"]
const BRANCH_API_PATHS = ["/api", "/docs", "/health", "/ready"]

/** The header production sends the key in. */
export const BRANCH_KEY_HEADER = "x-sixb-branch-key"

/** Where the front answers with {@link BranchRuntimeStatus}. */
export const BRANCH_STATUS_PATH = "/__sixb/branch"

/** What a branch's runtime serves right now: the generation its front last started. */
export interface BranchRuntimeStatus {
  readonly branch: string
  /** Counts restarts: every change that reaches the checkout starts a new generation. */
  readonly generation: number
  readonly state: Extract<HostedBranchState, "starting" | "ready" | "failed">
  /** The checkout's commit when the generation started. */
  readonly commit: string | null
  readonly error: HostedBranchError | null
  /** Requests the front forwarded since it started: production's own status reads not counted. */
  readonly requests: number
}

/** Reads a front's answer, or null when it isn't one. */
export function parseBranchRuntimeStatus(value: unknown): BranchRuntimeStatus | null {
  if (typeof value !== "object" || value === null) return null

  const status = value as Record<string, unknown>
  if (status.state !== "starting" && status.state !== "ready" && status.state !== "failed") {
    return null
  }

  const error = status.error as Record<string, unknown> | null
  return {
    branch: String(status.branch),
    generation: Number(status.generation),
    requests: typeof status.requests === "number" ? status.requests : 0,
    state: status.state,
    commit: typeof status.commit === "string" ? status.commit : null,
    error:
      error && typeof error.message === "string"
        ? {
            message: error.message,
            ...(typeof error.file === "string" ? { file: error.file } : {}),
          }
        : null,
  }
}
