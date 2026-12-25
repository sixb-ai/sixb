import { createSixbError } from "../errors/internal"
import type { ExecutionContext } from "../execution"
import type { AuthorizablePrincipal } from "../execution/types"
import type { BranchLogin } from "../provider-branches"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchCopyHolder,
  HostedBranchCopyRecord,
  HostedBranchCopyRuntime,
  HostedBranchStorage,
} from "../storage/branches"
import {
  BRANCH_COPY_RETRY_MS,
  BRANCH_RUNTIME_BEAT_MS,
  openingRuntime,
  runtimeOnCopy,
} from "./copies"
import type { BranchHandoverPerson } from "./handover"
import {
  branchPerson,
  callingHolder,
  type ProjectMembers,
  personName,
  signingInPerson,
} from "./people"
import {
  askForBranchCopy,
  branchRow,
  copyHeldBy,
  dropBranchCopy,
  inBranchTransaction,
  leaveBranchCopy,
  overMovingRows,
  writeCopy,
} from "./rows"
import { assertGitBranchName } from "./source"

/** One runtime's copy of production on a branch, as the people who manage branches see it. */
export interface BranchCopyView {
  /** What production holds it under, such as `feature/invoices@1f0c9a3e`. */
  readonly name: string
  readonly branch: string
  /** Whose it is: the branch's preview, a person, or a conversation whose agent works on it. */
  readonly holder: HostedBranchCopyHolder
  /** Who last asked for it: a service account may, for a preview. */
  readonly requestedBy: AuthorizablePrincipal
  readonly data: BranchCopyData
  /**
   * What it adds to production's database, in bytes, as `sixb.branches.list` and `get` measure it:
   * null from any other call, while it is not ready, and when the storage does not say.
   */
  readonly sizeBytes: number | null
  /** The runtime on it now, or null. */
  readonly runtime: BranchCopyRuntimeView | null
  readonly createdAt: Date
  /** When a runtime last ran on it, or it was last asked for: an unused copy is deleted. */
  readonly lastUsedAt: Date
}

/**
 * Where a copy is: on its way, waiting for a branch worker until `startedAt`; there, production's
 * data as of `takenAt`; failed, until someone asks for it again; or on its way out, with why it is
 * still there when dropping it failed.
 */
export type BranchCopyData =
  | { readonly state: "copying"; readonly startedAt: Date | null }
  | { readonly state: "ready"; readonly takenAt: Date }
  | { readonly state: "failed"; readonly error: string }
  | { readonly state: "deleting"; readonly error: string | null }

/** Who runs a copy, and where. */
export interface BranchCopyRuntimeView {
  readonly userId: string
  readonly machine: string
  readonly openedAt: Date
}

/** What an opened copy is kept open and closed with. */
export interface BranchCopyRuntimeRef {
  readonly copy: string
  readonly runtime: string
}

/**
 * An open's answer: the copy while production makes it (ask again after `retryAfterMs`, and stop
 * once its data reads failed), then what the runtime needs.
 */
export type BranchCopyOpenResult =
  | { readonly status: "waiting"; readonly copy: BranchCopyView; readonly retryAfterMs: number }
  | { readonly status: "open"; readonly opened: BranchCopyOpened }

export interface BranchCopyOpened {
  /** The copy, which the runtime names in `SIXB_BRANCH_COPY`. */
  readonly copy: string
  readonly branch: string
  /** Its data is production's as of then. */
  readonly takenAt: Date
  /**
   * The copy's own login on the database production keeps it in, which reads nothing of
   * production's there: null when production keeps its copies in no database.
   */
  readonly login: BranchLogin | null
  /** Names this runtime to `keepOpen` and `close`. */
  readonly runtime: string
  /** How often it says it is still there. */
  readonly keepOpenEveryMs: number
  /**
   * Who the runtime lets in, as production knows them now: it hands them over to itself as
   * production does for a preview (`branches/handover.ts`), so they are signed in as themselves,
   * with their groups.
   */
  readonly person: BranchHandoverPerson
}

/**
 * Your copies of production, one per branch: a run of the branch's code on your computer opens
 * yours (`sixb dev --branch`), so it never meets the preview's data, or anyone else's. An agent
 * opens its conversation's, apart from yours. A branch worker makes and drops them.
 */
