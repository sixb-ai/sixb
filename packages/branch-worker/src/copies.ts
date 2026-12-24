import { randomUUID } from "node:crypto"
import { resolveAuthorizationContext, type SixbHostView } from "@sixb/core"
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
  HostedBranchCopyChanges,
  HostedBranchCopyRecord,
  HostedBranchStorage,
} from "@sixb/core/storage"

/** Copies one worker makes or drops at once: each has production's providers copy all they hold. */
const COPY_SLOTS = 2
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
  constructor(host: SixbHostView) {
    super({
      projectId: host.id,
      jobs: host.storage.jobs,
      wakeups: host.storage.wakeups,
      slots: COPY_SLOTS,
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

  const slot = takeBranchCopySlot(host.id, copy.requestedBy)
  if ("refused" in slot) return wait()
  try {
    await attempt(host, job, copy, signal, makeCopy)
  } finally {
    slot.release()
  }
}

interface Attempt {
  /** Throws once the attempt is no longer the copy's: called before each step. */
  readonly fence: () => Promise<void>
  /** Writes what came of it, while it is the copy's. */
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
  const settle = async (changes: HostedBranchCopyChanges): Promise<HostedBranchCopyRecord> => {
    const settled = { attempt: null, ...changes }
    return (await writeCopy(branches, await current(), settled)) ?? settle(changes)
  }

  // Written on since it was read, which may only be someone using it: looked at again at once.
  const begun = await writeCopy(branches, copy, { attempt: { id, startedAt: new Date() } })
  if (!begun) return putJobAgain(host.storage.jobs, job)

  try {
    await run(host, begun, { fence: async () => void (await current()), settle })
  } catch (error) {
    if (!(error instanceof SupersededError)) throw error
  }
}

/** Drops what the copy held, then has production's providers branch all they hold now. */
async function makeCopy(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  { fence, settle }: Attempt
): Promise<void> {
  try {
    const refusal = await copyRefusal(host, copy.requestedBy)
    if (refusal) throw new Error(`[SixbBranchWorker] ${refusal}`)

    await dropBranchData(host, copy.name, fence)
    const takenAt = new Date()
    await createBranchData(host, copy.name, fence)

    // The time it took counts as use: it is unused from here.
    await settle({ takenAt, lastUsedAt: new Date() })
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
    await settle({ error: errorMessage(error) })
  }
}

/** Drops the copy from every provider, then its row. */
async function dropCopy(
  host: SixbHostView,
  copy: HostedBranchCopyRecord,
  { fence, settle }: Attempt
): Promise<void> {
  try {
    await dropBranchData(host, copy.name, fence)
  } catch (error) {
    await fence()

    console.error(`[SixbBranchWorker] The copy '${copy.name}' is not dropped yet.`, error)
    await settle({ error: errorMessage(error) })
    throw new RetryLater(COPY_DROP_RETRY_MS, { cause: error })
  }

  const { projectId, name, revision } = await settle({})
  await branchesOf(host).deleteCopy({ projectId, name, revision })
}

/** Why a copy its workers kept losing is not made: they never came back to say it. */
async function keepError(host: SixbHostView, job: CopyJob, reason: string): Promise<void> {
  const branches = branchesOf(host)
  const copy = await branches.getCopy({ projectId: host.id, name: job.payload.copy })
  if (copy && copyNeedsWork(copy)) await writeCopy(branches, copy, { attempt: null, error: reason })
}

/**
 * Why production is not copied for this person as production knows them now, or null when it is: an
 * active member who may still manage the project's code.
 */
export async function copyRefusal(host: SixbHostView, userId: string): Promise<string | null> {
  const { auth } = host.storage
  if (!auth) {
    return "A copy of production needs storage.auth: it checks that whoever asked may still have one."
  }

  const user = await auth.users.getById({ projectId: host.id, id: userId })
  if (!user || user.status !== "active") {
    return `'${userId}' is no longer an active member: production is not copied for them.`
  }

  const memberships = await auth.groupMemberships.listForUser({ projectId: host.id, userId })
  const context = resolveAuthorizationContext({
    principal: { type: "user", id: userId },
    groupIds: memberships.map((membership) => membership.groupId),
    roles: host.definitions.security.listResolvedRoles(),
  })
  return isAllowed(context, { kind: "source.manage" })
    ? null
    : `'${userId}' may no longer manage the project's code: production is not copied for them.`
}

function branchesOf(host: SixbHostView): HostedBranchStorage {
  return host.storage.hostedBranches as HostedBranchStorage
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
