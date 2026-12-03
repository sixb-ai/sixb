import { randomBytes, randomUUID } from "node:crypto"
import { AuthorizationError, assertAuthorized } from "../authorization"
import { branchRefusal } from "../branch-mode/refusals"
import { createSixbError } from "../errors/internal"
import type { ExecutionContext } from "../execution"
import { resolveRuntimeAuthorization } from "../execution/authorization"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchAttachmentRecord,
  HostedBranchChanges,
  HostedBranchData,
  HostedBranchError,
  HostedBranchRecord,
  HostedBranchState,
  HostedBranchStorage,
  HostedBranchWanted,
} from "../storage/branches"
import {
  BRANCH_ATTACH_RETRY_MS,
  BRANCH_ATTACHMENT_LEASE_MS,
  BRANCH_ATTACHMENT_RENEW_MS,
  isAttachmentSecret,
  liveAttachment,
  newAttachmentSecret,
  revoked,
  revokedAttachment,
} from "./attachments"
import { branchNamespaceName } from "./data"
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  type BranchHandoverPerson,
} from "./handover"
import { branchPreviewOrigin } from "./preview"
import { BRANCH_KEY_HEADER } from "./runtime"
import { assertGitBranchName, type ProjectSource } from "./source"

/** How often a write retries over a row its worker moved on meanwhile. */
const WANT_ATTEMPTS = 5

/** A branch as the people who manage branches see it: never its key or its sandbox's address. */
export interface BranchView {
  readonly name: string
  readonly wanted: HostedBranchWanted
  readonly state: HostedBranchState
  readonly createdBy: string
  readonly generation: number | null
  readonly commit: string | null
  readonly error: HostedBranchError | null
  /** Why production could not read the repository's branches, while the branch waits for it. */
  readonly remoteError: string | null
  /** What its creator should know: its machine reached its provider's time limit. */
  readonly notices: readonly BranchViewNotice[]
  /**
   * The remote branch its code comes from: the git branch, or the remote's default branch until
   * its first push. Null until production read the remote.
   */
  readonly remoteBranch: string | null
  /** The commit `remoteBranch` was at when production last read the remote: a push moves it. */
  readonly remoteCommit: string | null
  /** The machine that runs it while its lease lasts (`sixb dev --branch`), or null. */
  readonly attachment: BranchAttachmentView | null
  /**
   * The machine whose lease a refresh, a stop or a delete revoked, which runs the branch until it
   * learns at its next renewal, within a minute: what the branch waits for meanwhile. Else null.
   */
  readonly revokedAttachment: BranchAttachmentView | null
  /**
   * Where people open it: its own origin under the preview domain, else its sandbox's. Null until
   * it has one.
   */
  readonly previewUrl: string | null
  /** The copy it runs on: when production took it. */
  readonly data: { readonly takenAt: Date } | null
  readonly refreshRequestedAt: Date | null
  readonly openedAt: Date
  readonly lastSeenAt: Date
}

/** A notice the branch worker writes. */
export interface BranchViewNotice {
  readonly code: "machine-ended"
  readonly message: string
}

/** Who runs a branch on their machine, and until when unless they renew. */
export interface BranchAttachmentView {
  readonly userId: string
  readonly machine: string
  readonly attachedAt: Date
  readonly expiresAt: Date
}

/** What a machine says of itself when it attaches. */
export interface BranchAttachOptions {
  /** The machine, as people know it: its host name. Named to whoever finds the branch taken. */
  readonly machine: string
  /** Ends another machine's lease on the branch, and takes it. */
  readonly takeOver?: boolean
  /**
   * Opens again a branch whose copy or start failed, rather than answer with its failure. The
   * first attach of a run sets it; the attaches that wait for the copy leave it out, so a failure
   * stops them rather than take a new copy every few seconds.
   */
  readonly retryFailed?: boolean
}

/** What renews and releases a lease: its id and its secret. */
export interface BranchAttachmentRef {
  readonly id: string
  readonly secret: string
}

/**
 * An attach's answer: the branch's progress while production copies its data (ask again after
 * `retryAfterMs`), then the lease.
 */
