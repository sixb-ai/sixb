import { randomUUID } from "node:crypto"
import {
  type AuthorizablePrincipal,
  resolveAuthorizationContext,
  type SixbHostView,
} from "@sixb/core"
import { isAllowed } from "@sixb/core/internal/authorization"
import {
  copyNeedsWork,
  createBranchData,
  dropBranchData,
  runtimeLeftOnCopy,
  takeBranchCopySlot,
  writeCopy,
} from "@sixb/core/internal/branches"
import { reportBranchFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure } from "@sixb/core/internal/errors"
import {
  type Job,
  JobWorker,
  jobHandlers,
  putJobAgain,
  RetryLater,
} from "@sixb/core/internal/workers"
import type {
  AuthStorage,
  HostedBranchCopyChanges,
  HostedBranchCopyRecord,
  HostedBranchStorage,
} from "@sixb/core/storage"

/** Copies one worker makes or drops at once: each has production's providers copy all they hold. */
const DEFAULT_COPIES = 2
/** How often a copy that waits, for its runtime to leave or for a place, is looked at again. */
export const COPY_WAIT_MS = 3_000
/** A copy that could not be dropped is tried again after this long. */
export const COPY_DROP_RETRY_MS = 2 * 60_000

type CopyJob = Job<"branch.copy">

/**
 * Runs the `branch.copy` jobs: makes a copy of production for a runtime on a branch, or drops one
 * nobody wants, as the copy's row says. The job's lease lets one worker at a time do it, and the
 * attempt it writes to the row tells it when it no longer should: a worker back from a pause, or
 * one whose copy was asked for again, stops before its next step.
 */
export class BranchCopyWorker extends JobWorker {
  constructor(host: SixbHostView, concurrency = DEFAULT_COPIES) {
    super({
      projectId: host.id,
      jobs: host.storage.jobs,
      wakeups: host.storage.wakeups,
      slots: concurrency,
      kinds: jobHandlers({
        "branch.copy": {
          run: (job, signal) => settleCopy(host, job, signal),
          giveUp: (job, reason) => keepError(host, job, reason),
        },
      }),
    })
  }
}

/** The copy was asked for again, or another worker has it. */
class SupersededError extends Error {}

async function settleCopy(host: SixbHostView, job: CopyJob, signal: AbortSignal): Promise<void> {
  const branches = branchesOf(host)
  const copy = await branches.getCopy({ projectId: host.id, name: job.payload.copy })
  if (!copy || !copyNeedsWork(copy)) return

  const wait = () => putJobAgain(host.storage.jobs, job, { delayMs: COPY_WAIT_MS })
  // A runtime production ended may run on until its next word is refused.
  if (runtimeLeftOnCopy(copy)) return wait()

  if (copy.wanted === "deleted") return attempt(host, job, copy, signal, dropCopy)
  if (copy.error !== null) return attempt(host, job, copy, signal, clearFailedCopy)

  const slot = takeBranchCopySlot(host.id, copy.requestedBy)
  if (!slot) return wait()
  try {
    await attempt(host, job, copy, signal, makeCopy)
  } finally {
    slot.release()
  }
}

interface Attempt {
  /** Throws once the attempt is no longer the copy's: called before each step. */
  readonly fence: () => Promise<void>
  /** Writes on the copy while the attempt is its own, and goes on. */
  readonly write: (changes: HostedBranchCopyChanges) => Promise<HostedBranchCopyRecord>
  /** Writes what came of it, which ends it. */
  readonly settle: (changes: HostedBranchCopyChanges) => Promise<HostedBranchCopyRecord>
}

/** Runs one step of a copy's life under an attempt of its own, and stops once another replaced it. */
async function attempt(
  host: SixbHostView,
  job: CopyJob,
  copy: HostedBranchCopyRecord,
  signal: AbortSignal,
  run: (host: SixbHostView, copy: HostedBranchCopyRecord, attempt: Attempt) => Promise<void>
): Promise<void> {
  const branches = branchesOf(host)
  const id = randomUUID()

  const current = async () => {
    signal.throwIfAborted()
    const found = await branches.getCopy({ projectId: host.id, name: copy.name })
    if (found?.attempt?.id !== id) throw new SupersededError()
    return found
  }
  const write = async (changes: HostedBranchCopyChanges): Promise<HostedBranchCopyRecord> =>
    (await writeCopy(branches, await current(), changes)) ?? write(changes)

  // Written on since it was read, which may only be someone using it: looked at again at once.
  const begun = await writeCopy(branches, copy, { attempt: { id, startedAt: new Date() } })
  if (!begun) return putJobAgain(host.storage.jobs, job)

  try {
    await run(host, begun, {
      fence: async () => void (await current()),
      write,
      settle: (changes) => write({ ...changes, attempt: null }),
    })
  } catch (error) {
    if (!(error instanceof SupersededError)) throw error
  }
}

