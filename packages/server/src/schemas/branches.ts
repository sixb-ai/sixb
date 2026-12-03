import { z } from "zod"

export const BranchNameBodySchema = z.object({
  /** The git branch, such as `feature/invoices`. */
  name: z.string().min(1).max(200),
})

export const BranchNameQuerySchema = BranchNameBodySchema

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
