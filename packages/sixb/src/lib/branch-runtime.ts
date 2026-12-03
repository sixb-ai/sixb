import { BRANCH_KEY_ENV } from "@sixb/core/internal/branches"
import { assertServedHereOnly, type BrowserTopology } from "./browser-topology"
import { plainMessage, SixbCliError } from "./errors"
import type { HostedBranchRuntime } from "./hosted-branch"

// A dev process on a branch. Its host comes from the project's own `createSixb()`, which opens the
// project's providers on the branch; whoever started it, production in the branch's sandbox
// (`hosted`) or `sixb dev --branch` on a developer's computer, lets people in through the handover,
// with the key it gave the process.

/**
 * What a dev process on a branch needs before it serves: the key people are let in with, and on a
 * developer's computer, this computer only. A branch holds all of production's data, served there
 * over plain http.
 */
export function assertBranchServing(input: {
  readonly hosted: HostedBranchRuntime | null
  readonly topology: BrowserTopology
  readonly env?: Readonly<Record<string, string | undefined>>
}): void {
  if (input.hosted) return

  assertServedHereOnly(input.topology)
  if ((input.env ?? process.env)[BRANCH_KEY_ENV]) return

  throw new SixbCliError(
    "[SixbDev] SIXB_BRANCH is set, but nothing gave this computer the key the branch lets people in with: `sixb dev --branch` does, and signs you in.",
    { remediation: "Run `sixb dev --branch`, and leave SIXB_BRANCH to it." }
  )
}

/** Codes a failed connection carries, from Node, Bun and the PostgreSQL drivers. */
const UNREACHABLE =
  /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|CONNECT_TIMEOUT|ConnectionRefused|ConnectionClosed|ERR_POSTGRES_CONNECTION_(CLOSED|TIMEOUT))$/

/**
 * What `sixb dev --branch` says of a connection to production's storage this computer could not
 * make: which host, and that reaching it is the developer's to set up. Null for any other error.
 */
export function unreachable(error: unknown): SixbCliError | null {
  const failure = connectionFailure(error)
  if (!failure) return null

  const named = failure.hostname ?? failure.address
  const where = named ? `${named}${failure.port ? `:${failure.port}` : ""}` : "production's storage"

  return new SixbCliError(
    `[SixbDev] This computer could not reach ${where}: ${plainMessage(error)}. \`sixb dev --branch\` runs the branch on production's own storage, from this computer: reaching it is yours to set up.`,
    {
      remediation:
        "Connect from an address production's database and storage allow, or through the VPN that reaches them, then run `sixb dev --branch` again.",
      cause: error,
    }
  )
}

interface ConnectionFailure {
  readonly code: string
  readonly hostname?: string
  readonly address?: string
  readonly port?: number | string
}

/** The failed connection in `error` or its causes, if any. */
function connectionFailure(error: unknown): ConnectionFailure | null {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    const candidate = current as Partial<ConnectionFailure> & { readonly cause?: unknown }
    if (typeof candidate.code === "string" && UNREACHABLE.test(candidate.code)) {
      return candidate as ConnectionFailure
    }
    current = candidate.cause
  }
  return null
}
