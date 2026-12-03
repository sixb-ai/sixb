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
  /** Whether its sandbox runs it, or whether it is being deleted. */
  wanted: z.enum(["running", "stopped", "deleted"]),
  /** Where its sandbox's runtime is. */
  state: z.enum(["stopped", "starting", "ready", "failed"]),
  /** Who created it: its copy of production's data is recorded as theirs. */
  createdBy: z.string(),
  generation: z.number().nullable(),
  commit: z.string().nullable(),
  /** Why its sandbox's runtime isn't serving. */
  error: z.object({ message: z.string(), file: z.string().optional() }).nullable(),
  /** Why production could not read the repository's branches, while the branch waits for it. */
  remoteError: z.string().nullable(),
  /** What its creator should know: its machine reached its provider's time limit. */
  notices: z.array(z.object({ code: z.enum(["machine-ended"]), message: z.string() })),
  /** The git branch's head when production last read the remote, or null before: a push moves it. */
  remoteCommit: z.string().nullable(),
  /** The machine running it while its lease lasts (`sixb dev --branch`). */
  attachment: BranchLeaseSchema.nullable(),
  /**
   * The machine whose lease a refresh or a delete revoked: it runs the branch until its next
   * renewal tells it, within a minute, and the branch waits for it meanwhile.
   */
  revokedAttachment: BranchLeaseSchema.nullable(),
  /** Where people open it: its own origin, or null until it has one. */
  previewUrl: z.string().nullable(),
  /** Its copy of production's data: on its way, there since `takenAt`, or failed. */
  data: z.discriminatedUnion("state", [
    z.object({ state: z.literal("copying") }),
    z.object({ state: z.literal("ready"), takenAt: z.string() }),
    z.object({ state: z.literal("failed"), error: z.string() }),
  ]),
  /** Whether a branch worker holds it now: what is wanted of it waits for one otherwise. */
  claimed: z.boolean(),
  /** When someone last created, started or refreshed it. */
  openedAt: z.string(),
  /** When someone last used it: its sandbox stops 20 minutes after, the branch goes 14 days after. */
  lastSeenAt: z.string(),
})

const UnavailableSchema = z.object({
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

export const BranchListResponseSchema = z.object({
  branches: z.array(BranchSchema),
  /** What production lacks to branch its data, or null when it can. */
  unavailable: UnavailableSchema.nullable(),
  /**
   * What production lacks to run a branch in a sandbox, or null when it can. Branches still run
   * on a computer without it (`sixb dev --branch`).
   */
  sandboxUnavailable: UnavailableSchema.nullable(),
  /** Production's time as it answered: how long a branch has waited, whatever the reader's clock. */
  now: z.string(),
})

export const BranchSignInResponseSchema = z.object({
  /** On the branch's own origin: open it within a minute, once. */
  url: z.string(),
})

export const BranchCliSignInResponseSchema = z.object({
  /** The branch's own origin, where the code is traded and the CLI then sends its requests. */
  origin: z.string(),
  /** Good once, within a minute: `POST <origin>/api/branch-handover/token` trades it. */
  code: z.string(),
})

export const BranchAttachBodySchema = BranchNameBodySchema.extend({
  /** The machine, as people know it: its host name. Whoever finds the branch taken sees it. */
  machine: z.string().min(1).max(200),
  /** Ends another machine's lease, and takes the branch. */
  takeOver: z.boolean().optional(),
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

/**
 * Production is still copying the branch's data: ask again after `retryAfterMs`, and stop once
 * the branch's data reads failed.
 */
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
  /** The git branch's head as production last read it: a push while the machine holds it moves it. */
  remoteCommit: z.string().nullable(),
  /** Whether the branch's sandbox runs it once the machine lets go. */
  sandboxRuns: z.boolean(),
})

export const BranchAttachmentReleasedResponseSchema = z.object({ released: z.literal(true) })
