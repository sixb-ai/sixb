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
import { branchNamespaceName, loadedCopy } from "./data"
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  type BranchHandoverPerson,
} from "./handover"
import type { BranchesUnavailable } from "./hosting"
import { branchPreviewOrigin } from "./preview"
import { BRANCH_KEY_HEADER } from "./runtime"
import { assertGitBranchName, type ProjectSource } from "./source"

/** How often a write retries over a row its worker moved on meanwhile. */
const WANT_ATTEMPTS = 5

/** A branch as the people who manage branches see it: never its key or its sandbox's address. */
export interface BranchView {
  readonly name: string
  /** Whether its sandbox runs it, or whether it is being deleted. */
  readonly wanted: HostedBranchWanted
  /** Where its sandbox's runtime is. */
  readonly state: HostedBranchState
  readonly createdBy: string
  readonly generation: number | null
  readonly commit: string | null
  /** Why its sandbox's runtime isn't serving. */
  readonly error: HostedBranchError | null
  /** Why production could not read the repository's branches, while the branch waits for it. */
  readonly remoteError: string | null
  /** What its creator should know: its machine reached its provider's time limit. */
  readonly notices: readonly BranchViewNotice[]
  /** The git branch's head when production last read the remote, or null before: a push moves it. */
  readonly remoteCommit: string | null
  /** The machine that runs it while its lease lasts (`sixb dev --branch`), or null. */
  readonly attachment: BranchAttachmentView | null
  /**
   * The machine whose lease a refresh or a delete revoked, which runs the branch until it learns at
   * its next renewal, within a minute: what the branch waits for meanwhile. Else null.
   */
  readonly revokedAttachment: BranchAttachmentView | null
  /**
   * Where people open it: its own origin under the preview domain, else its sandbox's. Null until
   * it has one.
   */
  readonly previewUrl: string | null
  /** Its copy of production's data. */
  readonly data: BranchDataView
  /**
   * Whether a branch worker holds it now. What is wanted of it, a copy or its sandbox, waits for
   * one otherwise.
   */
  readonly claimed: boolean
  /** When someone last created, started or refreshed it. */
  readonly openedAt: Date
  /** When someone last used it: its sandbox stops 20 minutes after, the branch goes 14 days after. */
  readonly lastSeenAt: Date
}

/**
 * A branch's copy of production's data: on its way (a first copy, or a refresh), there and taken
 * at `takenAt`, or failed, until someone asks for it again.
 */
export type BranchDataView =
  | { readonly state: "copying" }
  | { readonly state: "ready"; readonly takenAt: Date }
  | { readonly state: "failed"; readonly error: string }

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
}

/** What renews and releases a lease: its id and its secret. */
export interface BranchAttachmentRef {
  readonly id: string
  readonly secret: string
}

/**
 * An attach's answer: the branch while production copies its data (ask again after
 * `retryAfterMs`, and stop once its data reads failed), then the lease.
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
 * The branches next to production. Creating one branches production's data in production's own
 * providers; its code runs on that data in its sandbox once started, or on a person's machine
 * (`attach`). Refreshing branches the data again, which discards what the branch wrote; deleting
 * drops its sandbox and its data. A branch worker, which production's orchestrator
 * runs while there is a branch, does the work: these only say what is wanted.
 */
