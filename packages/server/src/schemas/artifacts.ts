import {
  ARTIFACT_HOLDERS_LIMIT,
  ARTIFACT_KINDS,
  ARTIFACT_SHARING_LIMIT,
  ARTIFACT_STATE_LIMITS,
} from "@sixb/core/artifacts"
import { ARTIFACT_RESTORE_POINTS } from "@sixb/core/internal/storage"
import { z } from "zod"
import { AgentThreadSchema } from "./agents"
import { ErrorResponseSchema, PrincipalSchema } from "./common"
import { FileRefSchema, ShareGrantQuerySchema } from "./files"

const ArtifactKindSchema = z.enum(ARTIFACT_KINDS)

const ArtifactFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe("The file's path inside the artifact, such as figures/revenue.svg"),
  file: FileRefSchema,
})

const DocumentOutlineSchema = z.object({
  kind: z.literal("document"),
  headings: z.array(z.object({ depth: z.number().int(), text: z.string(), slug: z.string() })),
  format: z
    .literal("html")
    .optional()
    .describe("html for a designed document, document.html with its own stylesheets"),
  paper: z
    .object({
      width: z.number(),
      height: z.number(),
      margin: z.object({
        top: z.number(),
        right: z.number(),
        bottom: z.number(),
        left: z.number(),
      }),
    })
    .optional()
    .describe(
      "The sheet a designed document's @page rule sets, in CSS pixels: its size and margins"
    ),
  holder: z
    .object({
      objectTypeId: z.string(),
      links: z.array(z.string()).describe("The holder's links its fields read through"),
    })
    .optional()
    .describe(
      'The object a designed document shows live data of, as <meta name="sixb:object-type"> names its type: the one object of that type that holds the document'
    ),
})

const SheetOutlineSchema = z.object({
  kind: z.literal("sheet"),
  sheets: z.array(
    z.object({
      name: z.string(),
      rows: z.number().int().describe("The rows of its CSV; none for a live sheet"),
      columns: z.array(z.string()),
      query: z
        .string()
        .optional()
        .describe("A live sheet's query, queries/<name>.json, whose rows each reader reads"),
    })
  ),
  charts: z.array(z.string()),
})

const SlidesOutlineSchema = z.object({
  kind: z.literal("slides"),
  slides: z.array(z.object({ title: z.string().optional() })),
})

const PageOutlineSchema = z.object({ kind: z.literal("page"), title: z.string().optional() })

const ArtifactThemeModeSchema = z.enum(["light", "dark"])

const CanvasOutlineSchema = z.object({
  kind: z.literal("canvas"),
  items: z.array(
    z.discriminatedUnion("type", [
      z.object({
        id: z.string(),
        type: z.literal("board"),
        title: z.string().optional(),
        file: z.string(),
        w: z.number(),
        h: z.number(),
        renderKey: z
          .string()
          .optional()
          .describe("What the board's preview is a picture of: a board kept as it was keeps it"),
      }),
      z.object({ id: z.string(), type: z.literal("section"), title: z.string().optional() }),
    ])
  ),
  themes: z
    .array(ArtifactThemeModeSchema)
    .optional()
    .describe("The modes each board has a preview in: both, or the one its theme.json pins"),
})

const VideoOutlineSchema = z.object({
  kind: z.literal("video"),
  width: z.number().int().describe("The frame's width, in pixels"),
  height: z.number().int().describe("The frame's height, in pixels"),
  fps: z.number().int().describe("Frames a second"),
  durationMs: z.number().int(),
  posterMs: z
    .number()
    .int()
    .optional()
    .describe("The instant that shows it before it plays: its root's data-poster"),
  scenes: z
    .array(
      z.object({
        id: z.string().describe("What #<id> names in an address to the scene"),
        label: z.string().optional().describe("Its host's data-label"),
        startMs: z.number().int(),
        durationMs: z.number().int(),
        renderKey: z
          .string()
          .describe("What the scene renders to: a scene kept as it was keeps its key"),
      })
    )
    .describe("Its scenes, in the order they start"),
})

const FileOutlineSchema = z.object({ kind: z.literal("file"), mediaType: z.string() })