export type BranchAttachResult =
  | {
      readonly status: "waiting"
      readonly branch: BranchView
      readonly retryAfterMs: number
    }
  | { readonly status: "attached"; readonly attachment: BranchAttachment }

/**
 * A machine's lease on a branch. The machine runs the branch's code with production's own values,
 * which it reads itself: production gives it the lease, and nothing else. Production keeps the
 * secret's hash only: this is the one time it is given.
 */
export interface BranchAttachment {
  readonly id: string
  /** Renews and releases the lease. */
  readonly secret: string
  readonly branch: string
  /** Who attached it, holding the lease. */
  readonly userId: string
  /**
   * Who the machine lets into the branch, as production knows them now: it hands them over to its
   * runtime as production does for a branch it runs (`branches/handover.ts`), so they are signed
   * in as themselves, with their groups.
   */
  readonly person: BranchHandoverPerson
  /** The lease ends here unless renewed, every `renewEveryMs`. */
  readonly expiresAt: Date
  readonly renewEveryMs: number
  /** The copy of production the branch holds: when production took it. */
  readonly copy: BranchAttachmentCopy
}

export interface BranchAttachmentCopy {
  /** When production took it: the branch's data is production's as of then. */
  readonly takenAt: Date
}

/**
 * The branches that run next to production. Opening one branches production's data in production's
 * own providers and runs the git branch's code on it; refreshing branches it again, which discards
 * what the branch wrote; deleting drops its sandbox and its data. A branch worker
 * (`sixb serve worker branches`) does the work: these only say what is wanted.
 */
export interface BranchesRuntime {
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Starts the git branch: opens it when production has none by that name, branching production's
   * data, or runs it again when stopped. It stays up while someone reaches it.
   */
  start(name: string): Promise<BranchView>
  /** Takes a new copy of production for it. What the branch wrote is discarded. */
  refresh(name: string): Promise<BranchView>
  /** Stops its runtime. Its copy stays, until it goes 14 days unopened. */
  stop(name: string): Promise<BranchView>
  /** Drops its sandbox and its data, then forgets it. */
  delete(name: string): Promise<BranchView>
  /**
   * Lets you into a running branch: the branch prepares a session for you, and the returned URL,
   * on the branch's own origin, trades a one-time code for it. Open it within a minute.
   */
  signIn(name: string): Promise<{ readonly url: string }>
  /**
   * Runs the branch on your machine, on its data: opens it if it isn't, and once production copied
   * its data, takes a lease for this machine. Its sandbox's runtime stops meanwhile. A branch
   * another machine holds is refused, unless `takeOver`.
   */
  attach(name: string, options: BranchAttachOptions): Promise<BranchAttachResult>
  /**
   * Keeps the lease another minute, and says where the branch's remote stands: a push while the
   * machine holds it reaches the sandbox's checkout, not the machine. Within 10 s of the last
   * renewal, only checks the lease. Refused once it ended, or once you may manage branches no more.
   */
  renewAttachment(name: string, attachment: BranchAttachmentRef): Promise<BranchAttachmentRenewal>
  /** Ends the lease: the branch's sandbox runs it again, on its last push. */
  releaseAttachment(name: string, attachment: BranchAttachmentRef): Promise<void>
}

/** A renewed lease: until when, and the branch's remote as its view has it. */
export interface BranchAttachmentRenewal {
  readonly expiresAt: Date
  readonly remoteBranch: string | null
  readonly remoteCommit: string | null
}

/** A one-time code for a branch CLI token, good for a minute, and where to trade it. */
export interface BranchCliSignIn {
  /** The branch's own origin: its preview's, which production forwards, or its sandbox's. */
  readonly origin: string
  readonly code: string
}

export interface BranchesRuntimeDependencies {
  readonly source: ProjectSource | null
}