export interface BranchCopiesRuntime {
  /**
   * Asks production for your copy for the git branch, which gets a branch when it has none. One you
   * have stays as it is, except one that failed, which is asked for again. `refresh` takes a new
   * one, and what your runtime wrote to the old one is discarded.
   */
  create(branch: string, options?: { readonly refresh?: boolean }): Promise<BranchCopyView>
  /** Opens your copy for a runtime on `machine`: one at a time, on one machine. */
  open(branch: string, options: { readonly machine: string }): Promise<BranchCopyOpenResult>
  /** Says the runtime is still there. Refused once the copy was refreshed, deleted or reopened. */
  keepOpen(runtime: BranchCopyRuntimeRef): Promise<void>
  /** Leaves the copy, which keeps its data. */
  close(runtime: BranchCopyRuntimeRef): Promise<void>
  /**
   * Drops a copy, yours or anyone's: a runtime on it stops. A preview's goes with its preview, or its
   * branch.
   */
  delete(copy: string): Promise<void>
}

export interface BranchCopiesDependencies {
  /** The project's branches, for someone who may manage them: anyone else is refused. */
  readonly managed: () => HostedBranchStorage
  /** Refuses when production cannot branch its data. */
  readonly assertAvailable: () => void
}

export function createBranchCopiesRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: BranchCopiesDependencies
): BranchCopiesRuntime {
  const { projectId } = runtime
  const { managed, assertAvailable } = dependencies

  return {
    async create(branch, { refresh = false } = {}) {
      managed()
      assertGitBranchName(branch)
      assertAvailable()
      const requestedBy = { type: "user", id: branchPerson(execution) } as const
      const holder = await callingHolder(runtime, execution)

      const copy = await overMovingRows(branch, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const row = await branchRow(branches, {
            projectId,
            name: branch,
            createdBy: requestedBy,
          })
          if (!row) return null

          return askForBranchCopy(tx, branches, {
            projectId,
            branch,
            holder,
            requestedBy,
            refresh,
            onRunning: (found, open) => refuseOpenCopy({ projectId, storage: tx }, found, open),
          })
        })
      )
      return toBranchCopyView(copy)
    },

    async open(branch, options) {
      const branches = managed()
      const machine = checkedMachine(options.machine)
      const person = branchPerson(execution)
      const holder = await callingHolder(runtime, execution)
      // Checked as a sign-in production hands over is: the runtime signs its person in with it.
      const signingIn = await signingInPerson(runtime, execution)

      return overMovingRows<BranchCopyOpenResult>(branch, async () => {
        const copy = await copyHeldBy(branches, { projectId, branch, holder })
        if (!copy) {
          throw new Error(`[Sixb] You have no copy of production for '${branch}': create it first.`)
        }
        if (copy.wanted === "deleted" || copy.takenAt === null) {
          const view = toBranchCopyView(copy)
          return { status: "waiting", copy: view, retryAfterMs: BRANCH_COPY_RETRY_MS }
        }

        // The same machine asking again started its runtime again: the one before is gone, or
        // learns at its next word.
        const open = runtimeOnCopy(copy)
        if (open && (open.userId !== person || open.machine !== machine)) {
          await refuseOpenCopy(runtime, copy, open)
        }

        const now = new Date()
        const opening = openingRuntime({ userId: person, machine }, now)
        const written = await writeCopy(branches, copy, { runtime: opening, lastUsedAt: now })
        if (!written) return null

        return {
          status: "open",
          opened: {
            copy: copy.name,
            branch: copy.branch,
            takenAt: copy.takenAt,
            login: copy.login,
            runtime: opening.id,
            keepOpenEveryMs: BRANCH_RUNTIME_BEAT_MS,
            person: signingIn,
          },
        }
      })
    },

    async keepOpen(reference) {
      const branches = managed()
      const person = branchPerson(execution)

      await overMovingRows(reference.copy, async () => {
        const copy = await branches.getCopy({ projectId, name: reference.copy })
        const found = findRuntime(copy, reference, person)
        if ("closed" in found) {
          throw createSixbError(
            "branch.copy_closed",
            `[Sixb] This runtime no longer runs on its copy of production: ${found.closed}`,
            { details: { copy: reference.copy } }
          )
        }

        // A late word counts while nothing took the copy meanwhile: a computer that slept goes on.
        const now = new Date()
        return writeCopy(branches, found.copy, {
          runtime: { ...found.runtime, lastSeenAt: now },
          lastUsedAt: now,
        })
      })
    },

    // Needs no grant: whoever may no longer manage branches still leaves the copy they run on.
    async close(reference) {
      const person = branchPerson(execution)

      await overMovingRows(reference.copy, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const copy = await branches.getCopy({ projectId, name: reference.copy })
          const on = copy?.runtime
          if (!copy || on?.id !== reference.runtime || on.userId !== person) return "left"

          return leaveBranchCopy(tx, branches, copy)
        })
      )
    },

    async delete(name) {
      managed()
      branchPerson(execution, "manages branches")

      await overMovingRows(name, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const copy = await branches.getCopy({ projectId, name })
          if (!copy) throw new Error(`[Sixb] There is no copy '${name}'.`)
          if (copy.holder.kind === "preview") {
            throw new Error(
              `[Sixb] '${name}' is the copy the preview of '${copy.branch}' runs on: take the preview down with \`sixb deploy --destroy-preview ${copy.branch}\`, or delete the branch.`
            )
          }
          return dropBranchCopy(tx, branches, copy)
        })
      )
    },
  }
}