const ArtifactOutlineSchema = z.discriminatedUnion("kind", [
  DocumentOutlineSchema,
  SheetOutlineSchema,
  SlidesOutlineSchema,
  PageOutlineSchema,
  CanvasOutlineSchema,
  VideoOutlineSchema,
  FileOutlineSchema,
])

const ArtifactReferenceSchema = z.object({
  address: z.string(),
  as: z.enum(["embed", "link"]),
  at: z.string(),
  resolvedVersion: z.number().int().positive(),
})

const ArtifactWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
  part: z.string().optional(),
})

const RevisionSchema = z
  .number()
  .int()
  .positive()
  .describe(
    "Counts the artifact's changes: a write, a version created, a restore. It only grows, so content read at one revision is that revision's for good"
  )

const ArtifactSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: ArtifactKindSchema,
  title: z.string(),
  owner: PrincipalSchema,
  latestVersion: z.number().int().positive(),
  revision: RevisionSchema,
  createdAt: z.string(),
  updatedAt: z.string().describe("When the artifact last changed"),
})

const ArtifactOriginSchema = z.object({ threadId: z.string(), runId: z.string() })

const RestorePointReasonSchema = z
  .enum(["turn", "restore", "edit"])
  .describe(
    "Kept before an Agent turn's first write to the artifact, before a restore, or before edits by someone else than the Agent"
  )

export const ArtifactVersionSchema = z.object({
  artifactId: z.string(),
  version: z.number().int().positive(),
  revision: RevisionSchema.describe(
    "The artifact's revision when this version last changed: the latest version's is the artifact's"
  ),
  frozen: z
    .boolean()
    .describe(
      "Someone created this version: it never changes again. The latest version is open until then, and each write replaces its content"
    ),
  title: z.string(),
  entry: z.string(),
  files: z.array(ArtifactFileSchema),
  outline: ArtifactOutlineSchema,
  references: z.array(ArtifactReferenceSchema),
  author: PrincipalSchema.describe("Who last wrote its content"),
  origin: ArtifactOriginSchema.optional().describe(
    "The Agent turn and thread its content was last written from"
  ),
  createdAt: z.string().describe("When the version was opened"),
  updatedAt: z.string().describe("When its content was last written"),
  frozenAt: z.string().optional().describe("When it was created, which froze it"),
  frozenBy: PrincipalSchema.optional().describe("Who created it"),
  restorePoint: z
    .object({
      reason: RestorePointReasonSchema,
      createdAt: z.string().describe("When it was kept"),
    })
    .optional()
    .describe("Set for a restore point: what the artifact held at `revision`, not a version"),
  boardPreviews: z
    .record(z.string(), z.enum(["ready", "pending", "none"]))
    .optional()
    .describe(
      "A canvas's boards by id, as reading or publishing the version returns them: ready when its preview is, pending while it is rendered, none when none will come and the board shows its outline"
    ),
  printable: z
    .boolean()
    .optional()
    .describe(
      "true for a designed document in a project that prints to PDF: POST to its pdf route to print it, with the values whoever asks reads"
    ),
  exportable: z
    .boolean()
    .optional()
    .describe(
      "true for a video in a project that renders it to MP4: POST to its video route to render it"
    ),
})

const ArtifactPdfKeySchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .describe(
    "The values a document that shows live data prints: ask with it again, and get that PDF with it, whatever the values are by then"
  )

export const ArtifactPdfResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    pages: z.number().int().min(1).describe("How many pages it printed on"),
    key: ArtifactPdfKeySchema.optional(),
  }),
  z.object({ status: z.literal("printing"), key: ArtifactPdfKeySchema.optional() }),
  z.object({
    status: z.literal("failed"),
    reason: z.string().describe("Why it could not be printed"),
    key: ArtifactPdfKeySchema.optional(),
  }),
])

export const ArtifactPdfQuerySchema = z.object({
  retry: z
    .enum(["true", "false"])
    .optional()
    .describe("true asks again for a PDF that could not be printed, instead of hearing why"),
  key: ArtifactPdfKeySchema.optional(),
})

export const ArtifactPdfDownloadQuerySchema = z.object({ key: ArtifactPdfKeySchema.optional() })

