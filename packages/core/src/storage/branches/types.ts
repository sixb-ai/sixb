/**
 * A git branch of the project next to production: production's own providers branch the data
 * they hold (`Storage.branches`, `LakeStorage.branches`, `BlobStorage.branches`), and a branch
 * worker can run the branch's code against that data in a sandbox. The data is the branch's from
 * its creation; its sandbox runs only while `wanted` says so. The worker holding the lease works
 * toward what is wanted and writes what it finds. `packages/core/src/branches/README.md`
 * describes the lifecycle.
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
  /** Whether its sandbox runs it, or whether it is being deleted. */
  readonly wanted: HostedBranchWanted
  /** Where its sandbox's runtime is. */
  readonly state: HostedBranchState
  /** Who created it. */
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
  /** Why its sandbox's runtime isn't serving. */
  readonly error: HostedBranchError | null
  /** The copy of production it holds, or null before its first copy and while a new one is made. */
  readonly data: HostedBranchData | null
  /**
   * When a copy was last asked for: its creation, a refresh, or a create after a copy failed. The
   * worker takes one while none was taken after this, unless the last one failed.
   */
  readonly copyRequestedAt: Date
  /** Why the last copy failed; null once one is asked for again. */
  readonly copyError: string | null
  /**
   * The git branch's head on the remote, as the worker last read it; null until it has. Its
   * sandbox runs once the remote has it, and the branch ends once the remote no longer does.
   */
  readonly remoteCommit: string | null
  /**
   * Why the worker's last read of the remote failed, such as a private repository read without
   * credentials; null once a read succeeds. Written to branches that wait for the remote.
   */
  readonly remoteError: string | null
  /** The laptop that runs the branch's code on its data while its lease lasts, or null. */
  readonly attachment: HostedBranchAttachmentRecord | null
  /** What its creator should know about the copy or the runtime, such as a reset copy. */
  readonly notices: readonly HostedBranchNotice[]
  /** The worker holding the branch, until `leaseExpiresAt`. */
  readonly owner: string | null
  readonly leaseExpiresAt: Date | null
  readonly createdAt: Date
  readonly updatedAt: Date
  /** When someone last created, started or refreshed it. */
  readonly openedAt: Date
  /**
   * When someone last used it: asked for it, reached its runtime, or ran it on their machine. Its
   * sandbox stops after 20 minutes without use, and the branch is deleted after 14 days.
   */
  readonly lastSeenAt: Date
  /** Grows by one with every write: `update` compares it to tell a stale write from a fresh one. */
  readonly revision: number
}

/**
 * A person's machine running the branch's code on the branch's data (`sixb dev --branch`): one
 * runtime per branch, so its sandbox's runtime stops meanwhile. The lease lasts while the machine
 * renews it; past `expiresAt`, the branch goes back to its sandbox. A refresh or a delete revokes
 * it rather than remove it: the machine may still run on the branch's data until its next renewal
 * says so, so nothing drops that data before `expiresAt` or the machine's release.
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

/**
 * `running`: its sandbox runs it. `stopped`: nothing runs in its sandbox, its data stays.
 * `deleted`: its sandbox and its data in every provider are dropped, then its row.
 */
export type HostedBranchWanted = "running" | "stopped" | "deleted"

/** Where a branch's sandbox runtime is: stopped, starting, serving, or failed. */
export type HostedBranchState = "stopped" | "starting" | "ready" | "failed"

/** Why a branch's runtime isn't serving, with the project file the error points at, if any. */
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
