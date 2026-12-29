import {
  type ArtifactAccess,
  type ArtifactContentInput,
  type ArtifactLink,
  type ArtifactMedia,
  type ArtifactMediaPart,
  type ArtifactRecord,
  ArtifactRequestError,
  type ArtifactVersionRecord,
  type FileRef,
  isFileRef,
  type PublishedArtifact,
  type SixbHostView,
} from "@sixb/core"
import {
  AgentExecutionLostError,
  type AgentRunArtifactPublish,
  publishRunArtifact,
} from "@sixb/core/internal/agents"

import {
  createArtifactFrame,
  serializeArtifactQueryResult,
} from "@sixb/core/internal/artifacts/frames"
import {
  artifactHasLink,
  boardPreview,
  boardPreviewStatuses,
  boardPreviews,
  boardsReadLiveData,
  checkArtifactFiles,
  documentPdfKey,
  playTogether,
  prepareArtifactCheck,
  type VideoStill,
  videoPoster,
  videoSceneStills,
} from "@sixb/core/internal/artifacts/publish"
import type {
  ArtifactAccessEntry,
  ArtifactCommentRecord,
  ArtifactFile,
  ArtifactRestorePointRecord,
  PublishedArtifactVersion,
} from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { ZodError } from "zod"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import type { ResolvedSixbApiBrowserPolicy } from "../auth/browser-origin"
import { requestActor, requestAuthState, requireRequestSixb } from "../auth/scope"
import {
  createFileContentResponse,
  fileContentGetResponses,
  fileContentHeadResponses,
} from "../files/content"
import { principalName } from "../live/awareness"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  AddArtifactCommentBodySchema,
  ArtifactBoardPreviewParamsSchema,
  ArtifactBoardPreviewQuerySchema,
  ArtifactChangeResponseSchema,
  ArtifactCheckResponseSchema,
  ArtifactCommentListResponseSchema,
  ArtifactCommentParamsSchema,
  ArtifactCommentSchema,
  ArtifactErrorResponseSchema,
  ArtifactFrameResponseSchema,
  ArtifactHolderListResponseSchema,
  ArtifactLinkParamsSchema,
  ArtifactListQuerySchema,
  ArtifactListResponseSchema,
  ArtifactMediaContentQuerySchema,
  ArtifactMediaQuerySchema,
  ArtifactMediaResponseSchema,
  ArtifactParamsSchema,
  ArtifactPdfDownloadQuerySchema,
  ArtifactPdfQuerySchema,
  ArtifactPdfResponseSchema,
  ArtifactPeopleResponseSchema,
  ArtifactQueryParamsSchema,
  ArtifactResponseSchema,
  ArtifactRestorePointListResponseSchema,
  ArtifactRestorePointParamsSchema,
  ArtifactRestorePointSchema,
  ArtifactSharingResponseSchema,
  ArtifactStateParamsSchema,
  ArtifactStateResponseSchema,
  ArtifactThreadListResponseSchema,
  ArtifactVersionParamsSchema,
  ArtifactVersionSchema,
  ArtifactVideoExportQuerySchema,
  ArtifactVideoExportResponseSchema,
  ArtifactVideoStillParamsSchema,
  ClearArtifactStateResponseSchema,
  CreateArtifactLinkResponseSchema,
  DeleteArtifactCommentResponseSchema,
  DeleteArtifactResponseSchema,
  DeleteArtifactStateResponseSchema,
  FreezeArtifactBodySchema,
  PublishArtifactBodySchema,
  PublishedArtifactResponseSchema,
  ResolveArtifactCommentBodySchema,
  RestoreArtifactBodySchema,
  RevokeArtifactLinkResponseSchema,
  SetArtifactStateBodySchema,
  SetArtifactStateResponseSchema,
  ShareArtifactBodySchema,
  UnshareArtifactQuerySchema,
  UnshareArtifactResponseSchema,
  UpdateArtifactBodySchema,
  UpdateArtifactCommentBodySchema,
} from "../schemas/artifacts"
import { FileContentQuerySchema, ShareGrantQuerySchema } from "../schemas/files"
import { handleRouteError, parseOptionalInt, toIsoString } from "../utils/http"
import { serializeThreads } from "./agents"
import { handleObjectQueryError } from "./objects"
import { setNoStore, shareLinkUrl } from "./share-grants"

type RouteSet = { status?: number | string }

/** A version's file, as an `<img>` loads it too: a shared link's session names its grant. */
const ArtifactFileContentQuerySchema = FileContentQuerySchema.extend(ShareGrantQuerySchema.shape)

// The two below build response bodies; each route parses its whole response once.
function artifactBody(artifact: ArtifactRecord) {
  return {
    id: artifact.id,
    projectId: artifact.projectId,
    kind: artifact.kind,
    title: artifact.title,
    owner: artifact.owner,
    latestVersion: artifact.latestVersion,
    revision: artifact.revision,
    createdAt: toIsoString(artifact.createdAt),
    updatedAt: toIsoString(artifact.updatedAt),
  }
}

function versionBody(version: ArtifactVersionRecord) {
  return {
    artifactId: version.artifactId,
    version: version.version,
    revision: version.revision,
    frozen: version.frozenAt !== undefined,
    title: version.title,
    entry: version.entry,
    files: version.files,
    outline: version.outline,
    references: version.references,
    author: version.author,
    origin: version.origin,
    createdAt: toIsoString(version.createdAt),
    updatedAt: toIsoString(version.updatedAt),
    ...(version.frozenAt ? { frozenAt: toIsoString(version.frozenAt) } : {}),
    ...(version.frozenBy ? { frozenBy: version.frozenBy } : {}),
  }
}

/**
 * Names the authors of these comments, each read once, as the live canvas names who is on it: a
 * guest by the name they gave. A shared link's guest reads them too, and never learns a member's
 * email from them.
 */
function commentAuthors(host: SixbHostView, context: unknown) {
  const email = !requestAuthState(context).sharedSession
  const names = new Map<string, Promise<string | null>>()

  return (comment: ArtifactCommentRecord) => {
    const { author } = comment
    if (author.type === "guest") return Promise.resolve(author.name)

    const key = `${author.type}:${author.id}`
    let name = names.get(key)
    if (!name) {
      name = principalName(host.storage, host.projectId, author, { email })
      names.set(key, name)
    }
    return name
  }
}

async function commentBody(
  comment: ArtifactCommentRecord,
  nameOf: (comment: ArtifactCommentRecord) => Promise<string | null>
) {
  return {
    authorName: await nameOf(comment),
    ...(comment.origin ? { origin: comment.origin } : {}),
    artifactId: comment.artifactId,
    id: comment.id,
    ...(comment.parentId === undefined ? {} : { parentId: comment.parentId }),
    anchor: comment.anchor,
    body: comment.body,
    author: { type: comment.author.type, id: comment.author.id },
    createdAt: toIsoString(comment.createdAt),
    ...(comment.editedAt ? { editedAt: toIsoString(comment.editedAt) } : {}),
    ...(comment.resolvedAt ? { resolvedAt: toIsoString(comment.resolvedAt) } : {}),
    ...(comment.resolvedBy ? { resolvedBy: comment.resolvedBy } : {}),
  }
}

function restorePointSummary(point: ArtifactRestorePointRecord) {
  return {
    artifactId: point.artifactId,
    revision: point.revision,
    version: point.version,
    frozen: point.frozen,
    title: point.title,
    author: point.author,
    origin: point.origin,
    updatedAt: toIsoString(point.updatedAt),
    reason: point.reason,
    ...(point.turnRunId === undefined ? {} : { turnRunId: point.turnRunId }),
    createdAt: toIsoString(point.createdAt),
  }
}

/**
 * A version as one is answered alone, or just written: a canvas's boards say whether their
 * previews are worth waiting for, so a viewer seeded from either asks for them alike.
 */
async function versionResponse(
  host: SixbHostView,
  version: ArtifactVersionRecord,
  options: { readonly previews?: boolean } = {}
) {
  const storage = host.storage.artifacts
  const stored =
    storage && version.outline.kind === "canvas"
      ? await boardPreviewStatuses(storage, version, {
          renders: host.sandboxes !== undefined,
          now: new Date(),
        })
      : undefined

  // A reader shown no pictures sees each board's outline, until they open it.
  const statuses =
    stored && options.previews === false
      ? new Map([...stored.keys()].map((board) => [board, "none" as const]))
      : stored

  return {
    ...versionBody(version),
    ...(statuses ? { boardPreviews: Object.fromEntries(statuses) } : {}),
    // A designed document prints to PDF when asked, in a project that has sandboxes.
    ...(host.sandboxes && documentPdfKey(version) ? { printable: true } : {}),
    // A video renders to MP4 when asked, in a project that has sandboxes.
    ...(host.sandboxes && version.outline.kind === "video" ? { exportable: true } : {}),
  }
}

