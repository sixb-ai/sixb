import { randomBytes, randomUUID } from "node:crypto"
import type { AuthorizablePrincipal } from "../execution/types"
import { assertBranchName } from "../provider-branches"
import type {
  HostedBranchCopyHolder,
  HostedBranchCopyRecord,
  HostedBranchCopyRuntime,
} from "../storage/branches"
import type { JobStorage } from "../storage/jobs"
import { putJob } from "../workers/job-kinds"

/**
 * The copies of production a branch's runtimes run on, one each: the preview's, each person's
 * (`sixb dev --branch`), each conversation's. README.md, "Copies".
 */

/** How often a runtime says it is still on its copy: two words in a row may be lost. */
export const BRANCH_RUNTIME_BEAT_MS = 20_000

/** A runtime unheard of for this long is gone, and its copy free. */
export const BRANCH_RUNTIME_GONE_MS = 60_000

/** How long a program waits before it asks again while production makes its copy. */
export const BRANCH_COPY_RETRY_MS = 3_000

/**
 * What production's providers hold a new copy under: the branch and a short id, which is a git
 * branch name as well. Refused when the two make a longer name than a provider takes.
 */
export function newBranchCopyName(branch: string): string {
  const name = `${branch}@${randomBytes(4).toString("hex")}`
  assertBranchName(
    name,
    () =>
      new Error(
        `[Sixb] The branch name '${branch}' is too long to copy production for: shorten it.`
      )
  )
  return name
}

/** A copy's row as it is first asked for: nothing made yet, nothing on it. */
export function newBranchCopy(input: {
  readonly projectId: string
  readonly branch: string
  readonly holder: HostedBranchCopyHolder
  readonly requestedBy: AuthorizablePrincipal
  readonly now: Date
}): Omit<HostedBranchCopyRecord, "updatedAt" | "revision"> {
  const { projectId, branch, holder, requestedBy, now } = input
  return {
    projectId,
    name: newBranchCopyName(branch),
    branch,
    holder,
    ...copyAskedFor(requestedBy, now),
    runtime: null,
    createdAt: now,
  }
}

/**
 * What asking for a copy writes, whether it has one or not: the attempt under way, if any, is no
 * longer the one wanted, and stops.
 */
export function copyAskedFor(requestedBy: AuthorizablePrincipal, now: Date) {
  return {
    requestedBy,
    wanted: "kept",
    takenAt: null,
    login: null,
    attempt: null,
    error: null,
    lastUsedAt: now,
  } as const
}

/** A runtime as it opens a copy. */
export function openingRuntime(
  input: { readonly userId: string; readonly machine: string },
  now: Date
): HostedBranchCopyRuntime {
  return { id: `run_${randomUUID()}`, ...input, openedAt: now, lastSeenAt: now, endedAt: null }
}

/** The runtime on the copy, or null: one production ended, or that went silent, holds nothing. */
export function runtimeOnCopy(
  copy: Pick<HostedBranchCopyRecord, "runtime">,
  now = Date.now()
): HostedBranchCopyRuntime | null {
  const runtime = runtimeLeftOnCopy(copy, now)
  return runtime?.endedAt === null ? runtime : null
}

/**
 * The runtime that may still run on the copy, or null. One that production ended learns at its next
 * word, so its copy's data stays as it is until it closes or goes silent.
 */
export function runtimeLeftOnCopy(
  copy: Pick<HostedBranchCopyRecord, "runtime">,
  now = Date.now()
): HostedBranchCopyRuntime | null {
  const { runtime } = copy
  return runtime && runtime.lastSeenAt.getTime() + BRANCH_RUNTIME_GONE_MS > now ? runtime : null
}

/** The runtime as a refresh or a delete leaves it: ended, and kept until it is known to be gone. */
export function endedRuntime(
  runtime: HostedBranchCopyRuntime | null,
  now: Date
): HostedBranchCopyRuntime | null {
  return runtime && runtime.endedAt === null ? { ...runtime, endedAt: now } : runtime
}

/**
 * Whether a worker has something to do for the copy: make it, drop it, or drop what a failed
 * attempt left, which ends once that is gone.
 */
export function copyNeedsWork(
  copy: Pick<HostedBranchCopyRecord, "wanted" | "takenAt" | "attempt" | "error">
): boolean {
  if (copy.wanted === "deleted") return true
  return copy.error === null ? copy.takenAt === null : copy.attempt !== null
}

/**
 * Asks a branch worker to make the copy, or to drop it, as its row says. One job per copy, so two
 * workers never work on one.
 */
export function requestBranchCopyWork(
  jobs: Pick<JobStorage, "put">,
  copy: Pick<HostedBranchCopyRecord, "projectId" | "name">,
  /** `"failed"` only asks again for a job given up: a worker's own look at what is left to do. */
  replace: true | "failed" = true
): Promise<void> {
  return putJob(jobs, {
    projectId: copy.projectId,
    kind: "branch.copy",
    key: copy.name,
    payload: { copy: copy.name },
    replace,
  })
}