export const ArtifactVideoExportResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    durationMs: z.number().int().min(0).describe("How long it plays"),
    sizeBytes: z.number().int().min(0).describe("How large the MP4 is"),
  }),
  z.object({
    status: z.literal("rendering"),
    progress: z
      .object({
        ready: z.number().int().min(0).describe("Its segments rendered"),
        total: z.number().int().min(0).describe("All its segments: one per scene, and its sound"),
        assembling: z
          .boolean()
          .describe("Every segment is rendered, and the MP4 is being joined from them"),
      })
      .describe("How far it has come"),
  }),
  z.object({
    status: z.literal("failed"),
    reason: z
      .string()
      .describe("Why it could not be rendered: which scene, the sound, or what the project lacks"),
    lacks: z
      .enum(["sandboxes", "sandbox_tools"])
      .optional()
      .describe(
        "What the project lacks to render it, when the video is not why: retry=true renders it once the project has it"
      ),
  }),
  z
    .object({ status: z.literal("idle") })
    .describe("Read with render=false, no one asked for it yet: asking renders it"),
])

export const ArtifactVideoExportQuerySchema = z.object({
  retry: z
    .enum(["true", "false"])
    .optional()
    .describe("true asks again for an MP4 that could not be rendered, instead of hearing why"),
  render: z
    .enum(["true", "false"])
    .optional()
    .describe(
      "false reads where the MP4 stands without asking for it: idle when no one asked for it yet"
    ),
})

/** The parts of a media served as files, by the media content route. */
export const ARTIFACT_MEDIA_FILE_PARTS = [
  "proxy",
  "poster",
  "filmstrip",
  "waveform",
  "transcript",
] as const

const ArtifactMediaPathQuerySchema = ShareGrantQuerySchema.extend({
  path: z.string().min(1).describe("The path of a video or a sound among the version's files"),
})

export const ArtifactMediaQuerySchema = ArtifactMediaPathQuerySchema.extend({
  retry: z
    .enum(["true", "false"])
    .optional()
    .describe("true derives again each part that failed, instead of hearing why"),
})

export const ArtifactMediaContentQuerySchema = ArtifactMediaPathQuerySchema.extend({
  part: z.enum(ARTIFACT_MEDIA_FILE_PARTS).describe("Which part's file to get"),
  v: z
    .string()
    .optional()
    .describe("The original's bytes it is derived of, as its URL names them: then cached for good"),
})

/** A part pending, ready with `ready`, or why it will not come. */
function mediaPart<T extends z.ZodRawShape>(ready: T) {
  return z.discriminatedUnion("status", [
    z.object({ status: z.literal("pending") }),
    z.object({ status: z.literal("ready"), ...ready }),
    z.object({
      status: z.literal("unavailable"),
      reason: z.string().describe("Why it will not come, as a reader hears it"),
      lacks: z
        .enum(["sandboxes", "sandbox_tools", "transcription_model"])
        .optional()
        .describe(
          "What the project lacks to make it, when the media is not why: retry=true makes it once the project has it"
        ),
    }),
    z.object({
      status: z.literal("failed"),
      reason: z.string().describe("Why it did not come, as a reader hears it"),
    }),
  ])
}

/** A part's file, served by the media content route. */
const mediaFile = {
  url: z
    .string()
    .describe("Where to get it, on this API: it never changes, and is served with Range"),
  mediaType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
}

