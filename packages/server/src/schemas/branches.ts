import { z } from "zod"

export const BranchNameBodySchema = z.object({
  /** The git branch, such as `feature/invoices`. */
  name: z.string().min(1).max(200),
})

export const BranchNameQuerySchema = BranchNameBodySchema

/** A machine's lease on a branch, as the branch shows it. */
const BranchLeaseSchema = z.object({
  userId: z.string(),
  machine: z.string(),
  attachedAt: z.string(),
  expiresAt: z.string(),
})

export const BranchSchema = z.object({
  name: z.string(),
  wanted: z.enum(["running", "stopped", "deleted"]),
  state: z.enum(["stopped", "copying", "starting", "ready", "failed"]),
  /** Who opened it: its copy of production's data is recorded as theirs. */
  createdBy: z.string(),
  generation: z.number().nullable(),
  commit: z.string().nullable(),
  error: z.object({ message: z.string(), file: z.string().optional() }).nullable(),
  /** Why production could not read the repository's branches, while the branch waits for it. */
  remoteError: z.string().nullable(),
  /** What its creator should know: its machine reached its provider's time limit. */
  notices: z.array(z.object({ code: z.enum(["machine-ended"]), message: z.string() })),
  /** The remote branch its code comes from: the git branch, or the default one until pushed. */
  remoteBranch: z.string().nullable(),
  /** The commit `remoteBranch` was at when production last read the remote: a push moves it. */
  remoteCommit: z.string().nullable(),
  /** The machine running it while its lease lasts (`sixb dev --branch`). */
  attachment: BranchLeaseSchema.nullable(),
  /**
   * The machine whose lease a refresh, a stop or a delete revoked: it runs the branch until its
   * next renewal tells it, within a minute, and the branch waits for it meanwhile.
   */
  revokedAttachment: BranchLeaseSchema.nullable(),
  /** Where people open it: its own origin, or null until it has one. */
  previewUrl: z.string().nullable(),
  /** The copy it runs on: when production took it. */
  data: z.object({ takenAt: z.string() }).nullable(),
  refreshRequestedAt: z.string().nullable(),
  openedAt: z.string(),
  lastSeenAt: z.string(),
})

export const BranchListResponseSchema = z.object({
  branches: z.array(BranchSchema),
  /** What production lacks to run branches, or null when it can. */
  unavailable: z
    .object({
      code: z.enum([
        "storage",
        "lake-storage",
        "blob-storage",
        "source",
        "sandboxes",
        "sandbox-provider",
        "sandbox-shares-host",
        "preview-domain",
        "sandbox-env",
      ]),
      message: z.string(),
    })
    .nullable(),
  /** Production's time as it answered: how long a branch has waited, whatever the reader's clock. */
  now: z.string(),
})

export const BranchSignInResponseSchema = z.object({
  /** On the branch's own origin: open it within a minute, once. */
  url: z.string(),
})

export const BranchAttachBodySchema = BranchNameBodySchema.extend({
  /** The machine, as people know it: its host name. Whoever finds the branch taken sees it. */
  machine: z.string().min(1).max(200),
  /** Ends another machine's lease, and takes the branch. */
  takeOver: z.boolean().optional(),
  /**
   * Opens again a branch whose copy or start failed. Only the first attach of a run sets it: the
   * attaches that wait for the copy answer with the failure instead.
   */
  retryFailed: z.boolean().optional(),
})

/**
 * The lease. The machine runs the branch with production's values, which it reads itself:
 * production gives it nothing else. Shown once: production keeps the secret's hash.
 */
export const BranchAttachmentSchema = z.object({
  id: z.string(),
  /** Renews and releases the lease. */
  secret: z.string(),
  branch: z.string(),
  /** Who attached it. */
  userId: z.string(),
  /**
   * Who the machine lets into the branch, as production knows them now: its `sixb dev --branch`
   * hands them over to the branch's runtime, as production does for a branch it runs.
   */
  person: z.object({
    id: z.string(),
    email: z.string(),
    displayName: z.string().nullable(),
    groupIds: z.array(z.string()),
  }),
  expiresAt: z.string(),
  renewEveryMs: z.number(),
  /** When production took the branch's copy. */
  copy: z.object({ takenAt: z.string() }),
})

export const BranchAttachedResponseSchema = z.object({
  status: z.literal("attached"),
  attachment: BranchAttachmentSchema,
})

/** Production is still copying the branch's data: ask again after `retryAfterMs`. */
export const BranchAttachWaitingResponseSchema = z.object({
  status: z.literal("waiting"),
  branch: BranchSchema,
  retryAfterMs: z.number(),
})

export const BranchAttachmentBodySchema = BranchNameBodySchema.extend({
  id: z.string().min(1).max(200),
  secret: z.string().min(1).max(200),
})

export const BranchAttachmentRenewedResponseSchema = z.object({
  expiresAt: z.string(),
  /** The branch's remote, as its view has it: a push while the machine holds it moves them. */
  remoteBranch: z.string().nullable(),
  remoteCommit: z.string().nullable(),
})

export const BranchAttachmentReleasedResponseSchema = z.object({ released: z.literal(true) })