async function serializeChange(host: SixbHostView, change: PublishedArtifactVersion) {
  return ArtifactChangeResponseSchema.parse({
    artifact: artifactBody(change.artifact),
    version: await versionResponse(host, change.version),
  })
}

async function serializePublished(host: SixbHostView, published: PublishedArtifact) {
  return PublishedArtifactResponseSchema.parse({
    artifact: artifactBody(published.artifact),
    version: await versionResponse(host, published.version),
    warnings: published.warnings,
    ...(published.merged ? { merged: true } : {}),
  })
}

/** The body's file references narrowed to stored-file references; core checks each one. */
function contentInput(body: {
  readonly kind: ArtifactContentInput["kind"]
  readonly title: string
  readonly files: readonly { readonly path: string; readonly file: unknown }[]
}): ArtifactContentInput {
  return { kind: body.kind, title: body.title, files: storedFiles(body.files) }
}

function storedFiles(
  files: readonly { readonly path: string; readonly file: unknown }[]
): ArtifactFile[] {
  return files.map(({ path, file }) => {
    if (!isFileRef(file)) {
      throw new ArtifactRequestError(
        "invalid_artifact",
        `[SixbServer] '${path}' does not have a valid file reference.`
      )
    }
    return { path, file }
  })
}

/**
 * How a request with a run token publishes: into its run's conversation, by a run's rules (see
 * `publishRunArtifact`). `null` for any other caller, who publishes as themselves.
 */
async function runPublisher(host: SixbHostView, context: unknown) {
  const { agentExecution, sixb } = requestAuthState(context)
  if (!agentExecution) return null
  if (agentExecution.kind === "workflow") {
    throw new ArtifactRequestError(
      "not_allowed",
      "[SixbServer] Workflow agent nodes publish no artifacts: they have no conversation."
    )
  }
  // Fenced with the execution the request was admitted under: a run reclaimed since refuses it.
  const { runId, executionToken } = agentExecution
  const run = await host.storage.agents?.runs.getById({ projectId: host.id, id: runId })
  if (!run || !sixb) throw new AgentExecutionLostError(runId)

  const runHost = { projectId: host.id, storage: host.storage, broker: host.broker }
  return (input: AgentRunArtifactPublish) =>
    publishRunArtifact(runHost, { run, executionToken, sdk: sixb }, input)
}

/**
 * The Agent's run a request with a run token comes from, and its conversation: a comment it writes
 * says so. Undefined for anyone else, who writes as themselves.
 */
async function runTokenOrigin(
  host: SixbHostView,
  context: unknown
): Promise<{ readonly threadId: string; readonly runId: string } | undefined> {
  const { agentExecution } = requestAuthState(context)
  // A workflow's node has no conversation: its run token reaches no comment.
  if (!agentExecution || agentExecution.kind === "workflow") return undefined

  const run = await host.storage.agents?.runs.getById({
    projectId: host.id,
    id: agentExecution.runId,
  })
  return run?.threadId ? { threadId: run.threadId, runId: run.id } : undefined
}

function versionParam(value: string): number | "latest" {
  return value === "latest" ? "latest" : Number(value)
}

function notFound(set: RouteSet) {
  set.status = 404
  return { error: "Artifact not found", code: "artifact_not_found" as const }
}

/**
 * Why a read found nothing: 404 when there is no such artifact, 403 `not_shared` when there is one
 * the caller cannot read, so a page can say it is not shared with them.
 */
async function refusal(context: unknown, artifactId: string, set: RouteSet) {
  return refusalFor(await requireRequestSixb(context).artifacts.access(artifactId), set)
}

/** Why a restore point was not found: its artifact is not readable, or keeps no such point. */
async function restorePointRefusal(context: unknown, artifactId: string, set: RouteSet) {
  const access = await requireRequestSixb(context).artifacts.access(artifactId)
  if (access === null || access === "none") return refusalFor(access, set)

  set.status = 404
  return { error: "Restore point not found", code: "restore_point_not_found" as const }
}

/**
 * Whom an artifact is shared with, as the API returns them: a user with their display name and
 * nothing else of their profile, never an email; a group with its label.
 */
function peopleBody(host: SixbHostView, people: readonly ArtifactAccessEntry[]) {
  return Promise.all(
    people.map(async (entry) => {
      const { principal } = entry
      const name =
        principal.type === "user"
          ? await userName(host, principal.id)
          : principal.type === "group"
            ? host.definitions.security.getGroupById(principal.id)?.label
            : undefined
      return { ...entry, ...(name ? { name } : {}), addedAt: toIsoString(entry.addedAt) }
    })
  )
}

async function userName(host: SixbHostView, id: string): Promise<string | undefined> {
  return (await host.storage.auth?.users.getById({ projectId: host.id, id }))?.displayName
}

/** The refusal for what the caller may do with an artifact, once that is known. */
function refusalFor(access: ArtifactAccess | null, set: RouteSet) {
  if (access !== "none") return notFound(set)

  set.status = 403
  return {
    error: "Artifact not shared with you",
    code: "not_shared" as const,
  }
}

/** A link to an artifact as the API returns it: its address while it still opens. */
function linkBody(link: ArtifactLink, browser: ResolvedSixbApiBrowserPolicy) {
  return {
    id: link.id,
    artifactId: link.artifactId,
    owner: link.owner,
    ...(link.revokedAt === undefined ? { url: shareLinkUrl(browser, link.secret) } : {}),
    createdAt: link.createdAt.toISOString(),
    ...(link.revokedAt === undefined ? {} : { revokedAt: link.revokedAt.toISOString() }),
    ...(link.revokedBy === undefined ? {} : { revokedBy: link.revokedBy }),
  }
}

function handleArtifactRouteError(error: unknown, set: RouteSet) {
  if (error instanceof ArtifactRequestError) {
    switch (error.code) {
      case "artifact_not_found":
      case "comment_not_found":
      case "holder_not_found":
      case "query_not_found":
      case "restore_point_not_found":
        set.status = 404
        break
      case "artifact_kind_mismatch":
      case "artifact_moved":
      case "query_invalid":
        set.status = 409
        break
      case "invalid_artifact":
      case "invalid_comment":
      case "invalid_share":
      case "invalid_state":
      case "name_required":
        set.status = 400
        break
      case "comments_full":
      case "state_full":
        set.status = 413
        break
      case "not_allowed":
      case "not_shared":
      case "read_only":
        set.status = 403
        break
      case "pdf_unavailable":
      case "storage_unavailable":
      case "video_unavailable":
        set.status = 501
        break
    }
    return {
      error: error.message,
      code: error.code,
      ...(error.latest ? { latest: error.latest } : {}),
    }
  }
  if (error instanceof AgentExecutionLostError) {
    set.status = 409
    return {
      error: "[SixbServer] The run has ended or moved to another runner, so nothing was published.",
      code: "execution_lost",
    }
  }
  if (error instanceof ZodError) {
    set.status = 400
    return { error: "Invalid artifact request" }
  }
  return handleRouteError(error, set)
}

/** The artifact error body, for a route that declares its responses in OpenAPI. */
function artifactErrorResponse(status: number) {
  return {
    description: `Response for status ${status}`,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/ArtifactErrorResponse" } },
    },
  }
}

const writeRefusals = {
  400: ArtifactErrorResponseSchema,
  403: ArtifactErrorResponseSchema,
  404: ArtifactErrorResponseSchema,
  409: ArtifactErrorResponseSchema,
  501: ArtifactErrorResponseSchema,
}

const createResponses = { 201: PublishedArtifactResponseSchema, ...writeRefusals }

const updateResponses = { 200: PublishedArtifactResponseSchema, ...writeRefusals }