export const ArtifactMediaResponseSchema = z.object({
  path: z.string(),
  version: z.number().int().min(1),
  parts: z.object({
    probe: mediaPart({
      durationMs: z.number().int().nonnegative(),
      container: z.string().describe("As FFmpeg names it, such as mov,mp4,m4a,3gp,3g2,mj2"),
      bitRate: z.number().int().optional(),
      faststart: z
        .boolean()
        .optional()
        .describe("An MP4 or a MOV whose index comes first, so it plays before it arrives whole"),
      video: z
        .object({
          codec: z.string(),
          width: z.number().int().describe("As it shows, once turned"),
          height: z.number().int(),
          rotation: z.number().describe("Degrees the picture is turned to show, as the file says"),
          fps: z.number().optional(),
        })
        .optional(),
      audio: z
        .object({
          codec: z.string(),
          sampleRate: z.number().int().optional(),
          channels: z.number().int().optional(),
        })
        .optional(),
    }).describe("What the file holds"),
    proxy: mediaPart(mediaFile).describe(
      "What plays in its place: H.264 at most 720p with a keyframe every half second, AAC; for a sound, only when browsers cannot play the original"
    ),
    poster: mediaPart({
      ...mediaFile,
      atMs: z.number().int().nonnegative().describe("The moment it shows"),
    }).describe("A JPEG of a representative moment"),
    filmstrip: mediaPart({
      ...mediaFile,
      intervalMs: z.number().int().min(1),
      count: z.number().int().min(1),
      columns: z.number().int().min(1),
      width: z.number().int().min(1),
      height: z.number().int().min(1),
    }).describe(
      "Thumbnails width by height at every intervalMs from 0, count of them in rows of columns, in one JPEG"
    ),
    waveform: mediaPart(mediaFile).describe(
      "The sound's peaks as JSON: { peaksPerSecond, peaks }, each from 0 to 100"
    ),
    cuts: mediaPart({ atMs: z.array(z.number().int().nonnegative()) }).describe(
      "Where the picture cuts to another shot"
    ),
    transcript: mediaPart({ ...mediaFile, language: z.string().optional() }).describe(
      "What is said as JSON: { text, language?, words?, segments? }, timed in milliseconds"
    ),
  }),
})

const ArtifactVersionSummarySchema = ArtifactVersionSchema.pick({
  version: true,
  revision: true,
  frozen: true,
  title: true,
  author: true,
  origin: true,
  createdAt: true,
  updatedAt: true,
  frozenAt: true,
  frozenBy: true,
})

export const ArtifactParamsSchema = z.object({ artifactId: z.string().min(1) })

export const ArtifactVersionParamsSchema = ArtifactParamsSchema.extend({
  version: z
    .string()
    .regex(/^(?:latest|r?[1-9]\d{0,8})$/)
    .describe(
      'A version number, "latest", or a restore point as r and its revision, such as r12: what the artifact held then. A restore point no longer kept answers 404 restore_point_not_found'
    ),
})

export const ArtifactVideoStillParamsSchema = ArtifactVersionParamsSchema.extend({
  scene: z.string().min(1).describe("The scene's id in the video"),
})

export const ArtifactBoardPreviewParamsSchema = ArtifactVersionParamsSchema.extend({
  board: z.string().min(1).describe("The board's id in the canvas"),
})

export const ArtifactBoardPreviewQuerySchema = z
  .object({
    theme: ArtifactThemeModeSchema.optional().describe(
      "The reader's mode; a canvas whose theme.json pins one is pictured only in it"
    ),
    size: z
      .enum(["full", "small"])
      .optional()
      .describe(
        "full, the default: a PNG of the board at its own size. small: a WebP at most 480 pixels wide, for a canvas that shows many boards at once"
      ),
    revision: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "The version's revision the picture is of. Another than the version's current one is 404 preview_not_found: the version changed, and says which pictures it has now. One that matches is cached for good"
      ),
    key: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "The board's render key the picture is of, as the version's outline names it, in place of revision: the picture stays the same while the board shows the same, however often the canvas around it changes. Another than the board's current one is 404 preview_not_found. One that matches is cached for good"
      ),
  })
  .extend(ShareGrantQuerySchema.shape)
  .strict()

export const ArtifactQueryParamsSchema = ArtifactVersionParamsSchema.extend({
  name: z.string().min(1).describe("The query's name: queries/<name>.json in the version"),
})

export const ArtifactListQuerySchema = z
  .object({
    thread: z
      .string()
      .min(1)
      .optional()
      .describe("Only artifacts this conversation shares: the Agent wrote them in it"),
    sharedWithMe: z
      .enum(["true", "false"])
      .optional()
      .describe(
        "true: only artifacts others shared with you directly, with you, one of your groups, or everyone in the project"
      ),
    kind: ArtifactKindSchema.optional().describe("Only artifacts of this kind"),
    limit: z.string().optional(),
    offset: z.string().optional(),
  })
  .strict()