export function toBranchCopyView(
  copy: HostedBranchCopyRecord,
  sizeBytes: number | null = null
): BranchCopyView {
  const open = runtimeOnCopy(copy)
  return {
    name: copy.name,
    branch: copy.branch,
    holder: copy.holder,
    requestedBy: copy.requestedBy,
    data: copyData(copy),
    sizeBytes,
    runtime: open ? { userId: open.userId, machine: open.machine, openedAt: open.openedAt } : null,
    createdAt: copy.createdAt,
    lastUsedAt: copy.lastUsedAt,
  }
}

function copyData(copy: HostedBranchCopyRecord): BranchCopyData {
  if (copy.wanted === "deleted") return { state: "deleting", error: copy.error }
  if (copy.error !== null) return { state: "failed", error: copy.error }
  if (copy.takenAt !== null) return { state: "ready", takenAt: copy.takenAt }
  return { state: "copying", startedAt: copy.attempt?.startedAt ?? null }
}

/** The machine as people know it, which whoever finds the copy open reads. */
function checkedMachine(value: string): string {
  const machine = value.trim()
  if (!machine || machine.length > 200) {
    throw new Error(
      "[Sixb] Name the machine that runs the branch: its host name, at most 200 characters."
    )
  }
  return machine
}

/** Refuses because a runtime is on the copy, naming where: its person knows what to stop. */
async function refuseOpenCopy(
  members: ProjectMembers,
  copy: HostedBranchCopyRecord,
  open: HostedBranchCopyRuntime
): Promise<never> {
  const who = await personName(members, open.userId)
  throw createSixbError(
    "branch.copy_open",
    `[Sixb] ${who} runs '${copy.branch}' on ${open.machine} since ${open.openedAt.toISOString()}. ` +
      "Stop it there first. One that crashed lets go within a minute.",
    { details: { copy: copy.name, userId: open.userId, machine: open.machine } }
  )
}

/** The runtime `reference` names, on the copy it opened, or why it is no longer on it. */
function findRuntime(
  copy: HostedBranchCopyRecord | null,
  reference: BranchCopyRuntimeRef,
  person: string
):
  | { readonly copy: HostedBranchCopyRecord; readonly runtime: HostedBranchCopyRuntime }
  | { readonly closed: string } {
  if (!copy || copy.wanted === "deleted") return { closed: "it was deleted." }

  const { runtime } = copy
  if (runtime?.id !== reference.runtime || runtime.userId !== person) {
    return { closed: runtime ? `${runtime.machine} opened it since.` : "it was closed." }
  }
  if (runtime.endedAt) return { closed: "it was refreshed from production." }
  return { copy, runtime }
}