async function artifactFileContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly artifactId: string; readonly version: string }
    readonly query: unknown
    readonly request: Request
    readonly set: RouteSet
  },
  options: { readonly head?: boolean } = {}
) {
  try {
    const query = FileContentQuerySchema.parse(context.query)
    const version = await requireRequestSixb(context).artifacts.getVersion(
      context.params.artifactId,
      versionParam(context.params.version)
    )
    if (!version) return await refusal(context, context.params.artifactId, context.set)

    const file = version.files.find((candidate) => candidate.path === query.path)
    const response =
      file &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: file.file,
        disposition: query.disposition,
        head: options.head,
        request: context.request,
      }))
    if (!response) {
      context.set.status = 404
      return { error: "File not found" }
    }
    return response
  } catch (error) {
    if (error instanceof ZodError) {
      context.set.status = 400
      return { error: "Invalid file content query" }
    }
    return handleArtifactRouteError(error, context.set)
  }
}

/** A file of a restore point, to whoever reads its artifact. */
async function restorePointFileContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly artifactId: string; readonly revision: string }
    readonly query: unknown
    readonly request: Request
    readonly set: RouteSet
  }
) {
  try {
    const query = FileContentQuerySchema.parse(context.query)
    const { artifactId } = context.params
    const point = await requireRequestSixb(context).artifacts.getRestorePoint(
      artifactId,
      Number(context.params.revision)
    )
    if (!point) return await restorePointRefusal(context, artifactId, context.set)

    const file = point.files.find((candidate) => candidate.path === query.path)
    const response =
      file &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: file.file,
        disposition: query.disposition,
        request: context.request,
      }))
    if (!response) {
      context.set.status = 404
      return { error: "File not found" }
    }
    return response
  } catch (error) {
    if (error instanceof ZodError) {
      context.set.status = 400
      return { error: "Invalid file content query" }
    }
    return handleArtifactRouteError(error, context.set)
  }
}

/**
 * A board's preview, to whoever reads its version: reading the version as the caller is the
 * check. Its render key names what the board shows, so a frozen version's preview never changes.
 */
async function artifactBoardPreviewResponse(
  host: SixbHostView,
  context: {
    readonly params: {
      readonly artifactId: string
      readonly version: string
      readonly board: string
    }
    readonly query: unknown
    readonly request: Request
    readonly set: RouteSet & { headers: Record<string, string | number> }
  }
) {
  try {
    const query = ArtifactBoardPreviewQuerySchema.parse(context.query)
    const { artifactId, board } = context.params
    const number = versionParam(context.params.version)

    const version = await requireRequestSixb(context).artifacts.getVersion(artifactId, number)
    if (!version) return await refusal(context, artifactId, context.set)
    if (!seesBoardPreviews(context, version)) {
      context.set.status = 404
      context.set.headers["cache-control"] = "no-store"
      return { error: "Board preview not found", code: "preview_not_found" as const }
    }

    // A picture of a revision the version moved past, or of what the board showed before, is not
    // this one's.
    const current =
      query.key !== undefined
        ? boardRenderKey(version, board) === query.key
        : query.revision === undefined || query.revision === version.revision

    // The reader's mode, unless the canvas pins another.
    const themes = version.outline.kind === "canvas" ? (version.outline.themes ?? []) : []
    const theme = query.theme && themes.includes(query.theme) ? query.theme : themes[0]

    const storage = host.storage.artifacts
    const preview =
      storage && theme && current
        ? boardPreview(
            (await boardPreviews(storage, version)).get(board),
            theme,
            query.size ?? "full"
          )
        : undefined
    const response =
      preview &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: preview.file,
        request: context.request,
      }))
    if (!response) {
      context.set.status = 404
      // It may be rendered in a moment: nothing may keep this answer.
      context.set.headers["cache-control"] = "no-store"
      return { error: "Board preview not found", code: "preview_not_found" as const }
    }

    // A frozen version never changes, nor its boards' pictures, and neither does a revision; an
    // open version asked for without one does at each write.
    response.headers.set(
      "cache-control",
      (number !== "latest" && version.frozenAt) ||
        query.revision !== undefined ||
        query.key !== undefined
        ? "private, max-age=31536000, immutable"
        : "private, no-cache"
    )
    return response
  } catch (error) {
    return handleArtifactRouteError(error, context.set)
  }
}

/** A designed document's PDF as a download, once printed; 404 `pdf_not_found` until then. */
async function artifactPdfResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly artifactId: string; readonly version: string }
    readonly query: { readonly key?: string | undefined }
    readonly request: Request
    readonly set: RouteSet & { headers: Record<string, string | number> }
  }
) {
  try {
    const { artifactId } = context.params
    const number = versionParam(context.params.version)
    const sixb = requireRequestSixb(context)
    const version = await sixb.artifacts.getVersion(artifactId, number)
    if (!version) return await refusal(context, artifactId, context.set)

    // As the caller reads it: a document that shows live data prints their values, which the key
    // its POST answered with names.
    const pdf = await sixb.artifacts.pdf(artifactId, {
      version: number,
      print: false,
      ...(context.query.key ? { key: context.query.key } : {}),
    })
    const response =
      pdf?.status === "ready" &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: pdf.file,
        request: context.request,
        disposition: "attachment",
      }))
    if (!response) {
      context.set.status = 404
      context.set.headers["cache-control"] = "no-store"
      return { error: "PDF not found", code: "pdf_not_found" as const }
    }
    // What a version prints changes as its content does: a frozen one's never.
    response.headers.set(
      "cache-control",
      number !== "latest" && version.frozenAt
        ? "private, max-age=31536000, immutable"
        : "private, no-cache"
    )
    return response
  } catch (error) {
    return handleArtifactRouteError(error, context.set)
  }
}

/** A video's MP4 as a download, once rendered; 404 `video_not_found` until then. */
async function artifactVideoResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly artifactId: string; readonly version: string }
    readonly request: Request
    readonly set: RouteSet & { headers: Record<string, string | number> }
  }
) {
  try {
    const { artifactId } = context.params
    const number = versionParam(context.params.version)
    const sixb = requireRequestSixb(context)
    const version = await sixb.artifacts.getVersion(artifactId, number)
    if (!version) return await refusal(context, artifactId, context.set)

    // As the caller reads it: what its addresses resolve to is theirs.
    const video = await sixb.artifacts.video(artifactId, { version: number, render: false })
    const response =
      video?.status === "ready" &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: video.file,
        request: context.request,
        disposition: "attachment",
      }))
    if (!response) {
      context.set.status = 404
      context.set.headers["cache-control"] = "no-store"
      return { error: "Video not found", code: "video_not_found" as const }
    }
    // What its files resolve to may change, as another artifact it plays does: it is revalidated.
    response.headers.set("cache-control", "private, no-cache")
    return response
  } catch (error) {
    return handleArtifactRouteError(error, context.set)
  }
}

/**
 * A still of a video, once snapshotted: a scene's chapter's middle, or, without `scene`, its poster; 404
 * `still_not_found` until then.
 */
async function artifactVideoStillResponse(
  host: SixbHostView,
  context: {
    readonly params: {
      readonly artifactId: string
      readonly version: string
      readonly scene?: string
    }
    readonly request: Request
    readonly set: RouteSet & { headers: Record<string, string | number> }
  }
) {
  try {
    const { artifactId, scene: id } = context.params
    const number = versionParam(context.params.version)
    const version = await requireRequestSixb(context).artifacts.getVersion(artifactId, number)
    if (!version) return await refusal(context, artifactId, context.set)

    const { outline } = version
    let wanted: Pick<VideoStill, "key" | "scene"> | undefined
    if (outline.kind === "video" && id === undefined) wanted = videoPoster(outline)
    if (outline.kind === "video" && id !== undefined) {
      wanted = videoSceneStills(outline).find((still) => still.scene === id)
    }
    const storage = host.storage.artifacts
    const [still] =
      wanted && storage && seesVideoStill(context, version, wanted.scene)
        ? await storage.listVideoRenders({ projectId: host.id, keys: [wanted.key] })
        : []
    const response =
      still &&
      !("failure" in still) &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: still.file,
        request: context.request,
      }))
    if (!response) {
      context.set.status = 404
      // It may be snapshotted in a moment: nothing may keep this answer.
      context.set.headers["cache-control"] = "no-store"
      return { error: "Still not found", code: "still_not_found" as const }
    }

    // A frozen version never changes, nor its scenes' stills; an open one does at each write.
    response.headers.set(
      "cache-control",
      number !== "latest" && version.frozenAt
        ? "private, max-age=31536000, immutable"
        : "private, no-cache"
    )
    return response
  } catch (error) {
    return handleArtifactRouteError(error, context.set)
  }
}

/**
 * What is derived of a media, as clients read it: each part's file as the URL that serves it,
 * which names the original's bytes, so what it serves never changes.
 */