export const ArtifactListResponseSchema = z.object({
  artifacts: z.array(ArtifactSchema),
  hasMore: z.boolean(),
  total: z.number().int(),
})

export const ArtifactResponseSchema = z.object({
  artifact: ArtifactSchema,
  versions: z.array(ArtifactVersionSummarySchema).describe("Newest first"),
  access: z
    .enum(["owner", "update", "read"])
    .describe(
      "What the caller may do with it: everything as its owner, publish and keep page data as a participant of a conversation that shares it or an editor of an object that holds it, or only read as an observer of such a conversation or a reader of such an object"
    ),
  linked: z
    .literal(true)
    .optional()
    .describe(
      "Set for whoever may change it when anyone with a link to it may view it: what they write reaches those guests too"
    ),
  latestOnly: z
    .literal(true)
    .optional()
    .describe(
      "Set for a guest of a link to the artifact, who reads its latest version alone: `versions` holds only that one"
    ),
})

export const PublishArtifactBodySchema = z
  .object({
    kind: ArtifactKindSchema,
    title: z.string(),
    files: z
      .array(ArtifactFileSchema)
      .min(1)
      .describe("Files stored with POST /api/files, at their paths in the artifact"),
  })
  .strict()

const BaseRevisionSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    "The revision this was made from. When the artifact changed since, it is refused with 409 artifact_moved, naming the revision and who last wrote the latest version."
  )

export const UpdateArtifactBodySchema = PublishArtifactBodySchema.extend({
  baseRevision: BaseRevisionSchema,
  baseFiles: z
    .array(ArtifactFileSchema)
    .min(1)
    .optional()
    .describe(
      "The files of baseRevision, as that revision listed them. With them, an update to a document, a canvas or a video that changed since is merged rather than refused, even when Sixb no longer keeps that revision."
    ),
})

export const FreezeArtifactBodySchema = z
  .object({ baseRevision: BaseRevisionSchema })
  .strict()
  .default({})

export const RestoreArtifactBodySchema = z
  .object({ baseRevision: BaseRevisionSchema })
  .strict()
  .default({})

export const RestoreArtifactParamsSchema = ArtifactParamsSchema.extend({
  version: z
    .string()
    .regex(/^r?[1-9]\d{0,8}$/)
    .describe("What it puts back: a version number, or a restore point as r and its revision"),
})

/** A restore point without its files, as the history lists it. */
const ArtifactRestorePointSummarySchema = z.object({
  artifactId: z.string(),
  revision: RevisionSchema.describe(
    "The revision whose content it holds: r and it, such as r12, reads and restores it"
  ),
  version: z.number().int().positive().describe("The version it was taken of"),
  frozen: z
    .boolean()
    .describe(
      "Whether that version was already created, and so frozen, when the point was taken: its content is then that version's"
    ),
  title: z.string(),
  author: PrincipalSchema.describe("Who had last written that content"),
  origin: ArtifactOriginSchema.optional(),
  updatedAt: z.string().describe("When that content was written"),
  reason: RestorePointReasonSchema,
  turnRunId: z.string().optional().describe("With turn: the turn's run"),
  createdAt: z.string().describe("When it was taken"),
})

export const ArtifactRestorePointListResponseSchema = z.object({
  restorePoints: z
    .array(ArtifactRestorePointSummarySchema)
    .describe(`Newest first: an artifact keeps its last ${ARTIFACT_RESTORE_POINTS}`),
})

export const ArtifactHolderSchema = z.object({
  objectTypeId: z.string(),
  primaryId: z.string(),
  propertyId: z.string().describe("The property whose value holds the artifact"),
  title: z
    .string()
    .optional()
    .describe("The object's value of its type's search title, when it has one you read"),
})

export const ArtifactHolderListResponseSchema = z.object({
  holders: z
    .array(ArtifactHolderSchema)
    .describe(`The first ${ARTIFACT_HOLDERS_LIMIT} objects you read that hold the artifact`),
  hasMore: z.boolean().describe("More objects you read hold it"),
})

const ArtifactAccessPrincipalSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("user"), id: z.string().min(1) }),
    z.object({ type: z.literal("group"), id: z.string().min(1) }),
    z.object({ type: z.literal("project") }),
  ])
  .describe("One user, the members of one group, or everyone in the project")