export function createBranchesRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: BranchesRuntimeDependencies
): BranchesRuntime {
  const { projectId } = runtime
  const previewDomain = dependencies.source?.previewDomain ?? null
  const view = (branch: HostedBranchRecord) => toBranchView(branch, previewDomain)

  const store = (): HostedBranchStorage => {
    assertMayManageBranches(runtime)
    return hostedStorage()
  }

  const hostedStorage = (): HostedBranchStorage => {
    if (runtime.branch) {
      throw branchRefusal(
        runtime.branch,
        "branches are opened in production, not from another branch. Open it in production."
      )
    }
    if (!runtime.storage.hostedBranches) {
      throw new Error(
        "[Sixb] Production's storage keeps no branches: use @sixb/pg for production's storage."
      )
    }
    return runtime.storage.hostedBranches
  }

  /**
   * Writes what is wanted over the row as read, again if its worker moved it on meanwhile: a
   * write never lands on a row it did not check. `refuse` names why a row takes no such write.
   */
  const want = async (
    name: string,
    changes: (branch: HostedBranchRecord) => HostedBranchChanges,
    refuse: (branch: HostedBranchRecord) => string | null = () => null
  ): Promise<BranchView> => {
    const branches = store()
    openingPerson(execution, "manages branches")

    for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
      const branch = await branches.get({ projectId, name })
      if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Open it first.`)

      const refusal = refuse(branch)
      if (refusal) throw new Error(`[Sixb] Branch '${name}' ${refusal}`)

      const written = await branches.update(
        { projectId, name, revision: branch.revision, at: new Date() },
        changes(branch)
      )
      if (written) return view(written)
    }
    throw new Error(`[Sixb] Branch '${name}' kept changing: try again.`)
  }

  const deleting = (branch: HostedBranchRecord) =>
    branch.wanted === "deleted" ? "is being deleted. Open it again once it is gone." : null

  /**
   * Asks the branch, with its key, for a one-time code for the person asking: what a browser
   * trades on the branch's origin. Refused while a computer runs the branch.
   */
  const handOver = async (name: string): Promise<BranchCliSignIn> => {
    const branches = store()
    const branch = await branches.get({ projectId, name })
    if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Open it first.`)

    const holder = branch.wanted === "running" ? liveAttachment(branch) : null
    if (holder) {
      throw createSixbError("branch.attached", await heldMessage(runtime, branch, holder), {
        details: { branch: name, userId: holder.userId, machine: holder.machine },
      })
    }
    if (branch.state !== "ready" || !branch.url) {
      throw new Error(`[Sixb] Branch '${name}' is not ready yet: it is ${branch.state}.`)
    }

    const person = await signingIn(runtime, execution)

    // The branch's code answers this request, and production sends it from its own network:
    // followed, a redirect would carry the key and the person anywhere production reaches.
    const response = await fetch(new URL(BRANCH_HANDOVER_PREPARE_PATH, branch.url), {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: branch.key },
      body: JSON.stringify(person),
      redirect: "error",
      signal: AbortSignal.timeout(HANDOVER_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (isRefusedRedirect(error)) {
        throw new Error(
          `[Sixb] Branch '${name}' answered with a redirect, which production never follows. ` +
            "The branch's code must answer the sign-in itself."
        )
      }
      throw new Error(`[Sixb] Branch '${name}' did not answer: ${errorMessage(error)}`)
    })
    const answer = (await response.json().catch(() => null)) as {
      code?: unknown
      error?: unknown
    } | null
    if (!response.ok || typeof answer?.code !== "string") {
      // The branch's own reason, when it gave one: it is about the person, never a secret.
      const reason = typeof answer?.error === "string" ? answer.error : `HTTP ${response.status}`
      throw new Error(`[Sixb] Branch '${name}' did not let you in: ${reason}`)
    }

    return {
      origin: branchPreviewOrigin(branch, previewDomain) ?? new URL(branch.url).origin,
      code: answer.code,
    }
  }

  return {
    list: async () => {
      // Storage that holds no branches holds none to list: the Console says what is missing.
      if (!runtime.storage.hostedBranches) {
        assertMayManageBranches(runtime)
        return []
      }

      const branches = store()
      openingPerson(execution, "manages branches")
      return (await branches.list({ projectId })).map(view)
    },

    get: async (name) => {
      const branch = await store().get({ projectId, name })
      return branch ? view(branch) : null
    },

    start: async (name) => {
      const branches = store()
      assertGitBranchName(name)
      if (!dependencies.source) {
        throw new Error(
          "[Sixb] Branches run the project's code from its repository: name it with createSixb({ source: { repository } })."
        )
      }

      const now = new Date()
      const { branch, created } = await branches.create(
        newBranch(projectId, name, openingPerson(execution), now, false)
      )
      if (created) return view(branch)

      return want(name, (current) => reopened(current, now), deleting)
    },

    // A refresh, a stop and a delete each end a machine's lease: the next copy loads in the
    // sandbox, and a stopped or deleted branch runs nowhere. The lease is revoked, not removed:
    // the branch's worker leaves its data alone until the machine is done with it.
    refresh: (name) => {
      const now = new Date()
      return want(
        name,
        (branch) => ({
          wanted: "running",
          refreshRequestedAt: now,
          lastSeenAt: now,
          attachment: revoked(branch.attachment, now),
        }),
        deleting
      )
    },

    stop: (name) =>
      want(
        name,
        (branch) => ({ wanted: "stopped", attachment: revoked(branch.attachment, new Date()) }),
        deleting
      ),

    delete: (name) =>
      want(name, (branch) => ({
        wanted: "deleted",
        attachment: revoked(branch.attachment, new Date()),
      })),

    attach: async (name, options) => {
      const branches = store()
      assertGitBranchName(name)
      const machine = options.machine.trim()
      if (!machine || machine.length > 200) {
        throw new Error(
          "[Sixb] Name the machine that attaches: its host name, 200 characters at most."
        )
      }
      if (!dependencies.source) {
        throw new Error(
          "[Sixb] Branches run the project's code from its repository: name it with createSixb({ source: { repository } })."
        )
      }
      const person = openingPerson(execution)
      // Checked as a sign-in production hands over is: the machine signs its person in with it.
      const signingInPerson = await signingIn(runtime, execution)
      const now = new Date()
      // A branch your machine opens runs the remote's default branch until your first push.
      await branches.create(newBranch(projectId, name, person, now, true))

      for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
        const branch = await branches.get({ projectId, name })
        if (!branch) {
          throw new Error(`[Sixb] Branch '${name}' went away as you attached: try again.`)
        }

        const refusal = attachRefusal(branch)
        if (refusal) throw new Error(`[Sixb] Branch '${name}' ${refusal}`)

        // Production still copies its data: you ask again.
        const copy = loadedCopy(branch)
        if (!copy) {
          const waiting = await waitForCopy(branches, branch, now, options.retryFailed === true)
          if (!waiting) continue
          return {
            status: "waiting",
            branch: view(waiting),
            retryAfterMs: BRANCH_ATTACH_RETRY_MS,
          }
        }

        const holder = liveAttachment(branch, now.getTime())
        const sameMachine = holder?.userId === person && holder.machine === machine
        if (holder && !sameMachine && !options.takeOver) {
          throw createSixbError("branch.attached", await heldMessage(runtime, branch, holder), {
            details: { branch: name, userId: holder.userId, machine: holder.machine },
          })
        }

        const { secret, hash } = newAttachmentSecret()
        const attachment: HostedBranchAttachmentRecord = {
          id: `att_${randomUUID()}`,
          secretHash: hash,
          userId: person,
          machine,
          attachedAt: now,
          expiresAt: new Date(now.getTime() + BRANCH_ATTACHMENT_LEASE_MS),
          revokedAt: null,
        }
        const written = await branches.update(
          { projectId, name, revision: branch.revision, at: now },
          { ...reopened(branch, now), followsDefaultBranch: true, attachment }
        )
        if (!written) continue

        return {
          status: "attached",
          attachment: {
            id: attachment.id,
            secret,
            branch: written.name,
            userId: attachment.userId,
            person: signingInPerson,
            expiresAt: attachment.expiresAt,
            renewEveryMs: BRANCH_ATTACHMENT_RENEW_MS,
            copy: { takenAt: copy.takenAt },
          },
        }
      }
      throw new Error(`[Sixb] Branch '${name}' kept changing as you attached: try again.`)
    },

    renewAttachment: async (name, reference) => {
      const branches = store()
      const person = openingPerson(execution)

      for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
        const now = new Date()
        const lease = leaseOf(await branches.get({ projectId, name }), reference, person, now)
        if (!("attachment" in lease)) {
          const ended = "takenBy" in lease ? await takenOver(runtime, lease.takenBy) : lease.ended
          throw createSixbError(
            "branch.attachment_ended",
            `[Sixb] This machine no longer runs branch '${name}': ${ended} Attach again.`,
            { details: { branch: name } }
          )
        }

        // A machine asking again soon after, whether it still holds the branch, moves nothing: the
        // branch's worker and its remote's mirror write over the same row.
        const remote = {
          remoteBranch: lease.branch.remoteBranch,
          remoteCommit: lease.branch.remoteCommit,
        }
        const left = lease.attachment.expiresAt.getTime() - now.getTime()
        if (left > BRANCH_ATTACHMENT_LEASE_MS - FRESH_RENEWAL_MS) {
          return { expiresAt: lease.attachment.expiresAt, ...remote }
        }

        // A machine running the branch uses it: its idle time never runs out meanwhile.
        const expiresAt = new Date(now.getTime() + BRANCH_ATTACHMENT_LEASE_MS)
        const written = await branches.update(
          { projectId, name, revision: lease.branch.revision, at: now },
          { attachment: { ...lease.attachment, expiresAt }, lastSeenAt: now }
        )
        if (written) {
          return {
            expiresAt,
            remoteBranch: written.remoteBranch,
            remoteCommit: written.remoteCommit,
          }
        }
      }
      throw new Error(`[Sixb] Branch '${name}' kept changing as you renewed: try again.`)
    },

    // Releasing needs no grant: a machine gives the branch back even once its person may no
    // longer manage branches. Its secret, and being the person who attached, are enough.
    releaseAttachment: async (name, reference) => {
      const branches = hostedStorage()
      const person = openingPerson(execution)

      for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
        const now = new Date()
        const branch = await branches.get({ projectId, name })
        const attachment = branch?.attachment
        const ours =
          attachment?.id === reference.id &&
          attachment.userId === person &&
          isAttachmentSecret(attachment, reference.secret)
        if (!branch || !ours) return

        // Its idle time starts now: nobody used the sandbox while the machine ran the branch.
        const written = await branches.update(
          { projectId, name, revision: branch.revision, at: now },
          { attachment: null, lastSeenAt: now }
        )
        if (written) return
      }
      throw new Error(`[Sixb] Branch '${name}' kept changing as you released it: try again.`)
    },

    signIn: async (name) => {
      const { origin, code } = await handOver(name)

      const url = new URL(BRANCH_HANDOVER_SIGN_IN_PATH, origin)
      url.searchParams.set("code", code)
      return { url: url.toString() }
    },
  }
}

