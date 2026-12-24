import { randomBytes } from "node:crypto"
import type { AuthorizablePrincipal } from "../execution/types"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchChanges,
  HostedBranchCopyChanges,
  HostedBranchCopyHolder,
  HostedBranchCopyRecord,
  HostedBranchCopyRuntime,
  HostedBranchRecord,
  HostedBranchStorage,
} from "../storage/branches"
import { branchCopyHolderKey } from "../storage/branches/record"
import type { Storage, StorageTransaction } from "../storage/types"
import {
  copyAskedFor,
  copyNeedsWork,
  endedRuntime,
  newBranchCopy,
  requestBranchCopyWork,
  runtimeOnCopy,
} from "./copies"
import { branchNamespaceName } from "./data"

// What the runtime writes to the rows of branches and of their copies. A branch worker writes the
// same rows, so each write compares the revision it read, and is tried again over what it missed.
// Asking for a copy, or dropping one, puts the worker's job in the same transaction: a copy never
// waits for a job nobody asked for.

/** How often a write is tried again over a row that moved on meanwhile. */
const WRITE_ATTEMPTS = 5

/** Runs `attempt` until it writes: it returns null when a row it read had moved on. */
export async function overMovingRows<T>(
  name: string,
  attempt: () => Promise<T | null>
): Promise<T> {
  for (let tries = 0; tries < WRITE_ATTEMPTS; tries += 1) {
    const written = await attempt()
    if (written !== null) return written
  }
  throw new Error(`[Sixb] Branch '${name}' kept changing: try again.`)
}

/** One transaction over the project's branches and their jobs. */
export function inBranchTransaction<T>(
  runtime: Pick<SixbRuntimeContext, "storage">,
  run: (tx: StorageTransaction, branches: HostedBranchStorage) => Promise<T>
): Promise<T> {
  return runtime.storage.transaction((tx) => run(tx, keptBranches(tx)), {
    isolation: "readCommitted",
    short: true,
  })
}

/** Where the project's storage keeps its branches. */
export function keptBranches(storage: Pick<Storage, "hostedBranches">): HostedBranchStorage {
  if (!storage.hostedBranches) {
    throw new Error(
      "[Sixb] Production's storage keeps no branches: use @sixb/pg for production's storage."
    )
  }
  return storage.hostedBranches
}

/**
 * The git branch's row, made when it has none. One being deleted is refused. One that is there is
 * written over as read, so a worker about to delete it, unused, finds it moved on. Null when the
 * row itself moved on.
 */
export async function branchRow(
  branches: HostedBranchStorage,
  input: {
    readonly projectId: string
    readonly name: string
    readonly createdBy: AuthorizablePrincipal
  }
): Promise<HostedBranchRecord | null> {
  const { branch, created } = await branches.create(newBranch(input))
  if (created) return branch

  if (branch.wanted === "deleted") {
    throw new Error(
      `[Sixb] Branch '${input.name}' is being deleted. Create it again once it is gone.`
    )
  }
  return writeBranch(branches, branch, {})
}

export interface AskForBranchCopyInput {
  readonly projectId: string
  readonly branch: string
  readonly holder: HostedBranchCopyHolder
  /** Who asks, whose right to copy production the copy is taken with. */
  readonly requestedBy: AuthorizablePrincipal
  /** Takes a new copy even when there is one. */
  readonly refresh: boolean
  /** Called when a refresh finds a runtime on the copy: it throws to refuse. */
  readonly onRunning?: (
    copy: HostedBranchCopyRecord,
    runtime: HostedBranchCopyRuntime
  ) => Promise<void>
}

/**
 * The holder's copy on a branch that has a row, made when they have none, and asked for again when
 * it failed or is being dropped. Null when its row moved on as it was read.
 */