export interface BranchesRuntime {
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Creates the git branch's branch: production's providers branch the data they hold, as it is
   * now. One that exists stays as it is, except a copy that failed, which is asked for again.
   * Nothing runs it yet: `start` runs it in its sandbox, `attach` on a machine.
   */
  create(name: string): Promise<BranchView>
  /**
   * Runs the branch's code in its sandbox, from its pushed git branch, once its data is copied. It
   * stays up while someone reaches it. A copy that failed waits for `create` or `refresh`.
   */
  start(name: string): Promise<BranchView>
  /**
   * Takes a new copy of production for it. What the branch wrote is discarded, and a machine
   * running it stops; its sandbox, when it runs, starts again on the new copy.
   */
  refresh(name: string): Promise<BranchView>
  /** Stops its sandbox. Its data stays, and a machine running it goes on. */
  stop(name: string): Promise<BranchView>
  /** Drops its sandbox and its data, then forgets it. */
  delete(name: string): Promise<BranchView>
  /**
   * Lets you into a running branch: the branch prepares a session for you, and the returned URL,
   * on the branch's own origin, trades a one-time code for it. Open it within a minute.
   */
  signIn(name: string): Promise<{ readonly url: string }>
  /**
   * Lets a program of yours into a running branch, as `sixb use` does: the branch prepares a
   * session for you, and the program trades the one-time code, on the branch's own origin
   * (`POST /api/branch-handover/token`), for a branch CLI token, within a minute.
   */
  signInCli(name: string): Promise<BranchCliSignIn>
  /**
   * Runs the branch on your machine, on its data: once production copied it, takes a lease for this
   * machine. Its sandbox's runtime, when it runs, stops meanwhile. A branch another machine holds
   * is refused, unless `takeOver`.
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

/**
 * A renewed lease: until when, the git branch's head on the remote as production last read it,
 * and whether the branch's sandbox runs it once the machine lets go.
 */
export interface BranchAttachmentRenewal {
  readonly expiresAt: Date
  readonly remoteCommit: string | null
  readonly sandboxRuns: boolean
}

/** A one-time code for a branch CLI token, good for a minute, and where to trade it. */
export interface BranchCliSignIn {
  /** The branch's own origin: its preview's, which production forwards, or its sandbox's. */
  readonly origin: string
  readonly code: string
}

export interface BranchesRuntimeDependencies {
  readonly source: ProjectSource | null
  /** What production lacks to branch its data: no branch is created, nor copied again. */
  readonly unavailable: () => BranchesUnavailable | null
  /** What production lacks to run a branch in a sandbox: no branch starts. */
  readonly sandboxUnavailable: () => BranchesUnavailable | null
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
        "branches are managed in production, not from another branch. Do it in production."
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
      if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)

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
    branch.wanted === "deleted" ? "is being deleted. Create it again once it is gone." : null

  /**
   * Asks the branch, with its key, for a one-time code for the person asking: what both a browser
   * and a program trade on the branch's origin. Refused while a computer runs the branch.
   */
  const handOver = async (name: string): Promise<BranchCliSignIn> => {
    const branches = store()
    const branch = await branches.get({ projectId, name })
    if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)

    // Not started, its sandbox has nothing to sign anyone into, whoever's computer runs it.
    if (branch.wanted !== "running") {
      throw new Error(`[Sixb] Branch '${name}' does not run in its sandbox: start it first.`)
    }
    const holder = liveAttachment(branch)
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

    create: async (name) => {
      const branches = store()
      assertGitBranchName(name)
      refuseUnavailable(dependencies.unavailable())

      const now = new Date()
      const { branch, created } = await branches.create(
        newBranch(projectId, name, openingPerson(execution, "creates a branch"), now)
      )
      if (created) return view(branch)

      // Asked for again, it is used now; a copy that failed is taken again.
      return want(
        name,
        (current) => ({
          openedAt: now,
          lastSeenAt: now,
          ...(current.copyError === null ? {} : { copyRequestedAt: now, copyError: null }),
        }),
        deleting
      )
    },

    start: async (name) => {
      store()
      refuseUnavailable(dependencies.unavailable())
      refuseUnavailable(dependencies.sandboxUnavailable(), "A branch's preview needs")

      const now = new Date()
      return want(
        name,
        (branch) => ({
          openedAt: now,
          lastSeenAt: now,
          wanted: "running",
          // A runtime that failed and stopped starts over: its old failure would read as the code
          // failing to start again.
          ...(branch.state === "failed" && branch.wanted !== "running"
            ? { state: "stopped" as const, error: null }
            : {}),
        }),
        deleting
      )
    },

    // A refresh ends a machine's lease, and a delete too: the machine ran on the data that goes.
    // The lease is revoked, not removed: the branch's worker leaves its data alone until the
    // machine is done with it.
    refresh: async (name) => {
      store()
      refuseUnavailable(dependencies.unavailable())

      const now = new Date()
      return want(
        name,
        (branch) => ({
          openedAt: now,
          lastSeenAt: now,
          copyRequestedAt: now,
          copyError: null,
          attachment: revoked(branch.attachment, now),
        }),
        deleting
      )
    },

    stop: (name) => want(name, () => ({ wanted: "stopped" }), deleting),

    delete: (name) =>
      want(name, (branch) => ({
        wanted: "deleted",
        attachment: revoked(branch.attachment, new Date()),
      })),