/** How soon after a renewal another only checks the lease, without writing it. */
const FRESH_RENEWAL_MS = 10_000

/** How long production waits for a branch to prepare a session. */
const HANDOVER_TIMEOUT_MS = 10_000

/** The person signing in, as production knows them: who the branch lets in. */
async function signingIn(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext
): Promise<BranchHandoverPerson> {
  const requester = execution.requestedBy
  if (requester?.type !== "user") {
    throw new AuthorizationError("branch:person", "[Sixb] Only a person signs into a branch.")
  }
  const auth = runtime.storage.auth
  if (!auth) throw new Error("[Sixb] Signing into a branch takes storage.auth's members.")

  const user = await auth.users.getById({ projectId: runtime.projectId, id: requester.id })
  if (!user || user.status !== "active") {
    throw new Error(`[Sixb] '${requester.id}' is not an active member.`)
  }
  const memberships = await auth.groupMemberships.listForUser({
    projectId: runtime.projectId,
    userId: user.id,
  })
  const groupIds = memberships.map((membership) => membership.groupId)

  // The branch holds a person in their groups once, for every session of theirs there: all of
  // them, or a narrower token would narrow the browser's session too. A personal access token
  // acting in fewer would let a session in wider than itself, so it signs nobody in.
  const resolved = resolveRuntimeAuthorization(runtime.runtimeAuthorization)
  if (resolved.type === "principal") {
    const acting = new Set(resolved.context.groupIds)
    if (groupIds.some((groupId) => !acting.has(groupId))) {
      const limited = groupIds.filter((groupId) => acting.has(groupId))
      throw new AuthorizationError(
        "branch:all-groups",
        `[Sixb] Signing into a branch needs a token that acts with all your groups: this one is ${
          limited.length > 0 ? `limited to ${wordList(limited)}` : "in none of them"
        }. Sign in again with \`sixb login\`.`
      )
    }
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName ?? null,
    groupIds,
  }
}