function mediaBody(artifactId: string, media: ArtifactMedia) {
  const url = (part: string) => {
    const query = new URLSearchParams({
      path: media.path,
      part,
      v: media.file.digest.replace(/^sha256:/, "").slice(0, 16),
    })
    return `/api/artifacts/${encodeURIComponent(artifactId)}/versions/${media.version}/media/content?${query}`
  }
  const served = <T extends { readonly file: FileRef }>(
    part: string,
    value: ArtifactMediaPart<T>
  ) => {
    if (value.status !== "ready") return value
    const { file, ...rest } = value
    return {
      ...rest,
      url: url(part),
      mediaType: file.mediaType ?? "application/octet-stream",
      sizeBytes: file.sizeBytes,
    }
  }
  const { parts } = media
  return {
    path: media.path,
    version: media.version,
    parts: {
      probe: parts.probe,
      proxy: served("proxy", parts.proxy),
      poster: served("poster", parts.poster),
      filmstrip: served("filmstrip", parts.filmstrip),
      waveform: served("waveform", parts.waveform),
      cuts: parts.cuts,
      transcript: served("transcript", parts.transcript),
    },
  }
}

/**
 * A part of a media as a file, to whoever reads its version: reading what is derived of it as the
 * caller is the check. 404 `media_not_found` until it is derived, and when it will not be.
 */
async function artifactMediaContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly artifactId: string; readonly version: string }
    readonly query: unknown
    readonly request: Request
    readonly set: RouteSet & { headers: Record<string, string | number> }
  },
  options: { readonly head?: boolean } = {}
) {
  try {
    const query = ArtifactMediaContentQuerySchema.parse(context.query)
    const { artifactId } = context.params
    const media = await requireRequestSixb(context).artifacts.media(artifactId, {
      version: versionParam(context.params.version),
      path: query.path,
      derive: false,
    })
    if (!media) return await refusal(context, artifactId, context.set)

    const part = media.parts[query.part]
    const response =
      part.status === "ready" &&
      (await createFileContentResponse({
        blobStorage: host.blobStorage,
        fileRef: part.file,
        disposition: "inline",
        head: options.head,
        request: context.request,
      }))
    if (!response) {
      context.set.status = 404
      // It may be derived in a moment: nothing may keep this answer.
      context.set.headers["cache-control"] = "no-store"
      return { error: "Media not found", code: "media_not_found" as const }
    }

    // Asked for by the original's bytes it is derived of, it never changes; an open version's
    // file may otherwise be replaced at its path.
    const digest = media.file.digest.replace(/^sha256:/, "")
    response.headers.set(
      "cache-control",
      query.v !== undefined && digest.startsWith(query.v) && query.v.length >= 16
        ? "private, max-age=31536000, immutable"
        : "private, no-cache"
    )
    return response
  } catch (error) {
    return handleArtifactRouteError(error, context.set)
  }
}

/** Whether the caller is a guest of a link to the artifact, which shows only its latest version. */
function readsLatestOnly(context: unknown, artifactId: string): boolean {
  const grants = requestAuthState(context).sharedSession?.access.grants ?? []
  return grants.some((grant) => grant.kind === "artifact.read" && grant.artifactId === artifactId)
}

/**
 * Whether the caller sees the pictures of a version's boards. A version that holds queries has its
 * boards pictured with its author's answers, which a shared link's guest, whose link grants its
 * objects alone, must not see: their boards show their outlines, and an opened board runs its
 * queries with the guest's own rights.
 */
function seesBoardPreviews(context: unknown, version: ArtifactVersionRecord): boolean {
  return !requestAuthState(context).sharedSession || !boardsReadLiveData(version)
}

/**
 * A still shows what the scenes on screen play from other artifacts as the version's publisher
 * reads it: a guest of a shared link sees one only when neither its root, its scene, nor a scene
 * on screen with it, as one fades into the next, plays any.
 */
function seesVideoStill(context: unknown, version: ArtifactVersionRecord, scene: string): boolean {
  if (!requestAuthState(context).sharedSession) return true
  if (version.outline.kind !== "video") return false

  const shown = version.outline.scenes.find((each) => each.id === scene)
  const onScreen = new Set([
    "",
    ...version.outline.scenes
      .filter((each) => shown && playTogether(shown, each))
      .map((each) => each.id),
  ])
  return !version.references.some((reference) => onScreen.has(reference.at))
}

/** The render key a canvas version's outline gives one of its boards. */
function boardRenderKey(
  version: { readonly outline: ArtifactVersionRecord["outline"] },
  board: string
): string | undefined {
  if (version.outline.kind !== "canvas") return undefined
  const item = version.outline.items.find(
    (candidate) => candidate.type === "board" && candidate.id === board
  )
  return item?.type === "board" ? item.renderKey : undefined
}