    attach: async (name, options) => {
      const branches = store()
      const machine = options.machine.trim()
      if (!machine || machine.length > 200) {
        throw new Error(
          "[Sixb] Name the machine that attaches: its host name, 200 characters at most."
        )
      }
      const person = openingPerson(execution)
      // Checked as a sign-in production hands over is: the machine signs its person in with it.
      const signingInPerson = await signingIn(runtime, execution)
      const now = new Date()

      for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
        const branch = await branches.get({ projectId, name })
        if (!branch) {
          throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)
        }
        if (branch.wanted === "deleted") {
          throw new Error(
            `[Sixb] Branch '${name}' is being deleted. Create it again once it is gone.`
          )
        }

        // Production still copies its data, or the copy failed: the machine waits, or says why.
        const copy = loadedCopy(branch)
        if (!copy) {
          return { status: "waiting", branch: view(branch), retryAfterMs: BRANCH_ATTACH_RETRY_MS }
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
        // A machine running the branch uses it: its idle time starts again.
        const written = await branches.update(
          { projectId, name, revision: branch.revision, at: now },
          { lastSeenAt: now, attachment }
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
        const left = lease.attachment.expiresAt.getTime() - now.getTime()
        if (left > BRANCH_ATTACHMENT_LEASE_MS - FRESH_RENEWAL_MS) {
          return { expiresAt: lease.attachment.expiresAt, ...afterLease(lease.branch) }
        }

        // A machine running the branch uses it: its idle time never runs out meanwhile.
        const expiresAt = new Date(now.getTime() + BRANCH_ATTACHMENT_LEASE_MS)
        const written = await branches.update(
          { projectId, name, revision: lease.branch.revision, at: now },
          { attachment: { ...lease.attachment, expiresAt }, lastSeenAt: now }
        )
        if (written) return { expiresAt, ...afterLease(written) }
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

    signInCli: (name) => handOver(name),
  }
}

/** Refuses what production lacks something for, saying what. */
function refuseUnavailable(unavailable: BranchesUnavailable | null, needs = "Branches need"): void {
  if (unavailable) throw new Error(`[Sixb] ${needs} ${unavailable.message}.`)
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
    remoteCommit: branch.remoteCommit,
    attachment: attachmentView(liveAttachment(branch)),
    revokedAttachment: attachmentView(revokedAttachment(branch)),
    previewUrl: branchPreviewOrigin(branch, previewDomain),
    data: dataView(branch),
    claimed: branch.owner !== null && (branch.leaseExpiresAt?.getTime() ?? 0) > Date.now(),
    openedAt: branch.openedAt,
    lastSeenAt: branch.lastSeenAt,
  }
}

/** Its copy, as `BranchDataView` says it: failed first, then on its way, then there. */
function dataView(branch: HostedBranchRecord): BranchDataView {
  if (branch.copyError !== null) return { state: "failed", error: branch.copyError }

  const copy = loadedCopy(branch)
  return copy ? { state: "ready", takenAt: copy.takenAt } : { state: "copying" }
}

function attachmentView(
  attachment: HostedBranchAttachmentRecord | null
): BranchAttachmentView | null {
  if (!attachment) return null

  const { userId, machine, attachedAt, expiresAt } = attachment
  return { userId, machine, attachedAt, expiresAt }
}

/**
 * The person creating, attaching or managing a branch: branches are people's, so a service
 * account's token does none of it.
 */
function openingPerson(execution: ExecutionContext, doing = "works on a branch"): string {
  const person = execution.requestedBy
  if (person?.type !== "user") {
    throw new AuthorizationError(
      "branch:person",
      `[Sixb] A person ${doing}, not a service account: sign in as one.`
    )
  }
  return person.id
}

/** A branch's first row: its copy asked for, nothing running it. */
function newBranch(
  projectId: string,
  name: string,
  createdBy: string,
  now: Date
): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: branchNamespaceName(name),
    wanted: "stopped",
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
    copyRequestedAt: now,
    copyError: null,
    remoteCommit: null,
    remoteError: null,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt: now,
    openedAt: now,
    lastSeenAt: now,
  }
}

/** What a renewal says of the branch: its remote, and whether its sandbox runs it after. */
function afterLease(
  branch: HostedBranchRecord
): Pick<BranchAttachmentRenewal, "remoteCommit" | "sandboxRuns"> {
  return { remoteCommit: branch.remoteCommit, sandboxRuns: branch.wanted === "running" }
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

  const attachment = branch.attachment
  const ours =
    attachment?.id === reference.id &&
    attachment.userId === person &&
    isAttachmentSecret(attachment, reference.secret)
  if (ours) {
    // Only a refresh revokes a lease the branch keeps: a delete ends the branch.
    if (attachment.revokedAt) return { ended: "the branch was refreshed from production." }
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