export async function askForBranchCopy(
  tx: StorageTransaction,
  branches: HostedBranchStorage,
  input: AskForBranchCopyInput
): Promise<HostedBranchCopyRecord | null> {
  const now = new Date()
  // Looked for first: a holder's copy may go by a name no new one could have.
  const held = await copyHeldBy(branches, input)
  const { copy, created } = held
    ? { copy: held, created: false }
    : await branches.createCopy(newBranchCopy({ ...input, now }))

  if (!created) {
    const asked = input.refresh || copy.wanted === "deleted" || copy.error !== null
    // Written over as read, so a worker about to drop it, unused, finds it moved on.
    if (!asked) return writeCopy(branches, copy, { lastUsedAt: now })

    const running = runtimeOnCopy(copy, now.getTime())
    if (running) await input.onRunning?.(copy, running)
  }

  const wanted = created
    ? copy
    : await writeCopy(branches, copy, {
        ...copyAskedFor(input.requestedBy, now),
        runtime: endedRuntime(copy.runtime, now),
      })
  if (wanted) await requestBranchCopyWork(tx.jobs, wanted)
  return wanted
}

/** The holder's copy on the branch, if any. */
export async function copyHeldBy(
  branches: HostedBranchStorage,
  input: Pick<AskForBranchCopyInput, "projectId" | "branch" | "holder">
): Promise<HostedBranchCopyRecord | undefined> {
  const { projectId, branch } = input
  const holder = branchCopyHolderKey(input.holder)
  const copies = await branches.listCopies({ projectId, branch })
  return copies.find((copy) => branchCopyHolderKey(copy.holder) === holder)
}

/** The runtime on the copy left it, which keeps its data. Null when its row moved on. */
export async function leaveBranchCopy(
  tx: Pick<StorageTransaction, "jobs">,
  branches: HostedBranchStorage,
  copy: HostedBranchCopyRecord
): Promise<HostedBranchCopyRecord | null> {
  const left = await writeCopy(branches, copy, { runtime: null, lastUsedAt: new Date() })
  // A refresh or a delete waited for it.
  if (left && copyNeedsWork(left)) await requestBranchCopyWork(tx.jobs, left)
  return left
}

/** Has a worker drop the copy once no runtime is left on it. Null when its row moved on. */
export async function dropBranchCopy(
  tx: Pick<StorageTransaction, "jobs">,
  branches: HostedBranchStorage,
  copy: HostedBranchCopyRecord
): Promise<HostedBranchCopyRecord | null> {
  const dropped = await writeCopy(branches, copy, {
    wanted: "deleted",
    attempt: null,
    error: null,
    runtime: endedRuntime(copy.runtime, new Date()),
  })
  if (dropped) await requestBranchCopyWork(tx.jobs, dropped)
  return dropped
}

/** Writes over the branch as read. Null when it moved on meanwhile. */
export function writeBranch(
  branches: HostedBranchStorage,
  branch: HostedBranchRecord,
  changes: HostedBranchChanges
): Promise<HostedBranchRecord | null> {
  const { projectId, name, revision } = branch
  return branches.update({ projectId, name, revision, at: new Date() }, changes)
}

/** Writes over the copy as read. Null when it moved on meanwhile. */
export function writeCopy(
  branches: HostedBranchStorage,
  copy: HostedBranchCopyRecord,
  changes: HostedBranchCopyChanges
): Promise<HostedBranchCopyRecord | null> {
  const { projectId, name, revision } = copy
  return branches.updateCopy({ projectId, name, revision, at: new Date() }, changes)
}

/** A branch's first row: nothing runs it, and it has no copy yet. */
function newBranch(input: {
  readonly projectId: string
  readonly name: string
  readonly createdBy: AuthorizablePrincipal
}): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  const now = new Date()
  return {
    projectId: input.projectId,
    name: input.name,
    namespace: branchNamespaceName(input.name),
    wanted: "stopped",
    state: "stopped",
    createdBy: input.createdBy,
    key: randomBytes(32).toString("base64url"),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    remoteCommit: null,
    remoteError: null,
    notices: [],
    deployment: null,
    owner: null,
    leaseExpiresAt: null,
    createdAt: now,
    openedAt: now,
    lastSeenAt: now,
  }
}
