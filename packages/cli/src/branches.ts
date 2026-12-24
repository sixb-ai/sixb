import { hostname } from "node:os"
import type { ApiClient } from "./api-client"
import { CliError, EXIT_API } from "./output"

// Production's branch routes, as `sixb branches`, `sixb preview` and `sixb use` call them with the
// developer's own sign-in: what they need of them, their refusals in words. `sixb dev --branch`, in the
// project's `sixb`, opens its person's copy with its own client.

/** Who asked for something: a person, or the service account that deploys previews. */
export interface Requester {
  readonly type: "user" | "serviceAccount"
  readonly id: string
}

/** A branch as production lists it: what these commands read of it. */
export interface BranchSummary {
  readonly name: string
  /** Whether its sandbox runs it, or whether it is being deleted. */
  readonly wanted: "running" | "stopped" | "deleted"
  /** Where its sandbox's runtime is. */
  readonly state: "stopped" | "starting" | "ready" | "failed"
  readonly createdBy: Requester
  readonly previewUrl: string | null
  /** Its copies of production: its preview's, each person's, each conversation's. */
  readonly copies: readonly CopySummary[]
  /** Why its sandbox's runtime isn't serving, while it is failed. */
  readonly error: { readonly message: string } | null
}

/** One runtime's copy of production on a branch. */
export interface CopySummary {
  readonly holder:
    | { readonly kind: "preview" }
    | { readonly kind: "person"; readonly userId: string }
    | { readonly kind: "agent"; readonly threadId: string }
  /** The person who last asked for it. */
  readonly requestedBy: Requester
  /** Its data: on its way, there since `takenAt`, failed, or on its way out. */
  readonly data:
    | { readonly state: "copying" }
    | { readonly state: "ready"; readonly takenAt: string }
    | { readonly state: "failed"; readonly error: string }
    | { readonly state: "deleting" }
  /** The runtime on it now. */
  readonly runtime: { readonly userId: string; readonly machine: string } | null
}

/** The copy the branch's preview runs on, or null when it has no preview. */
export function previewCopy(branch: BranchSummary): CopySummary | null {
  return branch.copies.find((copy) => copy.holder.kind === "preview") ?? null
}

/** Production's branches, and what it lacks to branch its data or to run one in a sandbox. */
export interface BranchListing {
  readonly branches: readonly BranchSummary[]
  readonly unavailable: { readonly message: string } | null
  readonly sandboxUnavailable: { readonly message: string } | null
  readonly now: string
}

/** What `sixb branches`, `sixb preview` and `sixb use` ask of production's branches. */
export interface BranchesApi {
  /** Who is signed in. */
  readonly userId: string | null
  list(): Promise<BranchListing>
  /** Creates the branch's preview: production copies its data. One that exists stays as it is. */
  create(name: string): Promise<BranchSummary>
  /** Starts the branch's preview: its sandbox runs its pushed git branch. */
  start(name: string): Promise<BranchSummary>
  /** Stops its preview: its data stays. */
  stop(name: string): Promise<BranchSummary>
  /** Gives its preview a new copy of production's data. */
  refresh(name: string): Promise<BranchSummary>
  /** Deletes the branch, with all of its copies. */
  delete(name: string): Promise<BranchSummary>
  signIn(name: string): Promise<{ readonly url: string }>
  /** A one-time code for a branch CLI token, and the branch's origin to trade it on. */
  signInCli(name: string): Promise<{ readonly origin: string; readonly code: string }>
  /** A person's name, as production's directory has it, or null when it does not say. */
  personName(userId: string): Promise<string | null>
}

/** Production's branches, as the person `api` is signed in as. */
export async function productionBranches(api: ApiClient): Promise<BranchesApi> {
  const session = asRecord(await answer(api.get("/api/auth/session"), "read your sign-in"))
  const user = asRecord(session.user)
  const userId = session.authenticated === true && typeof user.id === "string" ? user.id : null

  return {
    userId,

    async list() {
      return (await answer(api.get("/api/branches"), "list the branches")) as BranchListing
    },

    async create(name) {
      return (await answer(
        api.post("/api/branches", { name }),
        "create the branch"
      )) as BranchSummary
    },

    async start(name) {
      return (await answer(
        api.post("/api/branches/start", { name }),
        "start the branch"
      )) as BranchSummary
    },

    async stop(name) {
      return (await answer(
        api.post("/api/branches/stop", { name }),
        "stop the branch"
      )) as BranchSummary
    },

    async refresh(name) {
      return (await answer(
        api.post("/api/branches/refresh", { name }),
        "refresh the branch"
      )) as BranchSummary
    },

    async delete(name) {
      return (await answer(
        api.delete("/api/branches", { name }),
        "delete the branch"
      )) as BranchSummary
    },

    async signIn(name) {
      return (await answer(
        api.post("/api/branches/sign-in", { name }),
        "sign you into the branch"
      )) as { readonly url: string }
    },

    async signInCli(name) {
      return (await answer(
        api.post("/api/branches/cli-sign-in", { name }, { signal: AbortSignal.timeout(15_000) }),
        "let this computer's commands into the branch"
      )) as { readonly origin: string; readonly code: string }
    },

    async personName(id) {
      if (id === userId && typeof user.displayName === "string") return user.displayName

      const person = asRecord(
        await api.get(`/api/users/${encodeURIComponent(id)}`).catch(() => null)
      )
      const name = person.displayName || person.email
      return typeof name === "string" && name ? name : null
    },
  }
}

/** The machine's name, as production shows it to whoever sees what runs on it. */
export function machineName(): string {
  const name = hostname()
    .replace(/\.local$/, "")
    .trim()
  return (name || "this computer").slice(0, 200)
}

/** How long ago `at` was, in the words a person uses: `just now`, `12 min ago`, `2 h ago`. */
export function age(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`

  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} days ago`
}

/** What production answered, or why it refused, in the words of what was asked. */
async function answer(request: Promise<unknown>, doing: string): Promise<unknown> {
  try {
    return await request
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    // Neither is production's answer, and each says what to do itself.
    if (error.body.code === "api_unreachable" || error.body.code === "signed_out") throw error
    throw refusal(doing, error)
  }
}

function refusal(doing: string, error: CliError): CliError {
  const { status, code } = error.body

  if (status === 401) {
    return new CliError(
      {
        code,
        status,
        message: "Production no longer knows your sign-in.",
        hint: "Run 'sixb login <production api url>' again.",
      },
      EXIT_API
    )
  }
  // Refused for who is asking, a service account or a token narrower than its person: production
  // says why, and what to do, in a sentence of its own. A missing grant names a principal.
  const reason = error.body.message
  if (status === 403 && reason.startsWith("[Sixb] ") && !reason.startsWith("[Sixb] Principal ")) {
    return new CliError({ code, status, message: plain(reason) }, EXIT_API)
  }
  if (status === 403) {
    return new CliError(
      {
        code,
        status,
        message: `You may not manage branches in production, so it would not ${doing}.`,
        hint: "Ask someone who manages the project's code to grant you that.",
      },
      EXIT_API
    )
  }
  return new CliError(
    {
      code,
      status,
      message: `Production would not ${doing}: ${plain(reason)}`,
      ...(reason.includes("start it first")
        ? { hint: "Run 'sixb branches start', or run the branch here with 'sixb dev --branch'." }
        : {}),
    },
    EXIT_API
  )
}

/** Production's message without its own prefix. */
function plain(message: string): string {
  return message.replace(/^\[Sixb[A-Za-z]*\]\s*/, "")
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
