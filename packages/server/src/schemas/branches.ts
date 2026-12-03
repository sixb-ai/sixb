import { z } from "zod"

export const BranchNameBodySchema = z.object({
  /** The git branch, such as `feature/invoices`. */
  name: z.string().min(1).max(200),
})

export const BranchNameQuerySchema = BranchNameBodySchema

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
  /** What production lacks to run a branch in a sandbox, or null when it can. */
  sandboxUnavailable: UnavailableSchema.nullable(),
  /** Production's time as it answered: how long a branch has waited, whatever the reader's clock. */
  now: z.string(),
})

export const BranchSignInResponseSchema = z.object({
  /** On the branch's own origin: open it within a minute, once. */
  url: z.string(),
})