const ArtifactAccessRoleSchema = z
  .enum(["viewer", "editor"])
  .describe("A viewer reads the artifact; an editor may also change it")

const ArtifactAccessEntrySchema = z.object({
  principal: ArtifactAccessPrincipalSchema,
  name: z
    .string()
    .optional()
    .describe("The user's display name, or the group's label, when it has one"),
  role: ArtifactAccessRoleSchema,
  addedBy: PrincipalSchema.describe("Who shared it with them"),
  addedAt: z.string(),
})

export const ArtifactPeopleResponseSchema = z.object({
  people: z
    .array(ArtifactAccessEntrySchema)
    .describe("Whom the artifact is shared with: users first, then groups, then the project"),
})

const ArtifactLinkSchema = z.object({
  id: z.string(),
  artifactId: z.string(),
  owner: PrincipalSchema.describe("The artifact's owner, whose link it is"),
  url: z
    .string()
    .optional()
    .describe(
      "The link to send: whoever holds it reads the artifact's latest version until the link is revoked. Absent once it is revoked"
    ),
  createdAt: z.string(),
  revokedAt: z.string().optional(),
  revokedBy: PrincipalSchema.optional(),
})

export const ArtifactSharingResponseSchema = ArtifactPeopleResponseSchema.extend({
  owner: z
    .object({ principal: PrincipalSchema, name: z.string().optional() })
    .describe("Who owns it, by name where one is known"),
  conversations: z
    .array(z.object({ threadId: z.string(), title: z.string().optional() }))
    .describe("The conversations you read that share the artifact"),
  holders: ArtifactHolderListResponseSchema.describe("The objects you read that hold it"),
  links: z
    .array(ArtifactLinkSchema)
    .describe(
      "The links that let anyone holding one read it, newest first; only whoever may change it sees them"
    ),
})

export const ArtifactLinkParamsSchema = z.object({ linkId: z.string().min(1) })

export const CreateArtifactLinkResponseSchema = z.object({ link: ArtifactLinkSchema })

export const RevokeArtifactLinkResponseSchema = z.object({ link: ArtifactLinkSchema })

const ArtifactSharePrincipalSchema = z
  .union([
    ArtifactAccessPrincipalSchema,
    z.object({ type: z.literal("user"), email: z.string().min(1) }),
  ])
  .describe("One user, by id or by their account's email, one group, or everyone in the project")

export const ShareArtifactBodySchema = z.object({
  entries: z
    .array(z.object({ principal: ArtifactSharePrincipalSchema, role: ArtifactAccessRoleSchema }))
    .min(1)
    .max(ARTIFACT_SHARING_LIMIT)
    .describe("Whom to share it with; sharing with someone again replaces their role"),
})

export const UnshareArtifactQuerySchema = z
  .object({
    type: z.enum(["user", "group", "project"]),
    id: z.string().min(1).optional().describe("The user's or the group's id; none for the project"),
  })
  .strict()

export const UnshareArtifactResponseSchema = z.object({
  removed: z.boolean().describe("false when it was not shared with them"),
})

export const ArtifactThreadListResponseSchema = z.object({
  threads: z
    .array(AgentThreadSchema)
    .describe(
      "The conversations about the artifact, among those you read, most recently updated first"
    ),
})

export const ArtifactChangeResponseSchema = z.object({
  artifact: ArtifactSchema,
  version: ArtifactVersionSchema,
})

export const PublishedArtifactResponseSchema = z.object({
  artifact: ArtifactSchema,
  version: ArtifactVersionSchema,
  warnings: z.array(ArtifactWarningSchema),
  merged: z
    .literal(true)
    .optional()
    .describe(
      "Set when the update was merged with what others wrote since its baseRevision: the version holds more than the files sent"
    ),
})

export const DeleteArtifactResponseSchema = z.object({ deleted: z.literal(true) })

export const ArtifactStateParamsSchema = ArtifactParamsSchema.extend({
  key: z
    .string()
    .min(1)
    .max(ARTIFACT_STATE_LIMITS.maxKeyLength)
    .describe("The key a page keeps the value under, such as filters"),
})

