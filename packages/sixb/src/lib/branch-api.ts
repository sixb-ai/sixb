import { age } from "@sixb/cli"
import {
  type AttachBranchResponses,
  attachBranch,
  createBranch,
  isSixbApiError,
  type ListBranchesResponses,
  listBranches,
  type RenewBranchAttachmentResponses,
  releaseBranchAttachment,
  renewBranchAttachment,
} from "@sixb/client"
import { type Connection, connect } from "./connection"
import { SixbCliError } from "./errors"

// Production's branch routes, as `sixb dev --branch` calls them with the developer's own sign-in:
// what it needs of them, their refusals in words. `sixb branches` and `sixb preview` call the same
// routes from `@sixb/cli`.

/** A branch as production lists it. */
export type BranchSummary = ListBranchesResponses[200]["branches"][number]

/** Production's branches, and what it lacks to branch its data or run one in a sandbox. */
export type BranchListing = ListBranchesResponses[200]

/** A machine's lease on a branch, and what it runs the branch with. */
export type BranchAttachment = AttachBranchResponses[200]["attachment"]

/**
 * A renewed lease: until when, where the git branch's remote stands, which a push moves, and
 * whether the branch's sandbox runs it once this computer lets go.
 */
export type LeaseRenewal = RenewBranchAttachmentResponses[200]

/** What production answers an attach: progress while it copies its data, then the lease. */
export type AttachAnswer =
  | { readonly status: "waiting"; readonly branch: BranchSummary; readonly retryAfterMs: number }
  | { readonly status: "attached"; readonly attachment: BranchAttachment }

/** Another computer runs the branch: production names it, and whose it is. */
export class BranchAttachedError extends SixbCliError {
  constructor(message: string, name: string) {
    super(`[SixbCLI] ${held(message)}`, {
      remediation: `Wait until they stop, or run \`sixb dev --branch ${name} --take-over\` to take it.`,
    })
    this.name = "BranchAttachedError"
  }
}

/** This computer's lease ended: taken over, lapsed, or the branch was refreshed or deleted. */
export class AttachmentEndedError extends SixbCliError {
  constructor(message: string, options: { readonly name: string; readonly remediation?: string }) {
    super(`[SixbCLI] ${plain(message).replace(/\s*Attach again\.$/, "")}`, {
      remediation:
        options.remediation ??
        `Run \`sixb dev --branch ${options.name}\` again, with --take-over if another computer took it.`,
    })
    this.name = "AttachmentEndedError"
  }
}

/** Production did not answer: nothing it decided, so worth asking again. */
export class ProductionUnansweredError extends SixbCliError {
  constructor(doing: string, cause: string) {
    super(
      `[SixbCLI] Production did not answer as it tried to ${doing}${cause ? ` (${cause})` : ""}.`,
      { remediation: "Check that production's API is reachable from here." }
    )
    this.name = "ProductionUnansweredError"
  }
}

/** What `sixb dev --branch` asks of production's branches. */
export interface BranchesApi {
  /** Production's API, where this computer holds its lease. */
  readonly apiUrl: string
  list(signal?: AbortSignal): Promise<BranchListing>
  /**
   * Creates the branch, production branching its data; one that exists stays as it is, except a
   * copy that failed, which is asked for again.
   */
  create(name: string, signal?: AbortSignal): Promise<BranchSummary>
  attach(
    name: string,
    options: { machine: string; takeOver: boolean },
    signal?: AbortSignal
  ): Promise<AttachAnswer>
  renew(name: string, lease: LeaseRef): Promise<LeaseRenewal>
  release(name: string, lease: LeaseRef, signal?: AbortSignal): Promise<void>
}

export interface LeaseRef {
  readonly id: string
  readonly secret: string
}

/**
 * Production's branches, signed in as the CLI's profile: `sixb login <production api url>` first.
 */
export async function productionBranches(
  input: { readonly apiUrl?: string; readonly profile?: string; readonly token?: string } = {}
): Promise<BranchesApi> {
  const connection = await connect(input)
  if (!("client" in connection)) {
    const where = connection.apiUrl || "production's API"
    throw new SixbCliError(
      `[SixbCLI] Branches run next to production, as you: sign in to ${where} first.`,
      {
        remediation: `Run \`sixb login ${connection.apiUrl || "<production api url>"}\`.${
          connection.message ? ` (${connection.message})` : ""
        }`,
      }
    )
  }

  return branchesOf(connection)
}

