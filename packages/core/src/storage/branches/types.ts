import type { AuthorizablePrincipal } from "../../execution/types"
import type { BranchLogin } from "../../provider-branches"

/**
 * A git branch of the project next to production. Its code runs on copies of production's data, one
 * per runtime ({@link HostedBranchCopyRecord}): its preview's, and one per person or conversation
 * that works on it. The row lives as long as one of them does.
 * `packages/core/src/branches/README.md` describes the lifecycle.
 */
export interface HostedBranchRecord {
  readonly projectId: string
  /** The git branch. */
  readonly name: string
  /**
   * The branch's name where a name must be lowercase, digits and dashes: its preview's host
   * (`<namespace>.<previews.domain>`), and what its preview is deployed under.
   */
  readonly namespace: string
  /** Who first asked for one of its copies: a person, or the service account that deploys it. */
  readonly createdBy: AuthorizablePrincipal
  /** What production signs people into its preview with. Only the two of them hold it. */
  readonly key: string
  /**
   * The git branch's head on the remote, as a worker last read it; null until the remote has it.
   * The branch's copies go once the remote had it and no longer does.
   */
  readonly remoteCommit: string | null
  /** The repository `remoteCommit` was read from: the project may name another one since. */
  readonly remoteUrl: string | null
  /** The preview `sixb deploy --preview` runs for it, or null. */
  readonly deployment: HostedBranchDeployment | null
  readonly createdAt: Date
  readonly updatedAt: Date
  /** Grows by one with every write: `update` compares it to tell a stale write from a fresh one. */
  readonly revision: number
}

/** The code a deployed preview runs. */
export interface HostedBranchDeployment {
  readonly commit: string
  readonly deployedAt: Date
  readonly deployedBy: AuthorizablePrincipal
}

/**
 * One runtime's copy of production on a branch. Production's providers each hold it under its
 * `name` (`Storage.branches`, `LakeStorage.branches`, `BlobStorage.branches`), and one runtime at a
 * time runs on it, so what two runtimes of a branch do never meets. Always copied from production,
 * never from another copy.
 */
export interface HostedBranchCopyRecord {
  readonly projectId: string
  /**
   * What production's providers hold it under, and what `SIXB_BRANCH_COPY` names:
   * `<branch>@<id>`. A copy made when a branch had one only keeps that branch's name.
   */
  readonly name: string
  /** The git branch it is a copy for. */
  readonly branch: string
  /** Whose it is. A holder has one copy per branch. */
  readonly holder: HostedBranchCopyHolder
  /**
   * Who last asked for it. It is taken with their right to copy production, and one that is a
   * person's or an agent's goes once they lose it.
   */
  readonly requestedBy: AuthorizablePrincipal
  readonly wanted: HostedBranchCopyWanted
  /** When production took it; null while it is being made, or made again. */
  readonly takenAt: Date | null
  /**
   * Its own login on the database production's providers keep it in, given to the runtime that opens
   * it: null while it is being made, and for providers that keep it in none.
   */
  readonly login: BranchLogin | null
  /**
   * The attempt making it now: another one replaces it, and it then stops. One that failed goes on
   * until production's providers dropped what it made.
   */
  readonly attempt: HostedBranchCopyAttempt | null
  /** Why the last attempt failed. Nothing tries again until someone asks. */
  readonly error: string | null
  /** The runtime on it, or null. */
  readonly runtime: HostedBranchCopyRuntime | null
  readonly createdAt: Date
  readonly updatedAt: Date
  /** When a runtime last ran on it, or it was last asked for: an unused one is deleted. */
  readonly lastUsedAt: Date
  /** Grows by one with every write, as a branch's. */
  readonly revision: number
}

/**
 * The branch's preview, a person, or a conversation whose agent works on the branch: a person and
 * their agents never share a copy.
 */
export type HostedBranchCopyHolder =
  | { readonly kind: "preview" }
  | { readonly kind: "person"; readonly userId: string }
  | { readonly kind: "agent"; readonly threadId: string }

/** `deleted`: dropped from every provider once no runtime is left on it, then its row. */
export type HostedBranchCopyWanted = "kept" | "deleted"

export interface HostedBranchCopyAttempt {
  readonly id: string
  readonly startedAt: Date
}

/**
 * The runtime on a copy. It says it is there every 20 seconds, and is gone after a minute without
 * a word. A refresh or a delete ends it rather than remove it: it may still run until its next word
 * is refused, so nothing drops the copy before it closes or that minute is up.
 */
export interface HostedBranchCopyRuntime {
  readonly id: string
  /** Who runs it. */
  readonly userId: string
  /** The machine, as it names itself: its host name. */
  readonly machine: string
  readonly openedAt: Date
  readonly lastSeenAt: Date
  /** When production ended it: its word is refused from then on. Null while it may run. */
  readonly endedAt: Date | null
}

/** What a write may change: everything but the identity and the bookkeeping. */
export type HostedBranchChanges = Partial<
  Omit<
    HostedBranchRecord,
    "projectId" | "name" | "namespace" | "createdBy" | "createdAt" | "updatedAt" | "revision"
  >
>

/** What a write may change of a copy: everything but the identity and the bookkeeping. */
export type HostedBranchCopyChanges = Partial<
  Omit<
    HostedBranchCopyRecord,
    "projectId" | "name" | "branch" | "holder" | "createdAt" | "updatedAt" | "revision"
  >
>

/** A branch, or a copy, by its name. */
export interface HostedBranchRef {
  readonly projectId: string
  readonly name: string
}

export interface HostedBranchStorage {
  get(input: HostedBranchRef): Promise<HostedBranchRecord | null>
  /** Every branch of the project, by name. */
  list(input: { readonly projectId: string }): Promise<readonly HostedBranchRecord[]>
  /** Adds the branch at revision 1. A name already taken returns that branch, unchanged. */
  create(
    record: Omit<HostedBranchRecord, "updatedAt" | "revision">
  ): Promise<{ readonly branch: HostedBranchRecord; readonly created: boolean }>
  /**
   * Writes `changes` when the branch is still at `revision`, and returns it as written; null when
   * it moved on or is gone. Without `revision` it writes over whatever is there.
   */
  update(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchChanges
  ): Promise<HostedBranchRecord | null>
  /** Removes the row when the branch is still at `revision` and has no copy. Says whether it did. */
  delete(input: HostedBranchRef & { readonly revision: number }): Promise<boolean>

  getCopy(input: HostedBranchRef): Promise<HostedBranchCopyRecord | null>
  /** The copies of a branch, or of every branch of the project, by name. */
  listCopies(input: {
    readonly projectId: string
    readonly branch?: string
  }): Promise<readonly HostedBranchCopyRecord[]>
  /**
   * Adds the copy at revision 1. A holder that has one on the branch gets that one, unchanged.
   * Throws when the branch has no row.
   */
  createCopy(
    record: Omit<HostedBranchCopyRecord, "updatedAt" | "revision">
  ): Promise<{ readonly copy: HostedBranchCopyRecord; readonly created: boolean }>
  /** As `update`, for a copy. */
  updateCopy(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchCopyChanges
  ): Promise<HostedBranchCopyRecord | null>
  /**
   * Removes the row when the copy is still at `revision`. Its data is the caller's to drop first.
   */
  deleteCopy(input: HostedBranchRef & { readonly revision: number }): Promise<boolean>
}