const ArtifactStateEntrySchema = z.object({
  key: z.string(),
  value: z.unknown().describe("The JSON value"),
  updatedAt: z.string(),
})

export const ArtifactStateResponseSchema = z.object({
  entries: z.array(ArtifactStateEntrySchema).describe("By key, in order"),
})

export const SetArtifactStateBodySchema = z.object({
  value: z
    .unknown()
    .refine((value) => value !== undefined, "A value is required.")
    .describe(
      `Any JSON value: at most ${ARTIFACT_STATE_LIMITS.maxValueBytes / 1024} KB written out, within ${ARTIFACT_STATE_LIMITS.maxKeys} keys and ${ARTIFACT_STATE_LIMITS.maxBytes / 1024 / 1024} MB for each reader`
    ),
})

export const SetArtifactStateResponseSchema = ArtifactStateEntrySchema

export const DeleteArtifactStateResponseSchema = z.object({ deleted: z.boolean() })

export const ClearArtifactStateResponseSchema = z.object({
  cleared: z.number().int().describe("How many values were deleted"),
})

export const ArtifactFrameResponseSchema = z.object({
  path: z
    .string()
    .describe(
      "The frame's base path on this API, ending in /; the deck's entry is served under it"
    ),
  expiresAt: z.string().describe("When the frame stops serving; ask for a new one before then"),
})

const CheckedFrameSchema = {
  frame: z
    .string()
    .describe("The path the version's files are served under, ending in /, for an hour at most"),
}

const CheckedThemesSchema = {
  themes: z
    .record(
      z.enum(["light", "dark"]),
      z.object({ dark: z.boolean(), tokens: z.record(z.string(), z.string()) })
    )
    .describe("The themes a reader sees it in, to send its frame; the first is the one to picture"),
}

export const ArtifactCheckResponseSchema = z.object({
  version: z.number().int().positive(),
  revision: z.number().int().positive(),
  check: z.discriminatedUnion("layout", [
    z.object({ layout: z.null().describe("The app draws this kind itself: nothing to check") }),
    z.object({
      layout: z.enum(["deck", "page", "document"]),
      ...CheckedFrameSchema,
      ...CheckedThemesSchema,
      entry: z.string().describe("The page to open under the frame, such as index.html"),
    }),
    z.object({
      layout: z.literal("canvas"),
      ...CheckedFrameSchema,
      ...CheckedThemesSchema,
      boards: z.array(z.object({ id: z.string(), file: z.string(), w: z.number(), h: z.number() })),
      overview: z
        .object({ html: z.string(), width: z.number(), height: z.number() })
        .optional()
        .describe(
          "A page of the whole canvas as it opens, each board its picture, boards/<id>.png"
        ),
    }),
    z.object({
      layout: z.literal("video"),
      ...CheckedFrameSchema,
      durationMs: z.number(),
      scenes: z.array(z.object({ id: z.string(), startMs: z.number(), durationMs: z.number() })),
      files: z
        .array(
          z.union([
            z.object({ path: z.string(), from: z.string() }),
            z.object({ path: z.string(), missing: z.string() }),
          ])
        )
        .describe(
          "Each file it plays: at from, under the frame, a recording as its proxy; or why it cannot be checked"
        ),
    }),
  ]),
})

export const ArtifactErrorResponseSchema = ErrorResponseSchema.extend({
  code: z
    .string()
    .optional()
    .describe(
      "Stable machine-readable failure code: artifact_not_found, artifact_kind_mismatch, artifact_moved, restore_point_not_found, comment_not_found, invalid_artifact, invalid_comment, invalid_share (a user or group it cannot be shared with), invalid_state, name_required (a shared link's guest gives their name before commenting), state_full, comments_full, not_allowed, not_shared (it exists but neither a conversation nor an object you read shares it), read_only (you only read it), link_not_found (no link to an artifact you own has that id), query_not_found, holder_not_found (no one object of the type a designed document names that you read holds it), query_invalid (the ontology no longer admits the query), preview_not_found (the board has no preview yet, or will have none), pdf_not_found (the document is not printed yet: ask for it first), pdf_unavailable (the project has no sandboxes to print in), video_not_found (the video is not rendered yet: ask for it first), video_unavailable (the project has no sandboxes to render in), still_not_found (the scene is not snapshotted yet, or will not be), media_not_found (the part of a media is not derived yet, or will not be), execution_lost (a run token's run ended or moved to another runner), or storage_unavailable."
    ),
  latest: z
    .object({
      version: z.number().int(),
      revision: z.number().int(),
      author: PrincipalSchema,
      frozenBy: PrincipalSchema.optional(),
    })
    .optional()
    .describe(
      "With artifact_moved: the artifact's latest version, its revision, who last wrote it, and who created it once it is frozen"
    ),
})