export function registerArtifactRoutes(
  app: Elysia,
  host: SixbHostView,
  browser: ResolvedSixbApiBrowserPolicy
) {
  return app
    .get(
      "/api/artifacts",
      async (context) => {
        try {
          const query = ArtifactListQuerySchema.parse(context.query)
          const limit = parseOptionalInt(query.limit)
          const offset = parseOptionalInt(query.offset)
          const result = await requireRequestSixb(context).artifacts.list({
            ...(query.thread === undefined ? {} : { threadId: query.thread }),
            ...(query.sharedWithMe === "true" ? { sharedWithMe: true } : {}),
            ...(query.kind === undefined ? {} : { kind: query.kind }),
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
          })
          return ArtifactListResponseSchema.parse({
            artifacts: result.artifacts.map(artifactBody),
            hasMore: result.hasMore,
            total: result.total,
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        query: ArtifactListQuerySchema,
        response: {
          200: ArtifactListResponseSchema,
          400: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "List artifacts",
          description:
            "The caller's artifacts, most recently updated first. With thread, every artifact the conversation shares, for whoever reads it. With sharedWithMe=true, the artifacts others shared with the caller directly.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "listArtifacts",
          security: accessTokenSecurityRequirement("listArtifacts"),
        },
      }
    )
    .post(
      "/api/artifacts",
      async (context) => {
        try {
          const body = PublishArtifactBodySchema.parse(context.body)
          const publishAsRun = await runPublisher(host, context)
          const published = publishAsRun
            ? await publishAsRun(contentInput(body))
            : await requireRequestSixb(context).artifacts.create(contentInput(body))
          context.set.status = 201
          return await serializePublished(host, published)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        body: PublishArtifactBodySchema,
        response: createResponses,
        detail: {
          summary: "Create an artifact",
          description:
            "Creates an artifact owned by the caller, with its first version. Store each file with POST /api/files first. With a run token, it is created in the run's conversation, owned by the conversation's owner and authored by the run's requester.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "createArtifact",
          security: accessTokenSecurityRequirement("createArtifact"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId",
      async (context) => {
        try {
          const { artifactId } = context.params
          // What the caller may do is decided once; the reads after it need no second decision.
          const access = await requireRequestSixb(context).artifacts.access(artifactId)
          const storage = host.storage.artifacts
          if (!storage || access === null || access === "none") {
            return refusalFor(access, context.set)
          }

          const at = { projectId: host.id, id: artifactId }
          const [artifact, versions, linked] = await Promise.all([
            storage.get(at),
            storage.listVersions({ projectId: host.id, artifactId }),
            // Told to whoever may change it: what they write reaches the link's guests too.
            access !== "read" && artifactHasLink(host.storage, host.id, artifactId),
          ])
          // Deleted since the decision.
          if (!artifact) return notFound(context.set)

          // A guest of a link to the artifact sees only its latest version.
          const latestOnly = readsLatestOnly(context, artifactId)
          const shown = latestOnly
            ? versions.versions.filter((version) => version.version === artifact.latestVersion)
            : versions.versions
          return ArtifactResponseSchema.parse({
            artifact: artifactBody(artifact),
            versions: shown.map(versionBody),
            access,
            ...(linked ? { linked: true } : {}),
            ...(latestOnly ? { latestOnly: true } : {}),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Get an artifact and its versions",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "getArtifact",
          security: accessTokenSecurityRequirement("getArtifact"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/holders",
      async (context) => {
        try {
          const { artifactId } = context.params
          const holders = await requireRequestSixb(context).artifacts.holders(artifactId)
          if (!holders) return await refusal(context, artifactId, context.set)

          return ArtifactHolderListResponseSchema.parse(holders)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactHolderListResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "List the objects that hold an artifact",
          description:
            "The objects whose property holds the artifact, among those you read with that property, in a stable order. Whoever reads such an object reads the artifact.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "listArtifactHolders",
          security: accessTokenSecurityRequirement("listArtifactHolders"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/sharing",
      async (context) => {
        try {
          const { artifactId } = context.params
          const sharing = await requireRequestSixb(context).artifacts.sharing(artifactId)
          if (!sharing) return await refusal(context, artifactId, context.set)

          const ownerName =
            sharing.owner.type === "user" ? await userName(host, sharing.owner.id) : undefined
          return ArtifactSharingResponseSchema.parse({
            ...sharing,
            owner: { principal: sharing.owner, ...(ownerName ? { name: ownerName } : {}) },
            people: await peopleBody(host, sharing.people),
            links: sharing.links.map((link) => linkBody(link, browser)),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactSharingResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Get whom an artifact is shared with",
          description:
            "Whom its owner shared the artifact with directly, and the conversations and objects you read that also reach it. Whoever reads the artifact may ask.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "getArtifactSharing",
          security: accessTokenSecurityRequirement("getArtifactSharing"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/sharing/people",
      async (context) => {
        try {
          const { entries } = ShareArtifactBodySchema.parse(context.body)
          const people = await requireRequestSixb(context).artifacts.share(
            context.params.artifactId,
            entries
          )
          return ArtifactPeopleResponseSchema.parse({ people: await peopleBody(host, people) })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        body: ShareArtifactBodySchema,
        response: {
          200: ArtifactPeopleResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Share an artifact",
          description:
            "Shares the artifact with users, groups, or everyone in the project, each as a viewer or an editor. Sharing with someone again replaces their role. Only its owner can.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "shareArtifact",
          security: accessTokenSecurityRequirement("shareArtifact"),
        },
      }
    )
    .delete(
      "/api/artifacts/:artifactId/sharing/people",
      async (context) => {
        try {
          const query = UnshareArtifactQuerySchema.parse(context.query)
          const removed = await requireRequestSixb(context).artifacts.unshare(
            context.params.artifactId,
            query.type === "project"
              ? { type: "project" }
              : { type: query.type, id: query.id ?? "" }
          )
          return UnshareArtifactResponseSchema.parse({ removed })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        query: UnshareArtifactQuerySchema,
        response: {
          200: UnshareArtifactResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Stop sharing an artifact",
          description:
            "Stops sharing the artifact with a user, a group, or the project; it applies at their next request. Only its owner can.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "unshareArtifact",
          security: accessTokenSecurityRequirement("unshareArtifact"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/links",
      async (context) => {
        setNoStore(context.set)
        try {
          const created = await requireRequestSixb(context).artifacts.links.create(
            context.params.artifactId
          )
          context.set.status = 201
          return CreateArtifactLinkResponseSchema.parse({ link: linkBody(created, browser) })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          201: CreateArtifactLinkResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Create a link to an artifact",
          description:
            "Creates a link that lets anyone holding it read the artifact's latest version, and follow it as it changes, until the link is revoked or the artifact's owner leaves the project. Only its owner can; whoever may change the artifact can copy the link again from its sharing.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "createArtifactLink",
          security: accessTokenSecurityRequirement("createArtifactLink"),
        },
      }
    )
    .post(
      "/api/artifacts/links/:linkId/revoke",
      async (context) => {
        try {
          const link = await requireRequestSixb(context).artifacts.links.revoke(
            context.params.linkId
          )
          if (!link) {
            context.set.status = 404
            return { error: "[SixbServer] Artifact link not found.", code: "link_not_found" }
          }
          return RevokeArtifactLinkResponseSchema.parse({ link: linkBody(link, browser) })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactLinkParamsSchema,
        response: {
          200: RevokeArtifactLinkResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Revoke a link to an artifact",
          description:
            "Revokes the link: whoever opened it reads nothing more from their next request on, and their live connection closes within seconds. Revoking it again returns its first revocation. Only the artifact's owner can; for anyone else it is not found.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "revokeArtifactLink",
          security: accessTokenSecurityRequirement("revokeArtifactLink"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/threads",
      async (context) => {
        try {
          const { artifactId } = context.params
          const sixb = requireRequestSixb(context)
          const threads = await sixb.agent.threads.listForArtifact(artifactId)
          if (!threads) return await refusal(context, artifactId, context.set)

          return ArtifactThreadListResponseSchema.parse({
            threads: await serializeThreads(host, threads, requestActor(sixb)),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactThreadListResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "List the conversations about an artifact",
          description:
            "The Agent conversations about the artifact, among those you own or take part in, most recently updated first: each one the Agent wrote it from, the fork it was copied for, and each one a message brought it to as context. A conversation you do not read is left out, though it is about the artifact.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "listArtifactThreads",
        },
      }
    )
    .delete(
      "/api/artifacts/:artifactId",
      async (context) => {
        try {
          const artifacts = requireRequestSixb(context).artifacts
          const { artifactId } = context.params
          if (await artifacts.delete(artifactId)) {
            return DeleteArtifactResponseSchema.parse({ deleted: true })
          }

          // Only its owner deletes it, from every conversation that shares it.
          const access = await artifacts.access(artifactId)
          if (access === "update" || access === "read") {
            context.set.status = 403
            return {
              error: "Only the artifact's owner can delete it",
              code: "not_allowed" as const,
            }
          }
          return await refusal(context, artifactId, context.set)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: DeleteArtifactResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Delete an artifact",
          description:
            "Deletes the artifact with every version, from every conversation that shares it. Only its owner can.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "deleteArtifact",
          security: accessTokenSecurityRequirement("deleteArtifact"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/state",
      async (context) => {
        try {
          const entries = await requireRequestSixb(context)
            .artifacts.state(context.params.artifactId)
            .entries()
          return ArtifactStateResponseSchema.parse({
            entries: entries.map((entry) => ({
              ...entry,
              updatedAt: toIsoString(entry.updatedAt),
            })),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactStateResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Read what a page keeps",
          description:
            "Every value the artifact keeps for the caller as its reader, as a page keeps it with sixb.state, across its versions.",
          tags: [OPENAPI_TAGS.artifactState.name],
          operationId: "getArtifactState",
          security: accessTokenSecurityRequirement("getArtifactState"),
        },
      }
    )
    .put(
      "/api/artifacts/:artifactId/state/:key",
      async (context) => {
        try {
          const body = SetArtifactStateBodySchema.parse(context.body)
          const entry = await requireRequestSixb(context)
            .artifacts.state(context.params.artifactId)
            .set(context.params.key, body.value)
          return SetArtifactStateResponseSchema.parse({
            ...entry,
            updatedAt: toIsoString(entry.updatedAt),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactStateParamsSchema,
        body: SetArtifactStateBodySchema,
        response: {
          200: SetArtifactStateResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          413: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Keep a value for a page",
          description:
            "Keeps a JSON value under the key for the caller, replacing one there. Refused with 413 state_full past the limits.",
          tags: [OPENAPI_TAGS.artifactState.name],
          operationId: "setArtifactState",
          security: accessTokenSecurityRequirement("setArtifactState"),
        },
      }
    )
    .delete(
      "/api/artifacts/:artifactId/state/:key",
      async (context) => {
        try {
          const deleted = await requireRequestSixb(context)
            .artifacts.state(context.params.artifactId)
            .delete(context.params.key)
          return DeleteArtifactStateResponseSchema.parse({ deleted })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactStateParamsSchema,
        response: {
          200: DeleteArtifactStateResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Delete a value a page keeps",
          tags: [OPENAPI_TAGS.artifactState.name],
          operationId: "deleteArtifactStateValue",
          security: accessTokenSecurityRequirement("deleteArtifactStateValue"),
        },
      }
    )
    .delete(
      "/api/artifacts/:artifactId/state",
      async (context) => {
        try {
          const cleared = await requireRequestSixb(context)
            .artifacts.state(context.params.artifactId)
            .clear()
          return ClearArtifactStateResponseSchema.parse({ cleared })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ClearArtifactStateResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Reset what a page keeps",
          description: "Deletes every value the artifact keeps for the caller.",
          tags: [OPENAPI_TAGS.artifactState.name],
          operationId: "clearArtifactState",
          security: accessTokenSecurityRequirement("clearArtifactState"),
        },
      }
    )
    .put(
      "/api/artifacts/:artifactId/content",
      async (context) => {
        try {
          const body = UpdateArtifactBodySchema.parse(context.body)
          const { artifactId } = context.params
          // A merge reads these before the version is checked, so they are checked first.
          const baseFiles = body.baseFiles && storedFiles(body.baseFiles)
          if (baseFiles) await checkArtifactFiles(host.blobStorage, body.kind, baseFiles)

          const content = {
            ...contentInput(body),
            ...(body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }),
            ...(baseFiles ? { baseFiles } : {}),
          }
          const publishAsRun = await runPublisher(host, context)
          const published = publishAsRun
            ? await publishAsRun({ ...content, artifactId })
            : await requireRequestSixb(context).artifacts.update(artifactId, content)
          return await serializePublished(host, published)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        body: UpdateArtifactBodySchema,
        response: updateResponses,
        detail: {
          summary: "Update an artifact",
          description:
            "Writes the artifact's latest version: its content is replaced while the version is open, and the next version opens when it is frozen. Either way the revision grows. The kind must be the artifact's. With baseRevision, it is refused with 409 artifact_moved when the artifact changed since; a document, a canvas or a video is merged instead when that revision's files are known, as with baseFiles. With a run token, only an artifact the run's conversation shares, its requester owns, or an object its requester edits holds; it is shared in that conversation, and the turn's first write to it keeps a restore point. A run that lost its execution gets 409 execution_lost.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "updateArtifact",
          security: accessTokenSecurityRequirement("updateArtifact"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/freeze",
      async (context) => {
        try {
          const body = FreezeArtifactBodySchema.parse(context.body ?? {})
          const frozen = await requireRequestSixb(context).artifacts.freeze(
            context.params.artifactId,
            body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }
          )
          return await serializeChange(host, frozen)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        body: FreezeArtifactBodySchema,
        response: {
          200: ArtifactChangeResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          409: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Create a version",
          description:
            "Freezes the artifact's open latest version: it never changes again, and the next write opens the next version. A latest version already frozen is returned as it is. Whoever may update the artifact may create a version. With baseRevision, it is refused with 409 artifact_moved when the open version changed since.",
          tags: [OPENAPI_TAGS.artifacts.name],
          operationId: "freezeArtifactVersion",
          security: accessTokenSecurityRequirement("freezeArtifactVersion"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/comments",
      async (context) => {
        try {
          const { artifactId } = context.params
          const comments = await requireRequestSixb(context).artifacts.comments.list(artifactId)
          if (!comments) return await refusal(context, artifactId, context.set)

          const nameOf = commentAuthors(host, context)
          return ArtifactCommentListResponseSchema.parse({
            comments: await Promise.all(comments.map((comment) => commentBody(comment, nameOf))),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactCommentListResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "List an artifact's comments",
          description:
            "Every comment and reply, oldest first, resolved ones included. Whoever reads the artifact reads them; a shared link's guest reads only the threads started by a guest of the same link, with every reply in them.",
          tags: [OPENAPI_TAGS.artifactComments.name],
          operationId: "listArtifactComments",
          security: accessTokenSecurityRequirement("listArtifactComments"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/comments",
      async (context) => {
        try {
          const body = AddArtifactCommentBodySchema.parse(context.body)
          const origin = await runTokenOrigin(host, context)
          const comment = await requireRequestSixb(context).artifacts.comments.create(
            context.params.artifactId,
            {
              body: body.body,
              ...(body.anchor ? { anchor: body.anchor } : {}),
              ...(body.parentId ? { parentId: body.parentId } : {}),
              ...(origin ? { origin } : {}),
            }
          )
          context.set.status = 201
          return ArtifactCommentSchema.parse(
            await commentBody(comment, commentAuthors(host, context))
          )
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        body: AddArtifactCommentBodySchema,
        response: {
          201: ArtifactCommentSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          413: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Comment on an artifact",
          description:
            "Adds a comment, or a reply with parentId, as the caller. Whoever reads the artifact may, a shared link's guest included, under the name they gave its session (400 name_required until they give one), and replies only in a thread they read (404 comment_not_found otherwise). A canvas's comment can be about one of its boards, or an element of a board by its address. Readers of the thread receive artifact.commented.",
          tags: [OPENAPI_TAGS.artifactComments.name],
          operationId: "addArtifactComment",
          security: accessTokenSecurityRequirement("addArtifactComment"),
        },
      }
    )
    .patch(
      "/api/artifacts/:artifactId/comments/:commentId",
      async (context) => {
        try {
          const body = UpdateArtifactCommentBodySchema.parse(context.body)
          const comment = await requireRequestSixb(context).artifacts.comments.update(
            context.params.artifactId,
            context.params.commentId,
            body
          )
          return ArtifactCommentSchema.parse(
            await commentBody(comment, commentAuthors(host, context))
          )
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactCommentParamsSchema,
        body: UpdateArtifactCommentBodySchema,
        response: {
          200: ArtifactCommentSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Update an artifact's comment",
          description:
            "Replaces the comment's words. Only the member who wrote it may: anyone else, whoever may update the artifact included, is refused with 403 not_allowed, as is every guest. A comment the Agent wrote is not edited.",
          tags: [OPENAPI_TAGS.artifactComments.name],
          operationId: "updateArtifactComment",
          security: accessTokenSecurityRequirement("updateArtifactComment"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/comments/:commentId/resolve",
      async (context) => {
        try {
          const body = ResolveArtifactCommentBodySchema.parse(context.body ?? {})
          const { artifactId, commentId } = context.params
          const { comments } = requireRequestSixb(context).artifacts
          const comment = body.resolved
            ? await comments.resolve(artifactId, commentId)
            : await comments.reopen(artifactId, commentId)
          return ArtifactCommentSchema.parse(
            await commentBody(comment, commentAuthors(host, context))
          )
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactCommentParamsSchema,
        body: ResolveArtifactCommentBodySchema,
        response: {
          200: ArtifactCommentSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Resolve an artifact's comment",
          description:
            "Marks the comment resolved, or, with resolved false, opens it again. Its author, or whoever may update the artifact, may; anyone else is refused with 403 not_allowed. A guest's comment is resolved only by whoever may update the artifact.",
          tags: [OPENAPI_TAGS.artifactComments.name],
          operationId: "resolveArtifactComment",
          security: accessTokenSecurityRequirement("resolveArtifactComment"),
        },
      }
    )
    .delete(
      "/api/artifacts/:artifactId/comments/:commentId",
      async (context) => {
        try {
          await requireRequestSixb(context).artifacts.comments.delete(
            context.params.artifactId,
            context.params.commentId
          )
          return DeleteArtifactCommentResponseSchema.parse({ deleted: true })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactCommentParamsSchema,
        response: {
          200: DeleteArtifactCommentResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Delete an artifact's comment",
          description:
            "Deletes the comment and its replies. Its author, or whoever may update the artifact, may.",
          tags: [OPENAPI_TAGS.artifactComments.name],
          operationId: "deleteArtifactComment",
          security: accessTokenSecurityRequirement("deleteArtifactComment"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/restore-points",
      async (context) => {
        try {
          const { artifactId } = context.params
          const points = await requireRequestSixb(context).artifacts.listRestorePoints(artifactId)
          if (!points) return await refusal(context, artifactId, context.set)

          return ArtifactRestorePointListResponseSchema.parse({
            restorePoints: points.map(restorePointSummary),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactParamsSchema,
        response: {
          200: ArtifactRestorePointListResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "List an artifact's restore points",
          description:
            "What the artifact's latest version held before each Agent turn's first write to it, and before each restore, newest first. They are not versions: restoring one puts its content back in the latest version.",
          tags: [OPENAPI_TAGS.artifactRestorePoints.name],
          operationId: "listArtifactRestorePoints",
          security: accessTokenSecurityRequirement("listArtifactRestorePoints"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/restore-points/:revision",
      async (context) => {
        try {
          const { artifactId, revision } = context.params
          const point = await requireRequestSixb(context).artifacts.getRestorePoint(
            artifactId,
            Number(revision)
          )
          if (!point) return await restorePointRefusal(context, artifactId, context.set)

          return ArtifactRestorePointSchema.parse({
            ...restorePointSummary(point),
            entry: point.entry,
            files: point.files,
            outline: point.outline,
            references: point.references,
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactRestorePointParamsSchema,
        response: {
          200: ArtifactRestorePointSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Get an artifact's restore point",
          description:
            "Its files, outline, and references, as the latest version held them. Read a file's bytes with GET /api/artifacts/{artifactId}/restore-points/{revision}/content.",
          tags: [OPENAPI_TAGS.artifactRestorePoints.name],
          operationId: "getArtifactRestorePoint",
          security: accessTokenSecurityRequirement("getArtifactRestorePoint"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/restore-points/:revision/content",
      async (context) => restorePointFileContentResponse(host, context),
      {
        params: ArtifactRestorePointParamsSchema,
        query: FileContentQuerySchema,
        detail: {
          summary: "Get a file of an artifact's restore point",
          tags: [OPENAPI_TAGS.artifactRestorePoints.name],
          operationId: "getArtifactRestorePointFileContent",
          security: accessTokenSecurityRequirement("getArtifactRestorePointFileContent"),
          responses: fileContentGetResponses({ optionalStorage: true }),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/restore-points/:revision/restore",
      async (context) => {
        try {
          const body = RestoreArtifactBodySchema.parse(context.body ?? {})
          const { artifactId, revision } = context.params
          const restored = await requireRequestSixb(context).artifacts.restore(
            artifactId,
            Number(revision),
            body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }
          )
          return await serializeChange(host, restored)
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactRestorePointParamsSchema,
        body: RestoreArtifactBodySchema,
        response: {
          200: ArtifactChangeResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          409: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Restore an artifact",
          description:
            "Puts a restore point's content back in the latest version, as an update writes it: in place while it is open, as the next version when it is frozen. What it replaces becomes a restore point, so the restore can be undone. Whoever may update the artifact may restore it. With baseRevision, it is refused with 409 artifact_moved when the artifact changed since.",
          tags: [OPENAPI_TAGS.artifactRestorePoints.name],
          operationId: "restoreArtifact",
          security: accessTokenSecurityRequirement("restoreArtifact"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/versions/:version/frame",
      async (context) => {
        try {
          const storage = host.storage.artifacts
          // Reading the version as the caller is the check: whoever may read it may frame it, with
          // the files it embeds from artifacts the caller may read too.
          const artifacts = requireRequestSixb(context).artifacts
          const version = await artifacts.getVersion(
            context.params.artifactId,
            versionParam(context.params.version)
          )
          if (!storage) return notFound(context.set)
          if (!version) return await refusal(context, context.params.artifactId, context.set)
          // Any kind but a deck is refused as `artifact_kind_mismatch`.
          const frame = await createArtifactFrame({
            projectId: host.id,
            storage,
            version,
            read: (id, number) => artifacts.getVersion(id, number),
          })
          return ArtifactFrameResponseSchema.parse({
            path: frame.path,
            expiresAt: frame.expiresAt.toISOString(),
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        response: {
          200: ArtifactFrameResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          409: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Open a version in a frame",
          description:
            "A short-lived path that serves the files of a version that opens in a sandboxed frame, as slides do, at the revision it has now: once the version is written again, the path serves nothing and a new one is needed. It expires within an hour. A kind that does not open in a frame is refused with 409 artifact_kind_mismatch.",
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "createArtifactFrame",
          security: accessTokenSecurityRequirement("createArtifactFrame"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/versions/:version/check",
      async (context) => {
        try {
          const { artifactId } = context.params
          const storage = host.storage.artifacts
          const artifacts = requireRequestSixb(context).artifacts
          const version = await artifacts.getVersion(
            artifactId,
            versionParam(context.params.version)
          )
          if (!storage) return notFound(context.set)
          if (!version) return await refusal(context, artifactId, context.set)

          const check = await prepareArtifactCheck({
            projectId: host.id,
            storage,
            blobStorage: host.blobStorage,
            version,
            read: (id, number) => artifacts.getVersion(id, number),
          })
          return ArtifactCheckResponseSchema.parse({
            version: version.version,
            revision: version.revision,
            check: check.layout === null ? check : { ...check, frame: check.frame.path },
          })
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        response: {
          200: ArtifactCheckResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Prepare a version to be checked",
          description:
            "What a browser opens to see a version as its reader does: the path of its frame, as POST .../frame issues it, and the themes, boards or scenes to look at. `sixb artifacts check` opens it in a headless browser and reports what a reader would find wrong. A kind the app draws itself has nothing to check: its layout is null.",
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "checkArtifactVersion",
          security: accessTokenSecurityRequirement("checkArtifactVersion"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version",
      async (context) => {
        try {
          const version = await requireRequestSixb(context).artifacts.getVersion(
            context.params.artifactId,
            versionParam(context.params.version)
          )
          if (!version) return await refusal(context, context.params.artifactId, context.set)

          return ArtifactVersionSchema.parse(
            await versionResponse(host, version, {
              previews: seesBoardPreviews(context, version),
            })
          )
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        response: {
          200: ArtifactVersionSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Get an artifact version",
          description: 'Its files, outline, and references. Use "latest" for the newest version.',
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "getArtifactVersion",
          security: accessTokenSecurityRequirement("getArtifactVersion"),
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/versions/:version/pdf",
      async (context) => {
        try {
          const { artifactId } = context.params
          const pdf = await requireRequestSixb(context).artifacts.pdf(artifactId, {
            version: versionParam(context.params.version),
            retry: context.query.retry === "true",
            ...(context.query.key ? { key: context.query.key } : {}),
          })
          if (!pdf) return await refusal(context, artifactId, context.set)
          if (pdf.status !== "ready") return pdf
          const { file: _file, ...ready } = pdf
          return ready
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactPdfQuerySchema,
        response: {
          200: ArtifactPdfResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Print a designed document to PDF",
          description:
            "Answers ready once the version is printed, and printing until then, having asked for it: ask again after a few seconds, then get it. Failed with why when it could not be printed; retry=true asks again. A document that shows live data answers with a key: ask again and get it with that key, which names the values the first ask printed. It prints as its stylesheets' @page rule lays it out, in a sandbox of the project. Whoever reads the artifact may ask. 400 invalid_artifact when the version is not a designed document; 501 pdf_unavailable in a project without sandboxes.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "printArtifactPdf",
          security: accessTokenSecurityRequirement("printArtifactPdf"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/pdf",
      async (context) => artifactPdfResponse(host, context),
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactPdfDownloadQuerySchema,
        detail: {
          summary: "Get a designed document's PDF",
          description:
            "The version printed to PDF, with the values its fields read as the caller reads them, as a download named after the title it printed with: for a document that shows live data, those its POST's key names. 404 pdf_not_found until it is printed: ask for it with POST first. A frozen version's PDF never changes, and is cached as such.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactPdf",
          security: accessTokenSecurityRequirement("getArtifactPdf"),
          responses: {
            200: {
              description: "The PDF",
              content: { "application/pdf": { schema: { type: "string", format: "binary" } } },
            },
            304: { description: "The PDF is unchanged; reuse the privately cached one" },
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
          },
        },
      }
    )
    .post(
      "/api/artifacts/:artifactId/versions/:version/video",
      async (context) => {
        try {
          const { artifactId } = context.params
          const video = await requireRequestSixb(context).artifacts.video(artifactId, {
            version: versionParam(context.params.version),
            retry: context.query.retry === "true",
            render: context.query.render !== "false",
          })
          if (!video) return await refusal(context, artifactId, context.set)
          if (video.status !== "ready") return video
          const { file: _file, ...ready } = video
          return ready
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactVideoExportQuerySchema,
        response: {
          200: ArtifactVideoExportResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Render a video to MP4",
          description:
            "Answers ready once the version is rendered, and rendering with how many of its segments are done until then, having asked for it: ask again every few seconds, then get it. It renders scene by scene in sandboxes of the project, about as long as the video for a light one, and keeps each scene's segment, so a version that changes one scene renders only that scene again. Failed with why when it could not be rendered; retry=true asks again; render=false reads where it stands without asking, idle when no one asked for it yet. The artifact: files it plays are those the caller reads. Whoever reads the artifact may ask. 400 invalid_artifact when the version is not a video; 501 video_unavailable in a project without sandboxes.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "exportArtifactVideo",
          security: accessTokenSecurityRequirement("exportArtifactVideo"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/video",
      async (context) => artifactVideoResponse(host, context),
      {
        params: ArtifactVersionParamsSchema,
        detail: {
          summary: "Get a video's MP4",
          description:
            "The version rendered to MP4, H.264 and AAC, its index first, as a download named after the version's title, with the artifact: files it plays as the caller reads them. Ranges are served. 404 video_not_found until it is rendered: ask for it with POST first.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactVideo",
          security: accessTokenSecurityRequirement("getArtifactVideo"),
          responses: {
            200: {
              description: "The MP4",
              content: { "video/mp4": { schema: { type: "string", format: "binary" } } },
            },
            206: {
              description: "A range of the MP4",
              content: { "video/mp4": { schema: { type: "string", format: "binary" } } },
            },
            304: { description: "The MP4 is unchanged; reuse the privately cached one" },
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
            416: { description: "The range asked for is not in the MP4" },
          },
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/scenes/:scene/still",
      async (context) => artifactVideoStillResponse(host, context),
      {
        params: ArtifactVideoStillParamsSchema,
        detail: {
          summary: "Get the still of a video's scene",
          description:
            "A JPEG of the scene at the middle of its chapter, until the next scene starts, at most 1280 pixels wide, which a player shows for its chapter; the first scene's is the video's poster. It shows what the scene plays from other artifacts as the version's publisher reads it, so a shared link's guest gets none of a scene that plays any. A frozen version's still never changes, and is cached as such. 404 still_not_found until it is snapshotted, a few seconds after the video is published, or when it never will be.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactVideoStill",
          security: accessTokenSecurityRequirement("getArtifactVideoStill"),
          responses: {
            200: {
              description: "The still",
              content: { "image/jpeg": { schema: { type: "string", format: "binary" } } },
            },
            304: { description: "The still is unchanged; reuse the privately cached one" },
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
          },
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/poster",
      async (context) => artifactVideoStillResponse(host, context),
      {
        params: ArtifactVersionParamsSchema,
        detail: {
          summary: "Get a video's poster",
          description:
            "A JPEG of the video before it plays, at most 1280 pixels wide: the instant its root's data-poster names, else its first scene's still. Cached and refused as a scene's still is. 404 still_not_found until it is snapshotted.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactVideoPoster",
          security: accessTokenSecurityRequirement("getArtifactVideoPoster"),
          responses: {
            200: {
              description: "The poster",
              content: { "image/jpeg": { schema: { type: "string", format: "binary" } } },
            },
            304: { description: "The poster is unchanged; reuse the privately cached one" },
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
          },
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/boards/:board/preview",
      async (context) => artifactBoardPreviewResponse(host, context),
      {
        params: ArtifactBoardPreviewParamsSchema,
        query: ArtifactBoardPreviewQuerySchema,
        detail: {
          summary: "Get the preview of a canvas's board",
          description:
            "A picture of the board as its version shows it, in the reader's mode: a PNG at its own size, or with size=small a WebP at most 480 pixels wide, which a viewer shows until the board is opened. It shows the data the version's author can see. A frozen version's preview never changes, and is cached as such, as is one asked for at a revision; an open version's otherwise, and \"latest\", are revalidated. 404 preview_not_found until it is rendered, when it never will be, or when revision is not the version's current one: the version says which.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactBoardPreview",
          security: accessTokenSecurityRequirement("getArtifactBoardPreview"),
          responses: {
            200: {
              description: "The board's preview",
              content: {
                "image/png": { schema: { type: "string", format: "binary" } },
                "image/webp": { schema: { type: "string", format: "binary" } },
              },
            },
            304: { description: "The preview is unchanged; reuse the privately cached one" },
            400: artifactErrorResponse(400),
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
            501: artifactErrorResponse(501),
          },
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/queries/:name",
      async (context) => {
        try {
          const { artifactId, version, name } = context.params
          const result = await requireRequestSixb(context).artifacts.query(artifactId, name, {
            version: versionParam(version),
          })
          if (!result) return await refusal(context, artifactId, context.set)

          // Typed by the ArtifactQueryResponse component, as the query route types its rows.
          return serializeArtifactQueryResult(result)
        } catch (error) {
          // What the query itself runs into answers as the objects API answers it.
          return error instanceof ArtifactRequestError || error instanceof ZodError
            ? handleArtifactRouteError(error, context.set)
            : handleObjectQueryError(error, context.set)
        }
      },
      {
        params: ArtifactQueryParamsSchema,
        detail: {
          summary: "Run an artifact's query",
          description:
            'Runs the version\'s queries/<name>.json as the caller, with their rights: a type they cannot view is refused with 403, and a marked property they are not cleared for is left out of each row. Rows are serialized as POST /api/objects/query returns them, beside the schema of what they hold as the caller may view it. Use "latest" for the newest version. A query the ontology no longer admits is refused with 409 query_invalid. A designed document\'s "holder" is the object that holds it, of the type it names, with the links its fields read through: 404 holder_not_found when no one such object the caller reads holds it.',
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "getArtifactQuery",
          security: accessTokenSecurityRequirement("getArtifactQuery"),
          // Declared in OpenAPI, not zod, as the query route declares its own: the rows take the
          // ObjectQueryObject component, so they are typed as that route's rows.
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ArtifactQueryResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } },
              },
            },
            403: artifactErrorResponse(403),
            404: artifactErrorResponse(404),
            409: artifactErrorResponse(409),
            501: artifactErrorResponse(501),
          },
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/content",
      async (context) => artifactFileContentResponse(host, context),
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactFileContentQuerySchema,
        detail: {
          summary: "Get a file of an artifact version",
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "getArtifactFileContent",
          security: accessTokenSecurityRequirement("getArtifactFileContent"),
          responses: fileContentGetResponses({ optionalStorage: true }),
        },
      }
    )
    .head(
      "/api/artifacts/:artifactId/versions/:version/content",
      async (context) => artifactFileContentResponse(host, context, { head: true }),
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactFileContentQuerySchema,
        detail: {
          summary: "Head a file of an artifact version",
          tags: [OPENAPI_TAGS.artifactVersions.name],
          operationId: "headArtifactFileContent",
          security: accessTokenSecurityRequirement("headArtifactFileContent"),
          responses: fileContentHeadResponses({ optionalStorage: true }),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/media",
      async (context) => {
        try {
          const { artifactId } = context.params
          const media = await requireRequestSixb(context).artifacts.media(artifactId, {
            version: versionParam(context.params.version),
            path: context.query.path,
            retry: context.query.retry === "true",
          })
          if (!media) return await refusal(context, artifactId, context.set)

          // Pending parts are derived in a moment: nothing may keep this answer for long.
          context.set.headers["cache-control"] = "private, no-cache"
          return ArtifactMediaResponseSchema.parse(mediaBody(artifactId, media))
        } catch (error) {
          return handleArtifactRouteError(error, context.set)
        }
      },
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactMediaQuerySchema,
        response: {
          200: ArtifactMediaResponseSchema,
          400: ArtifactErrorResponseSchema,
          403: ArtifactErrorResponseSchema,
          404: ArtifactErrorResponseSchema,
          501: ArtifactErrorResponseSchema,
        },
        detail: {
          summary: "Get what is derived of a video or a sound",
          description:
            "What Sixb derives once from a video or a sound among the version's files: what it holds, a proxy that plays and scrubs in its place, a poster, a filmstrip, its peaks, its cuts, and its transcript. Each part is ready, with the URL of its file when it has one, pending, or unavailable or failed with why; retry=true derives each failed part again. A file published since it was last derived from is asked for: ask again after a few seconds. In a project without sandboxes, each part is unavailable. Whoever reads the artifact may ask. 400 invalid_artifact when the version holds no video or sound at path.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactMedia",
          security: accessTokenSecurityRequirement("getArtifactMedia"),
        },
      }
    )
    .get(
      "/api/artifacts/:artifactId/versions/:version/media/content",
      async (context) => artifactMediaContentResponse(host, context),
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactMediaContentQuerySchema,
        detail: {
          summary: "Get a part of what is derived of a video or a sound",
          description:
            "The file of one part, as its URL in GET .../media names it: served inline, with Range, and cached for good when asked for by that URL. 404 media_not_found until it is derived, and when it will not be.",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "getArtifactMediaContent",
          security: accessTokenSecurityRequirement("getArtifactMediaContent"),
          responses: fileContentGetResponses({ optionalStorage: true }),
        },
      }
    )
    .head(
      "/api/artifacts/:artifactId/versions/:version/media/content",
      async (context) => artifactMediaContentResponse(host, context, { head: true }),
      {
        params: ArtifactVersionParamsSchema,
        query: ArtifactMediaContentQuerySchema,
        detail: {
          summary: "Head a part of what is derived of a video or a sound",
          tags: [OPENAPI_TAGS.artifactRenders.name],
          operationId: "headArtifactMediaContent",
          security: accessTokenSecurityRequirement("headArtifactMediaContent"),
          responses: fileContentHeadResponses({ optionalStorage: true }),
        },
      }
    )
}