/** `a`, `a and b`, `a, b and c`. */
function wordList(words: readonly string[]): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `fetch` refusing a redirect, under `redirect: "error"`. */
function isRefusedRedirect(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "UnexpectedRedirect"
}

/**
 * Who may open, view, refresh, stop, delete and sign into branches: whoever manages the project's
 * code. A branch holds all of production's data, so the people who reach one are those trusted
 * with all of it.
 */
export function assertMayManageBranches(runtime: SixbRuntimeContext): void {
  assertAuthorized(runtime, { kind: "source.manage" })
}

export function toBranchView(branch: HostedBranchRecord, previewDomain: string | null): BranchView {
  return {
    name: branch.name,
    wanted: branch.wanted,
    state: branch.state,
    createdBy: branch.createdBy,
    generation: branch.generation,
    commit: branch.commit,
    error: branch.error,
    remoteError: branch.remoteError,
    notices: branch.notices.filter(
      (notice): notice is BranchViewNotice => notice.code === "machine-ended"
    ),
    remoteBranch: branch.remoteBranch,
    remoteCommit: branch.remoteCommit,
    attachment: attachmentView(branch.wanted === "running" ? liveAttachment(branch) : null),
    revokedAttachment: attachmentView(revokedAttachment(branch)),
    previewUrl: branchPreviewOrigin(branch, previewDomain),
    data: branch.data && { takenAt: branch.data.takenAt },
    refreshRequestedAt: branch.refreshRequestedAt,
    openedAt: branch.openedAt,
    lastSeenAt: branch.lastSeenAt,
  }
}