const ArtifactCommentAnchorSchema = z.object({
  board: z.string().max(200).optional().describe("The id of the canvas's board it is about"),
  element: z
    .string()
    .max(1024)
    .optional()
    .describe("The address of the board's element it is about, such as body>main:0>h1:0"),
  label: z
    .string()
    .max(1000)
    .optional()
    .describe(
      "The element's first words, or the video scene's label: what names it once it is gone; kept to 120 characters"
    ),
  at: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "The video's instant it is about, in milliseconds from its start. Kept only for an instant that plays no scene, between two or past the last: one within a scene is kept as `offset`"
    ),
  scene: z.string().max(200).optional().describe("The id of the video's scene it is about"),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "How far into `scene` its instant is, in milliseconds: it follows the scene in later versions, and stops at its end once it is shorter"
    ),
  point: z
    .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
    .optional()
    .describe(
      "Where its pin is, as fractions of the width and height from the top left: on the board, or on the video's frame at its instant"
    ),
  revision: RevisionSchema.describe("The artifact's revision its author saw"),
})

const ArtifactCommentAuthorSchema = z
  .object({
    type: z.enum(["user", "serviceAccount", "system", "guest"]),
    id: z.string().min(1),
  })
  .describe(
    "Who wrote it: a principal, or a guest, someone without an account who opened a shared link, whose id is their link's session"
  )

export const ArtifactCommentSchema = z.object({
  artifactId: z.string(),
  id: z.string(),
  parentId: z.string().optional().describe("The comment it replies to, for a reply"),
  anchor: ArtifactCommentAnchorSchema,
  body: z.string().describe("Plain text"),
  author: ArtifactCommentAuthorSchema,
  authorName: z
    .string()
    .nullable()
    .describe(
      "Its author's name: a member's profile name or email, the project's for its own code, or the name a guest gave; null for anyone the project cannot name. A guest reading it never gets a member's email"
    ),
  origin: z
    .object({ threadId: z.string(), runId: z.string() })
    .optional()
    .describe("The Agent's run that wrote it for its author, and that run's conversation"),
  createdAt: z.string(),
  editedAt: z.string().optional().describe("When its author last changed its words"),
  resolvedAt: z.string().optional().describe("When someone marked it resolved"),
  resolvedBy: PrincipalSchema.optional().describe("Who marked it resolved"),
})

export const ArtifactCommentListResponseSchema = z.object({
  comments: z.array(ArtifactCommentSchema).describe("Comments and replies, oldest first"),
})

export const ArtifactCommentParamsSchema = ArtifactParamsSchema.extend({
  commentId: z.string().min(1).max(64),
})

export const AddArtifactCommentBodySchema = z.object({
  body: z.string().min(1).max(4_000).describe("Plain text"),
  anchor: ArtifactCommentAnchorSchema.omit({ offset: true })
    .partial()
    .optional()
    .describe(
      "What it is about: a board, an element of the board, a video's instant in its latest version and the scene playing then, or, without, the artifact; at the artifact's revision by default. A reply is about what it replies to."
    ),
  parentId: z.string().min(1).max(64).optional().describe("The comment it replies to"),
})

export const UpdateArtifactCommentBodySchema = AddArtifactCommentBodySchema.pick({ body: true })

export const ResolveArtifactCommentBodySchema = z.object({
  resolved: z.boolean().default(true).describe("False opens it again"),
})

export const DeleteArtifactCommentResponseSchema = z.object({ deleted: z.literal(true) })
