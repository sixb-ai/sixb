import { age } from "@sixb/cli"
import {
  closeBranchCopy,
  createBranchCopy,
  isSixbApiError,
  keepBranchCopyOpen,
  type ListBranchesResponses,
  listBranches,
  type OpenBranchCopyResponses,
  openBranchCopy,
} from "@sixb/client"
import { type Connection, signedInClient } from "./connection"
import { SixbCliError } from "./errors"

// Production's branch routes, as `sixb dev --branch` calls them with the developer's own sign-in:
// what it needs of them, their refusals in words. `sixb deploy --preview` calls its own from
// `preview-api.ts`, and `sixb branches` and `sixb preview` call production from `@sixb/cli`.

/** Production's branches, and what it lacks to copy its data. */
export type BranchListing = ListBranchesResponses[200]

/** A copy of production's data, as production shows it while it makes it. */
export type CopySummary = OpenBranchCopyResponses[202]["copy"]

/** What production answers an open: progress while it makes the copy, then the copy. */
export type OpenAnswer = OpenBranchCopyResponses[200 | 202]

/** The copy this computer opened, and what it runs it with. */
export type CopyOpened = OpenBranchCopyResponses[200]["opened"]

/** Names this computer's run to production. */
export type CopyRun = Pick<CopyOpened, "copy" | "runtime" | "branch">

/** The developer runs their copy somewhere else: production names where. */
export class CopyOpenError extends SixbCliError {
  constructor(message: string) {
    super(`[SixbCLI] ${opened(message)}`, {
      remediation: "Stop `sixb dev --branch` there, then run this again.",
    })
    this.name = "CopyOpenError"
  }
}

/** The copy is no longer this computer's: refreshed, deleted, or opened somewhere else. */
export class CopyClosedError extends SixbCliError {
  constructor(
    message: string,
    options: { readonly branch: string; readonly remediation?: string }
  ) {
    super(`[SixbCLI] ${plain(message)}`, {
      remediation:
        options.remediation ?? `Run \`sixb dev --branch ${options.branch}\` again to go on.`,
    })
    this.name = "CopyClosedError"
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
  /** Production's API, which this computer's copy is of. */
  readonly apiUrl: string
  list(signal?: AbortSignal): Promise<BranchListing>
  /**
   * Asks for the person's copy on the branch. One they have stays as it is, except one that failed,
   * which is asked for again; `refresh` takes a new one.
   */
  create(name: string, options: { refresh: boolean }, signal?: AbortSignal): Promise<CopySummary>
  open(name: string, options: { machine: string }, signal?: AbortSignal): Promise<OpenAnswer>
  keepOpen(run: CopyRun, signal?: AbortSignal): Promise<void>
  close(run: CopyRun, signal?: AbortSignal): Promise<void>
}

/**
 * Production's branches, as the CLI's profile or a personal access token:
 * `sixb login <production api url>` first.
 */
export async function productionBranches(
  input: { readonly apiUrl?: string; readonly profile?: string; readonly token?: string } = {}
): Promise<BranchesApi> {
  return branchesOf(await signedInClient(input, signInFirst))
}

function signInFirst(apiUrl: string, reason?: string): SixbCliError {
  return new SixbCliError(
    `[SixbCLI] Branches run next to production, as you: sign in to ${apiUrl || "production's API"} first.`,
    {
      remediation: `Run \`sixb login ${apiUrl || "<production api url>"}\`.${reason ? ` (${reason})` : ""}`,
    }
  )
}

/** The branch routes on a connection: its client refreshes the sign-in as it goes. */
export function branchesOf(connection: Pick<Connection, "apiUrl" | "client">): BranchesApi {
  const { client } = connection

  return {
    apiUrl: connection.apiUrl,

    async list(signal) {
      const result = await listBranches({ client, ...(signal ? { signal } : {}) })
      return answer(result, "list the branches")
    },

    async create(name, { refresh }, signal) {
      const result = await createBranchCopy({
        client,
        body: { name, ...(refresh ? { refresh } : {}) },
        ...(signal ? { signal } : {}),
      })
      return answer(result, "copy its data")
    },

    async open(name, { machine }, signal) {
      const result = await openBranchCopy({
        client,
        body: { name, machine },
        ...(signal ? { signal } : {}),
      })
      return answer(result, "open your copy")
    },

    async keepOpen({ copy, runtime, branch }, signal) {
      const result = await keepBranchCopyOpen({
        client,
        body: { copy, runtime },
        ...(signal ? { signal } : {}),
      })
      if (result.error) throw keepOpenRefusal(branch, result.error, result.response)
    },

    async close({ copy, runtime }, signal) {
      const result = await closeBranchCopy({
        client,
        body: { copy, runtime },
        ...(signal ? { signal } : {}),
      })
      answer(result, "close your copy")
    },
  }
}

/** Why this run may not go on: production closed its copy, or no longer knows its person. */
function keepOpenRefusal(branch: string, error: unknown, response: Response | undefined): Error {
  const { message, code } = refusalOf(error)
  if (code === "branch.copy_closed") return new CopyClosedError(message, { branch })

  if (response?.status === 401) {
    return new CopyClosedError("Production no longer knows your sign-in.", {
      branch,
      remediation: `Run \`sixb login <production api url>\`, then \`sixb dev --branch ${branch}\` again.`,
    })
  }
  if (response?.status === 403) {
    return new CopyClosedError("You may no longer manage branches: production deletes your copy.", {
      branch,
      remediation: "Ask someone who manages the project's code to grant you that.",
    })
  }
  return apiFailure("keep your copy open", response?.status, message)
}

/** The data of a result, or why production refused. */
export function answer<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response?: Response },
  doing: string
): T {
  if (result.error === undefined && result.data !== undefined) return result.data

  const { message, code } = refusalOf(result.error)
  if (code === "branch.copy_open") throw new CopyOpenError(message)
  throw apiFailure(doing, result.response?.status, message)
}

/** What production said as it refused: the client wraps its answer in an error of its own. */
function refusalOf(error: unknown): { readonly message: string; readonly code?: unknown } {
  const answered = isSixbApiError(error) ? error.body : error
  const body = (typeof answered === "object" && answered !== null ? answered : {}) as {
    readonly error?: unknown
    readonly code?: unknown
  }
  return {
    message: typeof body.error === "string" ? body.error : errorText(error),
    code: body.code,
  }
}

function apiFailure(doing: string, status: number | undefined, message: string): SixbCliError {
  if (status === undefined) return new ProductionUnansweredError(doing, plain(message))

  if (status === 401) {
    return new SixbCliError("[SixbCLI] Production no longer knows your sign-in.", {
      remediation: "Run `sixb login <production api url>` again, or renew SIXB_API_TOKEN.",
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
 * Production's "Ada runs 'feature/x' on ada-mbp since <ISO time>.", its time made an age, and
 * without its own advice: the CLI's remediation says what to do.
 */
function opened(message: string): string {
  return plain(message)
    .replace(
      / since (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\./,
      (_, at: string) => `, started ${age(Date.parse(at))}.`
    )
    .replace(/ Stop it there first\./, "")
}
