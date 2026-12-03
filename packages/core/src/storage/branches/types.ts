/**
 * A git branch of the project that runs next to production: production's own providers branch the
 * data they hold (`Storage.branches`, `LakeStorage.branches`, `BlobStorage.branches`), and a branch
 * worker runs the branch's code against that data in a sandbox. Whoever wants it
 * running says so in `wanted`; the worker holding the lease works toward it and writes what it
 * finds. `packages/core/src/branches/README.md` describes the lifecycle.
 */
export interface HostedBranchRecord {
  readonly projectId: string
  /** The git branch. */
  readonly name: string
  /**
   * The branch's name where a name must be lowercase, digits and dashes: its preview's host
   * (`<namespace>.<previewDomain>`) and its sandbox's name.
   */
  readonly namespace: string
  readonly wanted: HostedBranchWanted
  readonly state: HostedBranchState
  /** Who opened it. */
  readonly createdBy: string
  /** What the branch's runtime asks every request for. Only production holds it. */
  readonly key: string
  /**
   * The port the runtime listens on in its sandbox, drawn when the sandbox is made and kept with
   * it: null while it has none.
   */
  readonly port: number | null
  /** The sandbox provider's name for its saved state, once it was created. */
  readonly sandbox: string | null
  /** Where production reaches the runtime, while it runs. */
  readonly url: string | null
  /** The runtime's generation: each change that reaches its checkout starts a new one. */
  readonly generation: number | null
  /** The checkout's commit the runtime serves. */
  readonly commit: string | null
  readonly error: HostedBranchError | null
  /** The copy of production it runs on, or null before the first copy and once it is deleted. */
  readonly data: HostedBranchData | null
  /** A new copy was asked for: the next one is taken after this. */
  readonly refreshRequestedAt: Date | null
  /**
   * The git branch's head on the remote, as the worker last read it; null until it has. A branch
   * runs once the remote has it, and ends once the remote no longer does.
   */
  readonly remoteCommit: string | null
  /**
   * Why the worker's last read of the remote failed, such as a private repository read without
   * credentials; null once a read succeeds. Written to branches that wait for the remote.
   */
  readonly remoteError: string | null
  /**
   * The remote branch the checkout follows: the git branch once the remote has it, before then the
   * remote's default branch when `followsDefaultBranch`. Null until the remote is read. Once it
   * names the git branch it does for good: the branch ends when the remote loses it.
   */
  readonly remoteBranch: string | null
  /**
   * Whether the branch runs the remote's default branch until its first push, rather than failing:
   * a laptop's `sixb dev --branch` may come before any push. An open from the Console doesn't.
   */
  readonly followsDefaultBranch: boolean
  /** The laptop that runs the branch's code on its data while its lease lasts, or null. */
  readonly attachment: HostedBranchAttachmentRecord | null
  /** What its creator should know about the copy or the runtime, such as a reset copy. */
  readonly notices: readonly HostedBranchNotice[]
  /** The worker holding the branch, until `leaseExpiresAt`. */
  readonly owner: string | null
  readonly leaseExpiresAt: Date | null
  readonly createdAt: Date
  readonly updatedAt: Date
  /** When someone last opened it. Its data goes after 14 days unopened. */
  readonly openedAt: Date
  /** When someone last reached its runtime. A branch nobody reaches stops. */
  readonly lastSeenAt: Date
  /** Grows by one with every write: `update` compares it to tell a stale write from a fresh one. */
  readonly revision: number
}

/**
 * A person's machine running the branch's code on the branch's data (`sixb dev --branch`): one
 * runtime per branch, so its sandbox's runtime stops meanwhile. The lease lasts while the machine
 * renews it; past `expiresAt`, the branch goes back to its sandbox. A refresh, a stop or a delete
 * revokes it rather than remove it: the machine may still run on the branch's data until its
 * next renewal says so, so nothing drops that data before `expiresAt` or the machine's release.
 */
export interface HostedBranchAttachmentRecord {
  readonly id: string
  /** SHA-256 of its secret: only the machine holds the secret. */
  readonly secretHash: string
  /** Who attached. */
  readonly userId: string
  /** The machine, as it names itself: its host name. */
  readonly machine: string
  readonly attachedAt: Date
  readonly expiresAt: Date
  /** When production ended the lease: its renewals are refused from then on. Null while it holds. */
  readonly revokedAt: Date | null
}

/** `deleted` drops its sandbox and its data in every provider, then its row. */
export type HostedBranchWanted = "running" | "stopped" | "deleted"

/** Where a branch's runtime is: stopped, copying production, starting, serving, or failed. */
export type HostedBranchState = "stopped" | "copying" | "starting" | "ready" | "failed"

/** Why a branch isn't serving, with the project file the error points at when there is one. */
export interface HostedBranchError {
  readonly message: string
  readonly file?: string
}

/** `machine-ended`: its sandbox reached its provider's time limit, and the branch stopped. */
export interface HostedBranchNotice {
  readonly code: "machine-ended"
  readonly message: string
}

/** The copy a branch runs on, taken at S. */
export interface HostedBranchData {
  /** S: when production took the copy. */
  readonly takenAt: Date
}

/** What a write may change: everything but the identity and the bookkeeping. */
export type HostedBranchChanges = Partial<
  Omit<
    HostedBranchRecord,
    "projectId" | "name" | "namespace" | "createdBy" | "createdAt" | "updatedAt" | "revision"
  >
>

export interface HostedBranchRef {
  readonly projectId: string
  readonly name: string
}

export interface HostedBranchStorage {
  get(input: HostedBranchRef): Promise<HostedBranchRecord | null>
  /** The branch whose preview host is `namespace`. */
  getByNamespace(input: {
    readonly projectId: string
    readonly namespace: string
  }): Promise<HostedBranchRecord | null>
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
  /** Removes the row. Its sandbox and its data are the caller's to remove first. */
  delete(input: HostedBranchRef): Promise<boolean>
}
