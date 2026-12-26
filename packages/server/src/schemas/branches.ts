import { z } from "zod"

/** Who asked: a person, or the service account that deploys previews. */
const RequesterSchema = z.object({
  type: z.enum(["user", "serviceAccount"]),
  id: z.string(),
})

export const BranchNameBodySchema = z.object({
  /** The git branch, such as `feature/invoices`. */
  name: z.string().min(1).max(200),
})

export const BranchNameQuerySchema = BranchNameBodySchema

const BranchCopyNameSchema = z.string().min(1).max(255)

/** One runtime's copy of production on a branch. */
export const BranchCopySchema = z.object({
  /** What production holds it under, such as `feature/invoices@1f0c9a3e`. */
  name: z.string(),
  branch: z.string(),
  /** Whose it is: the branch's preview, a person, or a conversation whose agent works on it. */
  holder: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("preview") }),
    z.object({ kind: z.literal("person"), userId: z.string() }),
    z.object({ kind: z.literal("agent"), threadId: z.string() }),
  ]),
  /** Who last asked for it. */
  requestedBy: RequesterSchema,
  /**
   * Its data: on its way, waiting for a branch worker until `startedAt`; production's as of
   * `takenAt`; failed, until someone asks for it again; or on its way out.
   */
  data: z.discriminatedUnion("state", [
    z.object({ state: z.literal("copying"), startedAt: z.string().nullable() }),
    z.object({ state: z.literal("ready"), takenAt: z.string() }),
    z.object({ state: z.literal("failed"), error: z.string() }),
    z.object({ state: z.literal("deleting"), error: z.string().nullable() }),
  ]),
  /** The runtime on it now. */
  runtime: z.object({ userId: z.string(), machine: z.string(), openedAt: z.string() }).nullable(),
  createdAt: z.string(),
  /** When a runtime last ran on it, or it was last asked for: an unused copy is deleted. */
  lastUsedAt: z.string(),
})

export const BranchSchema = z.object({
  name: z.string(),
  /** Whether its sandbox runs it, or whether it is being deleted. */
  wanted: z.enum(["running", "stopped", "deleted"]),
  /** Where its sandbox's runtime is. */
  state: z.enum(["stopped", "starting", "ready", "failed"]),
  /** Who created it. */
  createdBy: RequesterSchema,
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
  /** The preview `sixb deploy --preview` runs for it, or null. */
  deployment: z
    .object({ commit: z.string(), deployedAt: z.string(), deployedBy: RequesterSchema })
    .nullable(),
  /** Where people open it: its own origin, or null until it has one. */
  previewUrl: z.string().nullable(),
  /** Its copies of production, by name: its preview's, each person's, each conversation's. */
  copies: z.array(BranchCopySchema),
  /** Whether a branch worker runs its sandbox now: what is wanted of it waits for one otherwise. */
  claimed: z.boolean(),
  /** When someone last created, started or refreshed its preview. */
  openedAt: z.string(),
  /** When someone last used its preview, whose sandbox stops 20 minutes after. */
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

export const BranchCopyCreateBodySchema = BranchNameBodySchema.extend({
  /** Takes a new copy when there is one already: what was written to the old one is discarded. */
  refresh: z.boolean().optional(),
})

export const BranchCopyOpenBodySchema = BranchNameBodySchema.extend({
  /** The machine, as people know it: its host name. Whoever finds the copy open sees it. */
  machine: z.string().min(1).max(200),
})

export const BranchCopyOpenResponseSchema = z.object({
  status: z.literal("open"),
  opened: z.object({
    /** The copy, which the runtime names in `SIXB_BRANCH_COPY`. */
    copy: z.string(),
    branch: z.string(),
    /** Its data is production's as of then. */
    takenAt: z.string(),
    /** The copy's own login on production's database, which reads nothing of production's there. */
    login: z.object({ user: z.string(), password: z.string() }).nullable(),
    /** Names this runtime to `keep-open` and `close`. */
    runtime: z.string(),
    keepOpenEveryMs: z.number(),
    /** Who the runtime lets in, as production knows them now. */
    person: z.object({
      id: z.string(),
      email: z.string(),
      displayName: z.string().nullable(),
      groupIds: z.array(z.string()),
    }),
  }),
})

/** Production is still making the copy: ask again after `retryAfterMs`, unless it reads failed. */
export const BranchCopyWaitingResponseSchema = z.object({
  status: z.literal("waiting"),
  copy: BranchCopySchema,
  retryAfterMs: z.number(),
})

export const BranchCopyRuntimeBodySchema = z.object({
  copy: BranchCopyNameSchema,
  runtime: z.string().min(1).max(200),
})

export const BranchCopyKeptOpenResponseSchema = z.object({ open: z.literal(true) })

export const BranchCopyClosedResponseSchema = z.object({ closed: z.literal(true) })

export const BranchCopyQuerySchema = z.object({ copy: BranchCopyNameSchema })

export const BranchCopyDeletedResponseSchema = z.object({ deleted: z.literal(true) })

export const BranchPreviewOpenResponseSchema = z.object({
  status: z.literal("open"),
  opened: z.object({
    /** The copy, which the preview names in `SIXB_BRANCH_COPY`. */
    copy: z.string(),
    branch: z.string(),
    /** Its data is production's as of then. */
    takenAt: z.string(),
    /** The copy's own login on production's database, which reads nothing of production's there. */
    login: z.object({ user: z.string(), password: z.string() }).nullable(),
    /** What production signs people into the preview with. */
    key: z.string(),
    /** Where production expects the preview. */
    url: z.string(),
  }),
})

export const BranchPreviewDeployedBodySchema = BranchNameBodySchema.extend({
  /** The commit the preview now serves. */
  commit: z.string().min(1).max(200),
})

export const BranchPreviewClosedResponseSchema = z.object({ closed: z.literal(true) })