function attachmentView(
  attachment: HostedBranchAttachmentRecord | null
): BranchAttachmentView | null {
  if (!attachment) return null

  const { userId, machine, attachedAt, expiresAt } = attachment
  return { userId, machine, attachedAt, expiresAt }
}

/**
 * The person opening, attaching or managing a branch: branches are people's, so a service
 * account's token does none of it.
 */
function openingPerson(execution: ExecutionContext, doing = "opens a branch"): string {
  const person = execution.requestedBy
  if (person?.type !== "user") {
    throw new AuthorizationError(
      "branch:person",
      `[Sixb] A person ${doing}, not a service account: sign in as one.`
    )
  }
  return person.id
}

/** A branch's first row: wanted running, its copy yet to take. */
function newBranch(
  projectId: string,
  name: string,
  createdBy: string,
  now: Date,
  followsDefaultBranch: boolean
): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: branchNamespaceName(name),
    wanted: "running",
    state: "stopped",
    createdBy,
    key: randomBytes(32).toString("base64url"),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    data: null,
    refreshRequestedAt: null,
    remoteCommit: null,
    remoteError: null,
    remoteBranch: null,
    followsDefaultBranch,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt: now,
    openedAt: now,
    lastSeenAt: now,
  }
}

/**
 * What opening a branch again writes. One that failed and stopped, its machine lost or its git
 * branch missing, starts over: nothing holds it, and its old failure would read as the code
 * failing to start again.
 */
function reopened(branch: HostedBranchRecord, now: Date): HostedBranchChanges {
  return {
    wanted: "running",
    openedAt: now,
    lastSeenAt: now,
    ...(branch.state === "failed" && branch.wanted !== "running"
      ? { state: "stopped" as const, error: null }
      : {}),
  }
}