/** The branch routes on a connection: its client refreshes the sign-in as it goes. */
export function branchesOf(connection: Connection): BranchesApi {
  const { client } = connection

  return {
    apiUrl: connection.apiUrl,

    async list(signal) {
      const result = await listBranches({ client, ...(signal ? { signal } : {}) })
      return answer(result, "list the branches")
    },

    async create(name, signal) {
      const result = await createBranch({ client, body: { name }, ...(signal ? { signal } : {}) })
      return answer(result, "create the branch")
    },

    async attach(name, options, signal) {
      const result = await attachBranch({
        client,
        body: {
          name,
          machine: options.machine,
          ...(options.takeOver ? { takeOver: true } : {}),
        },
        ...(signal ? { signal } : {}),
      })
      if (result.error) {
        throw attachRefusal(name, result.error, result.response, AttachRefusal.attach)
      }
      return answer(result, "attach this computer") as AttachAnswer
    },

    async renew(name, lease) {
      const result = await renewBranchAttachment({
        client,
        body: { name, ...lease },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (result.error) {
        throw attachRefusal(name, result.error, result.response, AttachRefusal.renew)
      }
      return answer(result, "keep the branch")
    },

    async release(name, lease, signal) {
      const result = await releaseBranchAttachment({
        client,
        body: { name, ...lease },
        ...(signal ? { signal } : {}),
      })
      answer(result, "hand the branch back")
    },
  }
}

/** How long a renewal may take: a lease lasts a minute, and it renews every 20 s. */
const REQUEST_TIMEOUT_MS = 15_000

const AttachRefusal = {
  attach: "attach this computer",
  renew: "keep the branch",
} as const

/** A coded refusal as its own error: a takeover to offer, or a lease to stop on. */
function attachRefusal(
  name: string,
  error: unknown,
  response: Response | undefined,
  doing: (typeof AttachRefusal)[keyof typeof AttachRefusal]
): Error {
  const body = bodyOf(error)
  const message = typeof body.error === "string" ? body.error : ""

  if (body.code === "branch.attached") return new BranchAttachedError(message, name)
  if (body.code === "branch.attachment_ended") return new AttachmentEndedError(message, { name })

  if (doing === AttachRefusal.renew && response?.status === 401) {
    return new AttachmentEndedError("Production no longer knows your sign-in.", {
      name,
      remediation: "Run `sixb login <production api url>`, then `sixb dev --branch` again.",
    })
  }
  // A renewal refused for the grant: this person may manage branches no more.
  if (doing === AttachRefusal.renew && response?.status === 403) {
    return new AttachmentEndedError(
      message || "You may no longer manage branches, so this computer runs the branch no more.",
      { name, remediation: "Ask someone who manages the project's code to grant you that." }
    )
  }
  return apiFailure(doing, response?.status, message || errorText(error))
}

/** The data of a result, or why production refused. */
function answer<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response?: Response },
  doing: string
): T {
  if (result.error === undefined && result.data !== undefined) return result.data

  const body = bodyOf(result.error)
  throw apiFailure(
    doing,
    result.response?.status,
    typeof body.error === "string" ? body.error : errorText(result.error)
  )
}

/** Production's answer to a refused request: the client wraps it in an error of its own. */
function bodyOf(error: unknown): { readonly error?: unknown; readonly code?: unknown } {
  const body = isSixbApiError(error) ? error.body : error
  return typeof body === "object" && body !== null ? body : {}
}

function apiFailure(doing: string, status: number | undefined, message: string): SixbCliError {
  if (status === undefined) return new ProductionUnansweredError(doing, plain(message))

  if (status === 401) {
    return new SixbCliError("[SixbCLI] Production no longer knows your sign-in.", {
      remediation: "Run `sixb login <production api url>` again.",
    })
  }
  // Refused for who is asking, a service account or a token narrower than its person: production
  // says why, and what to do, in a sentence of its own. A missing grant names a principal.
  if (status === 403 && message.startsWith("[Sixb] ") && !message.startsWith("[Sixb] Principal ")) {
    return new SixbCliError(`[SixbCLI] ${plain(message)}`)
  }
  if (status === 403) {
    return new SixbCliError(
      `[SixbCLI] You may not manage branches in production, so it would not ${doing}.`,
      { remediation: "Ask someone who manages the project's code to grant you that." }
    )
  }
  return new SixbCliError(
    `[SixbCLI] Production would not ${doing}: ${plain(message) || `HTTP ${status}`}`
  )
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === "string" ? error : ""
}

/** Production's message without its own prefix: the CLI's error carries one. */
function plain(message: string): string {
  return message.replace(/^\[Sixb[A-Za-z]*\]\s*/, "")
}

/**
 * Production's "runs on Ada's machine (ada-mbp) since <ISO time>", its time made an age, and
 * without its own advice: the CLI's remediation says what to do.
 */
function held(message: string): string {
  return plain(message)
    .replace(
      / since (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/,
      (_, at: string) => `, attached ${age(Date.parse(at))}`
    )
    .replace(/\s*Wait until they stop, or take it over to end theirs\.$/, "")
}