/** Drops what the copy held, then has production's providers branch all they hold now. */
async function makeCopy(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  { fence, write, settle }: Attempt
): Promise<void> {
  try {
    const refusal = await copyRefusal(host, copy.requestedBy)
    if (refusal) throw new Error(`[SixbBranchWorker] ${refusal}`)

    await dropBranchData(host, copy.name, fence)
    const takenAt = new Date()
    const login = await createBranchData(host, copy.name, fence)

    // The time it took counts as use: it is unused from here.
    await settle({ takenAt, login, lastUsedAt: new Date() })
    console.info(`[SixbBranchWorker] Copied production to '${copy.name}'.`)
  } catch (error) {
    // Superseded, or the worker is stopping: the copy is still wanted, and nothing failed.
    await fence()

    reportBranchFailure(host, error, {
      projectId: host.id,
      branch: copy.branch,
      failure: captureSixbFailure(error, {
        allowedCodes: ["internal.unexpected"],
        defaultCode: "internal.unexpected",
      }),
    })

    // What it made goes first: on a full disk, nothing else could be written before.
    const left = await dropData(host, copy, fence)
    if (left) {
      await write({ error: errorMessage(error) })
      throw left
    }
    await settle({ error: errorMessage(error) })
  }
}

/** Drops what a failed attempt left, which ends it: the copy still says why it failed. */
async function clearFailedCopy(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  { fence, settle }: Attempt
): Promise<void> {
  const left = await dropData(host, copy, fence)
  if (left) throw left

  await settle({})
}

/** Drops the copy from every provider, then its row, and its branch's when it was the last. */
async function dropCopy(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  { fence, settle }: Attempt
): Promise<void> {
  const left = await dropData(host, copy, fence)
  if (left) {
    await settle({ error: errorMessage(left.cause) })
    throw left
  }

  const { projectId, name, revision } = await settle({})
  const branches = branchesOf(host)
  await branches.deleteCopy({ projectId, name, revision })

  // Read first: whoever asks for a copy meanwhile writes to the row, and it stays.
  const branch = await branches.get({ projectId, name: copy.branch })
  if (branch) await branches.delete(branch)
}

/**
 * Drops what production's providers hold of the copy. Null once they hold nothing: otherwise why,
 * as what has its job try again later.
 */
async function dropData(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  fence: Attempt["fence"]
): Promise<RetryLater | null> {
  try {
    await dropBranchData(host, copy.name, fence)
    return null
  } catch (error) {
    await fence()

    console.error(`[SixbBranchWorker] The copy '${copy.name}' is not dropped yet.`, error)
    return new RetryLater(COPY_DROP_RETRY_MS, { cause: error })
  }
}

/**
 * Why a copy its workers kept losing is not made: they never came back to say it. The last one's
 * attempt stays, so that what it left is dropped.
 */
async function keepError(host: SixbHostView, job: CopyJob, reason: string): Promise<void> {
  const branches = branchesOf(host)
  const copy = await branches.getCopy({ projectId: host.id, name: job.payload.copy })
  if (!copy || !copyNeedsWork(copy)) return

  await writeCopy(branches, copy, { error: copy.error ?? reason })
}

/**
 * Why production is not copied for whoever asked, as production knows them now, or null when it is:
 * an active member or service account that may still manage the project's code.
 */
export async function copyRefusal(
  host: SixbHostView,
  requestedBy: AuthorizablePrincipal
): Promise<string | null> {
  const { auth } = host.storage
  if (!auth) {
    return "A copy of production needs storage.auth: it checks that whoever asked may still have one."
  }

  const { type, id } = requestedBy
  const groupIds = await activeGroupIds(auth, host.id, requestedBy)
  if (!groupIds) {
    const who = type === "user" ? "member" : "service account"
    return `'${id}' is no longer an active ${who}: production is not copied for them.`
  }

  const context = resolveAuthorizationContext({
    principal: requestedBy,
    groupIds,
    roles: host.definitions.security.listResolvedRoles(),
  })
  return isAllowed(context, { kind: "source.manage" })
    ? null
    : `'${id}' may no longer manage the project's code: production is not copied for them.`
}

/** The groups they are in now, or null once they are active no longer. */
async function activeGroupIds(
  auth: AuthStorage,
  projectId: string,
  { type, id }: AuthorizablePrincipal
): Promise<readonly string[] | null> {
  if (type === "user") {
    const user = await auth.users.getById({ projectId, id })
    if (user?.status !== "active") return null

    const memberships = await auth.groupMemberships.listForUser({ projectId, userId: id })
    return memberships.map((membership) => membership.groupId)
  }

  const account = await auth.serviceAccounts.getById({ projectId, id })
  if (account?.status !== "active") return null

  const memberships = await auth.serviceAccountGroupMemberships.listForServiceAccount({
    projectId,
    serviceAccountId: id,
  })
  return memberships.map((membership) => membership.groupId)
}

function branchesOf(host: SixbHostView): HostedBranchStorage {
  return host.storage.hostedBranches as HostedBranchStorage
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