/** Why a machine may not attach to the branch, or null. */
function attachRefusal(branch: HostedBranchRecord): string | null {
  return branch.wanted === "deleted" ? "is being deleted. Attach again once it is gone." : null
}

/** The copy the branch holds, unless a refresh waits to replace it. */
function loadedCopy(branch: HostedBranchRecord): HostedBranchData | null {
  if (!branch.data) return null

  const refresh = branch.refreshRequestedAt
  return !refresh || refresh.getTime() <= branch.data.takenAt.getTime() ? branch.data : null
}

/**
 * Opens a branch production has not copied yet, if it isn't, and makes it run the default branch
 * until its first push: production copies its data meanwhile. A failed branch stays failed, for
 * the machine to say why, unless `retryFailed`. The branch as written, or null when it moved on
 * under the write.
 */
async function waitForCopy(
  branches: HostedBranchStorage,
  branch: HostedBranchRecord,
  now: Date,
  retryFailed: boolean
): Promise<HostedBranchRecord | null> {
  if (branch.wanted === "running" && branch.followsDefaultBranch) return branch
  if (branch.state === "failed" && !retryFailed) return branch

  return branches.update(
    { projectId: branch.projectId, name: branch.name, revision: branch.revision, at: now },
    { ...reopened(branch, now), followsDefaultBranch: true }
  )
}

/** Who holds the branch, in words: whoever finds it taken knows whom to ask. */
async function heldMessage(
  runtime: SixbRuntimeContext,
  branch: HostedBranchRecord,
  holder: HostedBranchAttachmentRecord
): Promise<string> {
  const who = await personName(runtime, holder.userId)

  return `[Sixb] Branch '${branch.name}' runs on ${who}'s machine (${holder.machine}) since ${holder.attachedAt.toISOString()}. Wait until they stop, or take it over to end theirs.`
}

/** Who took the branch over, in words: whoever lost it knows whom to ask. */
async function takenOver(
  runtime: SixbRuntimeContext,
  holder: HostedBranchAttachmentRecord
): Promise<string> {
  return `${await personName(runtime, holder.userId)} took it over on ${holder.machine}.`
}

/** A person as production's members name them, or their id. */
async function personName(runtime: SixbRuntimeContext, userId: string): Promise<string> {
  const user = await runtime.storage.auth?.users
    .getById({ projectId: runtime.projectId, id: userId })
    .catch(() => null)

  return user?.displayName || user?.email || userId
}

/** The lease `reference` names, live and `person`'s, or why it is over, or who took it. */
function leaseOf(
  branch: HostedBranchRecord | null,
  reference: BranchAttachmentRef,
  person: string,
  now: Date
):
  | { readonly branch: HostedBranchRecord; readonly attachment: HostedBranchAttachmentRecord }
  | { readonly ended: string }
  | { readonly takenBy: HostedBranchAttachmentRecord } {
  if (!branch || branch.wanted === "deleted") return { ended: "it was deleted." }
  if (branch.wanted !== "running") return { ended: "it was stopped." }

  const attachment = branch.attachment
  const ours =
    attachment?.id === reference.id &&
    attachment.userId === person &&
    isAttachmentSecret(attachment, reference.secret)
  if (ours) {
    // Revoked by a refresh, or by a stop the branch was opened again after.
    if (attachment.revokedAt) {
      const refreshed =
        (branch.refreshRequestedAt?.getTime() ?? 0) >= attachment.revokedAt.getTime()
      return { ended: refreshed ? "the branch was refreshed from production." : "it was stopped." }
    }
    return attachment.expiresAt.getTime() > now.getTime()
      ? { branch, attachment }
      : { ended: "its lease lapsed, unrenewed for a minute." }
  }

  if (attachment && liveAttachment(branch, now.getTime())) {
    return { takenBy: attachment }
  }
  return {
    ended: "its lease ended: it lapsed, was released, or the branch was refreshed from production.",
  }
}
