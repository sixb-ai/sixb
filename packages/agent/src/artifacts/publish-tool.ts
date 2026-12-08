import { createHash } from "node:crypto"
import { posix } from "node:path"
import {
  AgentToolPublicError,
  type ArtifactKind,
  ArtifactRequestError,
  type FileRef,
  type JsonValue,
  type Principal,
  principalsEqual,
} from "@sixb/core"
import {
  ARTIFACT_KINDS,
  ARTIFACT_THEME_FILE,
  CANVAS_FILE,
  type Canvas,
  parseArtifactAddress,
  parseArtifactTheme,
  parseCanvas,
} from "@sixb/core/artifacts"
import { blobDigestHex } from "@sixb/core/blob-storage"
import {
  AgentExecutionLostError,
  type AgentRunArtifacts,
  type AgentRunFileStore,
} from "@sixb/core/internal/agents"
import { FRAME_REFERENCE_PREFIX, frameLayout } from "@sixb/core/internal/artifacts/frames"
import { isLiveTextPath } from "@sixb/core/internal/artifacts/live"
import {
  ARTIFACT_LIMITS,
  answerArtifactQueries,
  artifactSizeLimits,
  DOCUMENT_HOLDER_QUERY,
  isArtifactId,
  type PublishedArtifact,
  resolveVideoMedia,
  VIDEO_ENTRY,
  videoFilesPlayed,
} from "@sixb/core/internal/artifacts/publish"
import {
  inferFileMediaType,
  statFileRef,
  UNTYPED_MEDIA_TYPE,
} from "@sixb/core/internal/blob-storage"
import type { JsonObject, ModelTool } from "@sixb/core/models"
import type { ArtifactFile, ArtifactFrameTarget, ArtifactRecord } from "@sixb/core/storage"
import type { PreparedAgentAttachment } from "../attachments"
import { agentToolErrorText } from "../model-adapters"
import {
  digestSandboxFile,
  listSandboxFiles,
  readSandboxFile,
  readSandboxFilesBatched,
  resolveSandboxPath,
  SANDBOX_INLINE_BYTES,
  SandboxFileError,
  statSandboxFile,
  uploadSandboxFile,
} from "../sandbox-files"
import type { AgentSandboxHandle } from "../sandbox-handle"
import type { AgentFileBudget, AgentFileReservation } from "../tools/tool-files"
import {
  type CheckedQuery,
  checkLayout,
  type LayoutCheck,
  type LayoutWarning,
} from "./layout-check/layout-check"
import { checkVideo, VIDEO_SHEET_FRAMES, type VideoCheckFile } from "./layout-check/video-check"
import {
  type InstalledArtifacts,
  type PublishedArtifactFile,
  readBlob,
  storedFiles,
} from "./materialize"

const CREATE_TOOL = "publish_artifact"
const OPEN_TOOL = "open_artifact"
type ArtifactToolName = typeof CREATE_TOOL | typeof OPEN_TOOL
const SANDBOX_TIMEOUT_MS = 30_000
/** A file of up to 2 GB, uploaded from the sandbox through the API, or hashed there. */
const SANDBOX_UPLOAD_TIMEOUT_MS = 10 * 60_000

// One tool creates and revises: `kind` names a new artifact's, `id` the artifact to revise, whose
// kind stays, so a kind sent with an id is ignored. Every adapter sends the optional fields as it
// can (strict where it may), and an empty id or "null", which a model sends for nothing, is no id:
// ids start `art_`.
const PATH_PROPERTY = {
  type: "string",
  description: "A file or a directory in the sandbox, relative to the working directory.",
} as const
const TITLE_PROPERTY = {
  type: "string",
  description: `Plain text of at most ${ARTIFACT_LIMITS.maxTitleLength} characters naming the deliverable.`,
} as const

export const PUBLISH_ARTIFACT_TOOL_SPEC = {
  name: CREATE_TOOL,
  strict: true,
  description: [
    "Publish a file or directory in the sandbox as an artifact: a deliverable the user opens beside the conversation. Read the sixb-artifacts skill before your first publish.",
    "Pass kind for a new artifact. Pass id to update one: your files replace all of its current version's, and it keeps its kind; versions the user created stay as they are. It may be one of this conversation's, which $SIXB_ARTIFACTS lists with its current files under $SIXB_ARTIFACTS_DIR/<id>/, or one an object the user may edit holds; open one it does not list with open_artifact first.",
    "Returns the artifact's id, version and revision; a refusal says what to fix.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      path: PATH_PROPERTY,
      title: TITLE_PROPERTY,
      kind: {
        type: "string",
        enum: [...ARTIFACT_KINDS],
        description: "A new artifact's kind. With an id it is ignored: an update keeps its kind.",
      },
      id: {
        type: "string",
        description: "The artifact to update, such as art_k3m9q2x7tp. Leave it out to create one.",
      },
      attachments: {
        type: "array",
        description:
          "This conversation's files to add as stored, by their key in $SIXB_ATTACHMENTS, such as a user's recording, without downloading them.",
        items: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Such as media/talk.mov.",
            },
            key: { type: "string", description: "Its key in $SIXB_ATTACHMENTS." },
          },
          required: ["path", "key"],
          additionalProperties: false,
        },
      },
    },
    required: ["path", "title"],
    additionalProperties: false,
  } satisfies JsonObject,
} as const

export const OPEN_ARTIFACT_TOOL_SPEC = {
  name: OPEN_TOOL,
  strict: true,
  description:
    "Open an artifact $SIXB_ARTIFACTS does not list, such as one a project object holds: its current version is installed under $SIXB_ARTIFACTS_DIR/<id>/ and listed in $SIXB_ARTIFACTS, to read it, or to revise it with publish_artifact and its id when the user may change it. Publishes nothing. Returns its title, revision, and whether the user may only read it.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The artifact's id, such as art_k3m9q2x7tp." },
    },
    required: ["id"],
    additionalProperties: false,
  } satisfies JsonObject,
} as const

/** A publish: of a new artifact by its kind, or of an artifact's current version by its id. */
export type PublishArtifactToolInput = PublishRequest

export interface OpenArtifactToolInput {
  readonly id: string
}

interface PublishToolsInput {
  /** The run's artifacts, through its session: what it reads as its requester, and publishes. */
  readonly artifacts: AgentRunArtifacts
  /** The conversation the run publishes into, and its owner, who owns what the Agent creates. */
  readonly threadId: string
  readonly owner: Principal
  /** Where the version's files are stored before it is published. */
  readonly blobStorage: AgentRunFileStore
  /** Shared with every other file the run stores. */
  readonly budget: AgentFileBudget
  readonly resolveSandbox: () => Promise<AgentSandboxHandle>
  /** The conversation's artifacts in the sandbox, which each publish keeps current. */
  readonly installed: Promise<InstalledArtifacts>
  /** The run's attachments, as `$SIXB_ATTACHMENTS` lists them: a version holds one by its key. */
  readonly attachments?: readonly Pick<PreparedAgentAttachment, "key" | "fileRef">[]
}

/**
 * `publish_artifact` reads a file or a directory from the sandbox, stores its bytes, and publishes
 * them through the run's session, which applies a run's rules (see `AgentRunArtifacts.publish`):
 * a new artifact of its kind, or, by id, the open version's content replaced, or the next version
 * opened after one the user created. What it wrote exists when the tool returns, so the
 * conversation shows it mid-turn and a cancelled run keeps it.
 *
 * `open_artifact` installs one the conversation does not list, as the requester reads it, so an
 * update starts from what it holds.
 */
export function createPublishArtifactTools(
  input: PublishToolsInput
): readonly [ModelTool<PublishArtifactToolInput>, ModelTool<OpenArtifactToolInput>] {
  return [
    {
      ...PUBLISH_ARTIFACT_TOOL_SPEC,
      parseInput: parsePublishArtifactInput,
      execute: (request, { signal }) => publish(input, request, signal),
      toModelOutput: (output) => ({ type: "text", value: publishSummary(output) }),
      errorText: (error) => publishErrorText(error, CREATE_TOOL),
    },
    {
      ...OPEN_ARTIFACT_TOOL_SPEC,
      parseInput: parseOpenArtifactInput,
      execute: (request, { signal }) => open(input, request.id, signal),
      toModelOutput: (output) => ({ type: "text", value: openSummary(output) }),
      errorText: (error) => publishErrorText(error, OPEN_TOOL),
    },
  ]
}

/** A run that lost its conversation stores nothing, and the trace says so instead of "an error". */
function publishErrorText(error: unknown, tool: ArtifactToolName): string {
  return error instanceof AgentExecutionLostError
    ? publishError(tool, "this run no longer holds its conversation, so nothing was published")
        .message
    : agentToolErrorText(error)
}

interface PublishRequest {
  readonly path: string
  readonly title: string
  /** A new artifact of this kind, or this artifact's latest version. */
  readonly target: { readonly kind: ArtifactKind } | { readonly artifactId: string }
  /** The run's attachments the version holds, each at its path, by its key. */
  readonly attachments?: readonly { readonly path: string; readonly key: string }[]
}

async function publish(
  input: PublishToolsInput,
  request: PublishRequest,
  signal: AbortSignal
): Promise<JsonValue> {
  const tool = CREATE_TOOL
  signal.throwIfAborted()
  const installed = await input.installed

  // One the conversation does not list, such as an artifact an object holds, is opened first: the
  // Agent revises what it holds instead of writing over it unseen.
  if (
    "artifactId" in request.target &&
    installed.revisionOf(request.target.artifactId) === undefined
  ) {
    const { artifactId } = request.target
    if (!(await input.artifacts.get(artifactId))) throw noArtifact(tool, artifactId)

    throw publishError(
      tool,
      `artifact '${artifactId}' is not open in this conversation, so nothing was published: call ${OPEN_TOOL} with its id, then revise its copy and publish it with its id`
    )
  }

  const kind: ArtifactKind =
    "kind" in request.target
      ? request.target.kind
      : (await updatableArtifact(input, request.target.artifactId, tool, installed)).kind

  const handle = await input.resolveSandbox()
  const sources = await listSources(handle, request.path, kind, tool, signal)
  const attached = await attachedFiles(input, request, sources)

  // An installed artifact is updated from its copy: writing past the revision the copy holds would
  // drop whatever was written since. A canvas or a document is merged instead, from the copy's files.
  const base =
    "artifactId" in request.target ? installed.baseOf(request.target.artifactId) : undefined
  const baseRevision =
    "artifactId" in request.target ? installed.revisionOf(request.target.artifactId) : undefined

  const { maxVersionBytes } = artifactSizeLimits(kind)
  const totalBytes = sources.reduce((sum, source) => sum + source.sizeBytes, 0)
  if (totalBytes > maxVersionBytes) {
    throw publishError(
      tool,
      `the files hold ${totalBytes} bytes; a version of a ${kind} artifact may hold at most ${maxVersionBytes}`
    )
  }
  const reservation = input.budget.reserveArtifact(kind, 0, tool)
  const contents: PublishedArtifactFile[] = []
  let published: PublishedArtifact
  try {
    const inlineToRead = sources.filter(
      (source) => !source.bytes && source.sizeBytes <= SANDBOX_INLINE_BYTES
    )
    const inlineReads =
      inlineToRead.length > 0
        ? await readSandboxFilesBatched(handle, {
            files: inlineToRead.map((source) => ({
              path: source.absolutePath,
              sizeBytes: source.sizeBytes,
            })),
            maxBytes: SANDBOX_INLINE_BYTES,
            signal,
            timeoutMs: SANDBOX_TIMEOUT_MS,
          })
        : []
    const inlineByPath = new Map(
      inlineToRead.map((source, index) => [source.absolutePath, inlineReads[index]] as const)
    )

    const files: ArtifactFile[] = new Array(sources.length)
    contents.length = sources.length
    const inlinePutIndices: number[] = []
    const inlinePutBytes: Uint8Array[] = []

    for (const [index, source] of sources.entries()) {
      // A large file is uploaded by the sandbox itself, unless the version it updates holds it
      // already. It is never one the layout check reads: an entry, a board or a theme is at most
      // 2 MB.
      if (!source.bytes && source.sizeBytes > SANDBOX_INLINE_BYTES) {
        const file =
          (await storedAlready(handle, source, base?.files, signal)) ??
          (await uploadSource(input, handle, kind, source, reservation, signal))
        files[index] = { path: source.path, file }
        contents[index] = {
          path: source.path,
          sizeBytes: source.sizeBytes,
          sandboxPath: source.absolutePath,
        }
        continue
      }

      let bytes: Uint8Array
      if (source.bytes) {
        bytes = source.bytes
      } else {
        const read = inlineByPath.get(source.absolutePath)
        if (!read || "error" in read) {
          const reason = read && "error" in read ? read.error : "failed"
          throw toPublishError(
            new SandboxFileError(
              reason,
              reason === "not_found"
                ? "file does not exist, is not a regular file, or is a symbolic link"
                : reason === "outside_root"
                  ? "resolved path escapes the sandbox working directory and the run's context directory"
                  : reason === "too_large"
                    ? `file exceeds the ${SANDBOX_INLINE_BYTES}-byte limit`
                    : reason === "changed"
                      ? "file changed while it was being read"
                      : "file could not be read"
            ),
            tool,
            source.path
          )
        }
        bytes = read.bytes
      }
      if (bytes.byteLength !== source.sizeBytes) {
        throw publishError(tool, `'${source.path}' changed while it was being read; publish again`)
      }
      // Blob storage keeps identical bytes once, so a file the run already stored, such as one an
      // update keeps, costs the budget nothing again.
      reservation.addContent(createHash("sha256").update(bytes).digest("hex"), bytes.byteLength)
      inlinePutIndices.push(index)
      inlinePutBytes.push(bytes)
    }

    let putCursor = 0
    const putWorker = async () => {
      while (putCursor < inlinePutIndices.length) {
        signal.throwIfAborted()
        const slot = putCursor++
        const sourceIndex = inlinePutIndices[slot]
        const bytes = inlinePutBytes[slot]
        if (sourceIndex === undefined || !bytes) break
        const source = sources[sourceIndex]
        if (!source) break
        const fileName = posix.basename(source.path)
        const fileRef = await input.blobStorage.put({
          body: bytes,
          expectedSizeBytes: bytes.byteLength,
          signal,
          fileName,
          mediaType: inferFileMediaType(fileName, bytes),
        })
        files[sourceIndex] = { path: source.path, file: fileRef }
        contents[sourceIndex] = { path: source.path, bytes }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(4, inlinePutIndices.length) }, () => putWorker())
    )

    // An attachment is stored already: the run stores nothing of it.
    for (const file of attached) {
      files.push(file)
      contents.push(file)
    }

    // A video's copy leaves its recordings in the API: an update keeps those its scenes still play.
    if ("artifactId" in request.target) {
      for (const kept of keptRecordings(installed.remoteOf(request.target.artifactId), contents)) {
        files.push(kept)
        contents.push({ path: kept.path, file: kept.file })
      }
    }
    signal.throwIfAborted()

    published = await input.artifacts.publish({
      ...("artifactId" in request.target
        ? {
            artifactId: request.target.artifactId,
            ...(baseRevision === undefined ? {} : { baseRevision }),
            ...(base ? { baseFiles: base.files } : {}),
          }
        : { kind }),
      title: request.title,
      files,
    })
  } catch (error) {
    // Nothing was published, so the bytes do not count against the run.
    reservation.release()

    if (
      error instanceof ArtifactRequestError &&
      error.code === "artifact_moved" &&
      "artifactId" in request.target &&
      baseRevision !== undefined
    ) {
      throw await artifactMoved(
        input,
        { installed, handle },
        { artifactId: request.target.artifactId, baseRevision },
        signal
      )
    }

    if (
      error instanceof ArtifactRequestError &&
      UNREACHABLE.has(error.code) &&
      "artifactId" in request.target
    ) {
      throw noArtifact(tool, request.target.artifactId)
    }

    throw toPublishError(error, tool)
  }

  // The write exists by now: nothing below may read as a failed publish, which the Agent would
  // publish again.
  const { artifact, version } = published
  // Merged with what others wrote since, the version holds more than the Agent's files: the copy
  // and the check take what it holds.
  const written = published.merged ? await mergedFiles(input, published, signal) : contents
  // The folder the Agent published from moves with the installed copy from now on: after a merge
  // it takes the merged result, and its next update, from there, holds its own changes alone.
  const folder = publishedFolder(handle, request.path, sources)
  if (folder) installed.publishedFrom(artifact.id, folder)
  // Revising from $SIXB_ARTIFACTS_DIR must start from this revision, not the one before. When the
  // merged result cannot be read or installed, the copy, the folder and the base all stay as they
  // were: the next update is merged from that base, and keeps what others wrote.
  let copy: string | undefined
  let installedRevision = written !== undefined
  if (written) {
    try {
      await installed.replace(handle, published, written, signal)
      copy = installed.directoryOf(artifact.id)
    } catch (error) {
      if (signal.aborted) throw error
      installedRevision = false
      console.warn(
        `[SixbAgent] Could not install revision ${version.revision} of artifact '${artifact.id}':`,
        error
      )
    }
  }
  // A published deck, page, designed document, or canvas is laid out in the sandbox's browser, so
  // the Agent sees what the reader will, and fixes it in its next update. A video plays rather
  // than lays out: this check reads none.
  const framed = frameLayout(version)
  const layout = framed === "video" ? null : framed
  const { outline, entry } = version
  const root = layout ? sources.find((source) => source.path === entry) : undefined
  // A merged version is checked from its installed copy, which holds what it holds.
  const checked = published.merged ? (written && copy ? written : undefined) : contents
  const checkDirectory = published.merged
    ? copy && posix.resolve(handle.sandbox.workingDirectory, copy)
    : root && posix.dirname(root.absolutePath)
  // A file the sandbox uploaded itself is never one the check reads: an entry, a board, a theme.
  const bytesOf = (path: string) => {
    const file = checked?.find((each) => each.path === path)
    return file && "bytes" in file ? file.bytes : undefined
  }
  const themeBytes = bytesOf(ARTIFACT_THEME_FILE)
  // Publishing has read it already: a version with a theme.json it refused is not here.
  const theme = themeBytes ? parseArtifactTheme(new TextDecoder().decode(themeBytes)) : null
  // What the check opens: a canvas's boards, each at its own size, or the entry.
  const pages =
    outline.kind === "canvas"
      ? {
          layout: "canvas" as const,
          boards: outline.items.flatMap((item) => {
            const html = item.type === "board" ? bytesOf(item.file) : undefined
            return item.type === "board" && html
              ? [
                  {
                    id: item.id,
                    file: item.file,
                    w: item.w,
                    h: item.h,
                    html,
                  },
                ]
              : []
          }),
          ...canvasOf(bytesOf(CANVAS_FILE)),
        }
      : layout && bytesOf(entry)
        ? {
            layout,
            entry: bytesOf(entry) as Uint8Array,
            ...(outline.kind === "document" && outline.paper ? { paper: outline.paper } : {}),
          }
        : null
  let check: LayoutCheck | undefined
  let queries: CheckedQueries = { answers: {}, warnings: [] }
  if (outline.kind === "video" && checked) {
    try {
      check = await checkPublishedVideo(input, { handle, published, checked, sources, signal })
    } catch (error) {
      if (signal.aborted) throw error
      console.warn("[SixbAgent] The video check failed:", error)
      check = { status: "skipped", reason: "the check failed in the sandbox" }
    }
  } else if (
    checked &&
    checkDirectory &&
    pages &&
    (pages.layout !== "canvas" || pages.boards.length > 0)
  ) {
    queries = await checkedQueries(input.artifacts, published)
    signal.throwIfAborted()
    try {
      check = await checkLayout({
        handle,
        ...pages,
        directory: checkDirectory,
        files: checked.map((file) => file.path),
        // A revision's check: two updates of one open version never share their pictures.
        name: `${artifact.id}-r${version.revision}`,
        ...(theme && "theme" in theme ? { theme: theme.theme } : {}),
        queries: queries.answers,
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      console.warn("[SixbAgent] The layout check failed:", error)
      check = { status: "skipped", reason: "the check failed in the sandbox" }
    }
  }
  return {
    artifactId: artifact.id,
    // A new artifact, or a revision of one: what its summary and its row say.
    created: "kind" in request.target,
    version: version.version,
    revision: version.revision,
    // An Agent's write always leaves the version open: only the user creates a version.
    open: version.frozenAt === undefined,
    ...(published.merged ? { mergedSince: baseRevision ?? null } : {}),
    ...(installedRevision
      ? {}
      : { notInstalled: true, nextUpdateFrom: installed.revisionOf(artifact.id) ?? null }),
    kind: artifact.kind,
    title: version.title,
    warnings: [
      ...published.warnings,
      ...queries.warnings,
      ...(check?.status === "checked" ? check.warnings : []),
    ].map(({ code, message, part }) => ({
      code,
      message,
      ...(part === undefined ? {} : { part }),
    })),
    ...(check === undefined
      ? {}
      : {
          layoutCheck:
            check.status === "checked"
              ? {
                  screenshots: [...check.screenshots],
                  ...(check.pages ? { pages: check.pages } : {}),
                  ...(check.overview ? { overview: check.overview } : {}),
                  ...(check.frames
                    ? {
                        frames: check.frames.map(({ path, atMs, scene }) => ({
                          path,
                          atMs,
                          scene,
                        })),
                      }
                    : {}),
                }
              : { skipped: check.reason },
        }),
  }
}

/**
 * The stored file a large source is, when the version an update starts from holds the same bytes
 * at its path: hashed in the sandbox, it is never uploaded again. A recording downloaded into a
 * video's folder once costs nothing on its later publishes.
 */
async function storedAlready(
  handle: AgentSandboxHandle,
  source: PublishSource,
  base: readonly ArtifactFile[] | undefined,
  signal: AbortSignal
): Promise<FileRef | undefined> {
  const stored = base?.find((file) => file.path === source.path)?.file
  if (!stored || stored.sizeBytes !== source.sizeBytes) return undefined

  const { sizeBytes, digest } = await digestSandboxFile(handle, {
    path: source.absolutePath,
    signal,
    timeoutMs: SANDBOX_UPLOAD_TIMEOUT_MS,
  }).catch((error: unknown) => {
    throw toPublishError(error, CREATE_TOOL, source.path)
  })
  return sizeBytes === stored.sizeBytes && digest === stored.digest ? stored : undefined
}

/**
 * The run's attachments the version holds, each at the path the Agent names: the stored file as
 * it is, whose bytes never pass through the sandbox. Only a key `$SIXB_ATTACHMENTS` lists
 * resolves, so a version never takes another conversation's file.
 */
async function attachedFiles(
  input: PublishToolsInput,
  request: PublishRequest,
  sources: readonly PublishSource[]
): Promise<ArtifactFile[]> {
  const tool = CREATE_TOOL
  const inFolder = new Set(sources.map((source) => source.path))
  const files: ArtifactFile[] = []
  for (const { path, key } of request.attachments ?? []) {
    const attachment = input.attachments?.find((each) => each.key === key)
    if (!attachment) {
      throw publishError(
        tool,
        `'${key}' is not an attachment of this conversation: pass a key $SIXB_ATTACHMENTS lists`
      )
    }
    if (inFolder.has(path)) {
      throw publishError(
        tool,
        `'${path}' is both a file of '${request.path}' and attachment '${key}': remove one of them`
      )
    }
    if (!(await statFileRef(input.blobStorage, attachment.fileRef))) {
      throw publishError(tool, `attachment '${key}' is no longer stored`)
    }

    files.push({ path, file: attachment.fileRef })
  }
  return files
}

/**
 * Stores a large file from where the sandbox holds it: the sandbox uploads it, and the reference
 * it answers is taken only once blob storage holds what was listed. The budget holds the file's
 * size while it uploads, then its content, which a file the run stored already costs nothing.
 */
async function uploadSource(
  input: PublishToolsInput,
  handle: AgentSandboxHandle,
  kind: ArtifactKind,
  source: PublishSource,
  reservation: AgentFileReservation,
  signal: AbortSignal
): Promise<FileRef> {
  const tool = CREATE_TOOL
  // A name that says nothing of the type, such as a recording's without an extension, leaves it to
  // the API, which reads the file's leading bytes.
  const named = inferFileMediaType(posix.basename(source.path))
  const uploading = input.budget.reserveArtifact(kind, source.sizeBytes, tool)
  let file: FileRef
  try {
    file = await uploadSandboxFile(handle, {
      path: source.absolutePath,
      ...(named === UNTYPED_MEDIA_TYPE ? {} : { mediaType: named }),
      signal,
      timeoutMs: SANDBOX_UPLOAD_TIMEOUT_MS,
    }).catch((error: unknown) => {
      throw toPublishError(error, tool, source.path)
    })
  } finally {
    uploading.release()
  }

  if (file.sizeBytes !== source.sizeBytes || !(await statFileRef(input.blobStorage, file))) {
    throw publishError(tool, `'${source.path}' changed while it was being read; publish again`)
  }
  reservation.addContent(blobDigestHex(file.digest), file.sizeBytes)
  return file
}

/**
 * The files of a version merged with what others wrote: the text it merges as its bytes, which the
 * layout check reads, and any other file as stored. None when they cannot be read, and the copy,
 * the folder and the base of the next update then stay as they were.
 */
async function mergedFiles(
  input: PublishToolsInput,
  published: PublishedArtifact,
  signal: AbortSignal
): Promise<PublishedArtifactFile[] | undefined> {
  try {
    const files: PublishedArtifactFile[] = []
    for (const file of storedFiles(published.version)) {
      files.push(
        "file" in file && isLiveTextPath(file.path) && file.file.sizeBytes <= SANDBOX_INLINE_BYTES
          ? { path: file.path, bytes: await readBlob(input.blobStorage, file.file.blobId, signal) }
          : file
      )
    }
    return files
  } catch (error) {
    if (signal.aborted) throw error
    console.warn(
      `[SixbAgent] Could not read revision ${published.version.revision} of '${published.artifact.id}', merged:`,
      error
    )
    return undefined
  }
}

/**
 * The recordings an update from a video's copy keeps: those the copy left in the API, which its
 * folder does not hold, that its scenes still play. One they no longer play is left out, as a
 * video holds only what it plays.
 */
function keptRecordings(
  remote: readonly ArtifactFile[],
  written: readonly PublishedArtifactFile[]
): ArtifactFile[] {
  if (remote.length === 0) return []

  const own = new Set(written.map((file) => file.path))
  const held = new Set([...own, ...remote.map((file) => file.path)])
  const decoder = new TextDecoder()
  const html = new Map(
    written.flatMap((file) =>
      "bytes" in file && /\.html?$/i.test(file.path)
        ? [[file.path, decoder.decode(file.bytes)] as const]
        : []
    )
  )
  const index = html.get(VIDEO_ENTRY)
  if (index === undefined) return []

  const played = videoFilesPlayed(
    index,
    (path) => html.get(path),
    (path) => held.has(path)
  )
  return remote.filter((file) => !own.has(file.path) && played.has(file.path))
}

/** The most a sound the check fetches whole weighs, when it has no proxy: a podcast's length. */
const CHECKED_SOUND_BYTES = 64 * 1024 * 1024

/**
 * Checks a published video with HyperFrames on the files its export renders: its HTML as a frame
 * serves it, every other file where the Agent published it, and each recording it keeps in the
 * API fetched in, its proxy, or a sound whole when browsers play it as it is.
 */
async function checkPublishedVideo(
  input: PublishToolsInput,
  {
    handle,
    published,
    checked,
    sources,
    signal,
  }: {
    readonly handle: AgentSandboxHandle
    readonly published: PublishedArtifact
    readonly checked: readonly PublishedArtifactFile[]
    readonly sources: readonly PublishSource[]
    readonly signal: AbortSignal
  }
): Promise<LayoutCheck> {
  const { artifact, version } = published
  if (version.outline.kind !== "video") throw new Error("[SixbAgent] Only a video is checked so.")

  const where = new Map(sources.map((source) => [source.path, source.absolutePath]))
  const files: VideoCheckFile[] = []
  for (const file of checked) {
    const { path } = file
    if ("bytes" in file && /\.html?$/i.test(path)) {
      files.push({ path, html: file.bytes })
      continue
    }
    if ("sandboxPath" in file) {
      files.push({ path, at: file.sandboxPath })
      continue
    }
    const at = where.get(path)
    if (at && !("file" in file)) {
      files.push({ path, at })
      continue
    }
    if ("file" in file) files.push(await remoteRecording(input, published, file, signal))
  }

  const lent = await lentFiles(input, published)
  return checkVideo({
    handle,
    files: [...files, ...lent.files],
    targets: lent.targets,
    outline: version.outline,
    name: `${artifact.id}-r${version.revision}`,
    signal,
  })
}

/**
 * What a video embeds from other artifacts, by `artifact:` address, as its export lends it: each
 * file fetched under `__sixb/ref/`, where its HTML is pointed, read as the Agent's requester reads
 * it. An address it cannot read is left out, and its HTML loses the file, as a frame shows it.
 */
async function lentFiles(
  input: PublishToolsInput,
  { version }: PublishedArtifact
): Promise<{ readonly targets: ArtifactFrameTarget[]; readonly files: VideoCheckFile[] }> {
  // Each artifact's version as read, to fetch the very file the address resolved to.
  const read = new Map<string, number>()
  const media = await resolveVideoMedia(version, async (artifactId, number) => {
    const found = await input.artifacts.getVersion(artifactId, number)
    if (found) read.set(`${artifactId}@${number}`, found.version)
    return found
  })

  const targets: ArtifactFrameTarget[] = []
  const files: VideoCheckFile[] = []
  for (const { address, file } of media) {
    const parsed = parseArtifactAddress(address)
    if (!file || !parsed?.path) continue

    const target = {
      address,
      artifactId: parsed.artifactId,
      version: parsed.version ?? ("latest" as const),
    }
    const number = read.get(`${target.artifactId}@${target.version}`)
    if (number === undefined) continue

    targets.push(target)
    files.push({
      path: `${FRAME_REFERENCE_PREFIX}${target.artifactId}@${target.version}/${parsed.path}`,
      fetch: [
        "files",
        "download",
        "artifact",
        target.artifactId,
        String(number),
        "--path",
        parsed.path,
      ],
    })
  }
  return { targets, files }
}

/** How the check fetches a recording the version keeps in the API: its proxy, or a sound whole. */
async function remoteRecording(
  input: PublishToolsInput,
  { artifact, version }: PublishedArtifact,
  { path, file }: { readonly path: string; readonly file: FileRef },
  signal: AbortSignal
): Promise<VideoCheckFile> {
  const media = await input.artifacts.media(artifact.id, {
    version: version.version,
    path,
    derive: false,
  })
  signal.throwIfAborted()

  const proxy = media?.parts.proxy
  if (proxy?.status === "ready") {
    return {
      path,
      fetch: [
        "artifacts",
        "media",
        artifact.id,
        "--version",
        String(version.version),
        "--path",
        path,
        "--part",
        "proxy",
      ],
    }
  }
  if (file.mediaType?.startsWith("audio/") && file.sizeBytes <= CHECKED_SOUND_BYTES) {
    return {
      path,
      fetch: [
        "files",
        "download",
        "artifact",
        artifact.id,
        String(version.version),
        "--path",
        path,
      ],
    }
  }
  return {
    path,
    missing:
      proxy === undefined || proxy.status === "pending"
        ? "its proxy is still being made"
        : `it has no proxy: ${proxy.reason}`,
  }
}

/** A canvas's items, for the check's picture of it as it opens; none when it cannot be read. */
function canvasOf(bytes: Uint8Array | undefined): { readonly canvas?: Canvas } {
  const parsed = bytes ? parseCanvas(new TextDecoder().decode(bytes)) : undefined
  return parsed && "canvas" in parsed ? { canvas: parsed.canvas } : {}
}

interface CheckedQueries {
  readonly answers: Readonly<Record<string, CheckedQuery>>
  readonly warnings: readonly LayoutWarning[]
}

/**
 * The version's queries, run as the requester, for the check to open the page with the rows a
 * reader like them gets: each as the API serializes it, since the page reads that JSON in the app.
 * Publishing checked each one as the requester, but what they may read can change before it runs,
 * and running can fail where checking could not: such a query is a warning, as the version exists.
 */
async function checkedQueries(
  reader: Pick<AgentRunArtifacts, "query">,
  published: PublishedArtifact
): Promise<CheckedQueries> {
  const { artifact, version } = published
  const answers = Object.entries(
    await answerArtifactQueries(version, (name) =>
      reader.query(artifact.id, name, { version: version.version })
    )
  )

  return {
    answers: Object.fromEntries(answers),
    // A document no object holds yet shows its written text: none of its queries failed.
    warnings: answers.flatMap(([name, answer]) =>
      "error" in answer && name !== DOCUMENT_HOLDER_QUERY
        ? [
            {
              code: "query_failed",
              message: `Query '${name}' failed when the check ran it as you: ${answer.error.replace(/^\[Sixb\] /, "")} The page was checked with sixb.query("${name}") rejecting, as it does for every reader it fails for.`,
            },
          ]
        : []
    ),
  }
}

/** How storing refuses an artifact the requester may not publish to: as if it did not exist. */
const UNREACHABLE: ReadonlySet<string> = new Set(["artifact_not_found", "not_shared", "read_only"])

/**
 * The artifact to update: one the requester owns, or one this conversation shares that they take
 * part in. Another is refused as if it did not exist, even one they could update from another
 * conversation: writing it here would share it in this one.
 */
async function updatableArtifact(
  input: PublishToolsInput,
  artifactId: string,
  tool: ArtifactToolName,
  installed?: InstalledArtifacts
): Promise<ArtifactRecord> {
  const artifact = await input.artifacts.updatable(artifactId)
  if (artifact) return artifact

  // One installed to read is named as such: it exists, and the Agent was told it reads it.
  if (installed?.readOnly(artifactId)) {
    throw publishError(
      tool,
      `you can read artifact '${artifactId}' but not change it, so nothing was published`
    )
  }
  throw noArtifact(tool, artifactId)
}

function noArtifact(tool: ArtifactToolName, artifactId: string): AgentToolPublicError {
  return publishError(
    tool,
    `there is no artifact '${artifactId}'. $SIXB_ARTIFACTS lists this conversation's artifacts; to create a new one, leave out id and pass its kind`
  )
}

/**
 * The refusal for an update made from a copy the artifact has moved past, such as a person saving
 * in the app while the run works. What it moved to replaces the copy, so the Agent starts again
 * from it instead of writing over it.
 */
async function artifactMoved(
  input: PublishToolsInput,
  {
    installed,
    handle,
  }: { readonly installed: InstalledArtifacts; readonly handle: AgentSandboxHandle },
  { artifactId, baseRevision }: { readonly artifactId: string; readonly baseRevision: number },
  signal: AbortSignal
): Promise<AgentToolPublicError> {
  // Read as the requester: whatever moved it, it is a version they can read.
  const artifact = await updatableArtifact(input, artifactId, CREATE_TOOL)
  const latest = await input.artifacts.getVersion(artifactId, artifact.latestVersion)
  if (!latest) {
    throw new Error(`[SixbAgent] Version ${artifact.latestVersion} of '${artifactId}' is missing.`)
  }

  const named = (principal: Principal) =>
    principalsEqual(principal, input.owner) ? "its owner" : `${principal.type} '${principal.id}'`
  const author = named(latest.author)
  const where =
    latest.origin === undefined
      ? `by ${author} outside a conversation, such as in the app`
      : latest.origin.threadId === input.threadId
        ? "earlier in this conversation"
        : `by ${author} in another conversation`
  const created = latest.frozenBy
    ? `, and then created as a version by ${named(latest.frozenBy)}`
    : ""
  const moved = `artifact '${artifactId}' changed since revision ${baseRevision}, which you started from: it is at revision ${latest.revision}, whose version ${latest.version} was last written ${where}${created}, so nothing was published`

  let folder: string | undefined
  try {
    folder = await installed.replace(
      handle,
      { artifact, version: latest },
      storedFiles(latest),
      signal,
      { edited: latest.origin?.threadId !== input.threadId }
    )
  } catch (error) {
    if (signal.aborted) throw error
    console.warn(
      `[SixbAgent] Could not install revision ${latest.revision} of artifact '${artifactId}':`,
      error
    )
    return publishError(
      CREATE_TOOL,
      `${moved}. Its revision ${latest.revision} could not be installed in the sandbox, so tell the user you could not build on it`
    )
  }

  return publishError(
    CREATE_TOOL,
    `${moved}. $SIXB_ARTIFACTS lists revision ${latest.revision}, installed under $SIXB_ARTIFACTS_DIR/${artifactId}/${folder ? ` and written into ${folder}, the folder you published it from` : ""}: start again from it as it is, keep its changes, make yours again, and publish it with its id`
  )
}

/**
 * Installs the artifact's latest version under `$SIXB_ARTIFACTS_DIR/<id>/`, as the requester reads
 * it: to read only, when they may not change it. Opening shares nothing: the conversation shares it
 * once the Agent updates it from that copy.
 */
async function open(
  input: PublishToolsInput,
  artifactId: string,
  signal: AbortSignal
): Promise<JsonValue> {
  signal.throwIfAborted()
  const artifact = await input.artifacts.get(artifactId)
  if (!artifact) throw publishError(OPEN_TOOL, `there is no artifact '${artifactId}' you can read`)

  const [installed, updatable, latest, linked] = await Promise.all([
    input.installed,
    input.artifacts.updatable(artifactId),
    input.artifacts.getVersion(artifactId, artifact.latestVersion),
    input.artifacts.linked([artifactId]).then((ids) => ids.includes(artifactId)),
  ])
  if (!latest) {
    throw new Error(`[SixbAgent] Version ${artifact.latestVersion} of '${artifactId}' is missing.`)
  }

  const readOnly = updatable === null
  try {
    const handle = await input.resolveSandbox()
    await installed.replace(handle, { artifact, version: latest }, storedFiles(latest), signal, {
      edited: latest.origin?.threadId !== input.threadId,
      readOnly,
      linked,
    })
  } catch (error) {
    if (signal.aborted) throw error
    console.warn(
      `[SixbAgent] Could not install revision ${latest.revision} of artifact '${artifactId}':`,
      error
    )
    throw publishError(
      OPEN_TOOL,
      `its revision ${latest.revision} could not be installed in the sandbox, so tell the user you could not open it`
    )
  }

  const directory = installed.directoryOf(artifactId)
  return {
    artifactId,
    kind: artifact.kind,
    title: latest.title,
    version: latest.version,
    revision: latest.revision,
    readOnly,
    ...(linked ? { linked: true } : {}),
    ...(directory ? { directory } : {}),
  }
}

interface PublishSource {
  /** The file's path in the artifact. */
  readonly path: string
  readonly absolutePath: string
  readonly sizeBytes: number
  /** Already read: a single file is read once, while the path is checked. */
  readonly bytes?: Uint8Array
}

/**
 * A directory publishes every file under it at its relative path, skipping names that start with
 * a dot. A single file publishes alone: a document's Markdown as `document.md`, any other file
 * under its own name.
 */
/** The folder the files were published from, when they were a folder's: one file has none. */
function publishedFolder(
  handle: AgentSandboxHandle,
  path: string,
  sources: readonly PublishSource[]
): { readonly path: string; readonly absolute: string } | undefined {
  const absolute = resolveSandboxPath(handle, path)
  const inFolder = sources.every(
    (source) => source.absolutePath === posix.join(absolute, source.path)
  )
  return inFolder ? { path, absolute } : undefined
}

async function listSources(
  handle: AgentSandboxHandle,
  path: string,
  kind: ArtifactKind,
  tool: ArtifactToolName,
  signal: AbortSignal
): Promise<PublishSource[]> {
  let absolutePath: string
  try {
    absolutePath = resolveSandboxPath(handle, path)
  } catch (error) {
    throw toPublishError(error, tool)
  }
  const listing = await listSandboxFiles(handle, {
    directory: absolutePath,
    maxFiles: ARTIFACT_LIMITS.maxFiles * 2,
    signal,
    timeoutMs: SANDBOX_TIMEOUT_MS,
  }).catch((error: unknown) => {
    throw toPublishError(error, tool)
  })

  if (listing.files.length === 0 && !listing.truncated) {
    if (listing.directory) throw publishError(tool, `'${path}' is an empty directory`)
    // A document's one file is its entry: HTML when it is designed, Markdown otherwise.
    const sourcePath =
      kind === "document"
        ? /\.html?$/i.test(absolutePath)
          ? "document.html"
          : "document.md"
        : posix.basename(absolutePath)

    // A missing path lists nothing as well; reading it says which. A small file is read now, once;
    // a large one is only sized, and uploaded from the sandbox when it is stored.
    const bytes = await readSandboxFile(handle, {
      path: absolutePath,
      maxBytes: SANDBOX_INLINE_BYTES,
      signal,
      timeoutMs: SANDBOX_TIMEOUT_MS,
    }).catch((error: unknown) => {
      if (error instanceof SandboxFileError && error.reason === "too_large") return undefined
      throw toPublishError(error, tool, path)
    })
    if (bytes) {
      return [{ path: sourcePath, absolutePath, sizeBytes: bytes.byteLength, bytes }]
    }

    const sizeBytes = await statSandboxFile(handle, {
      path: absolutePath,
      signal,
      timeoutMs: SANDBOX_TIMEOUT_MS,
    }).catch((error: unknown) => {
      throw toPublishError(error, tool, path)
    })
    checkFileSize(tool, kind, sourcePath, sizeBytes)
    return [{ path: sourcePath, absolutePath, sizeBytes }]
  }

  const files = listing.files.filter(
    (file) => !file.relativePath.split("/").some((segment) => segment.startsWith("."))
  )
  if (listing.truncated || files.length > ARTIFACT_LIMITS.maxFiles) {
    throw publishError(
      tool,
      `'${path}' holds more than ${ARTIFACT_LIMITS.maxFiles} files; a version may hold at most ${ARTIFACT_LIMITS.maxFiles}`
    )
  }
  if (files.length === 0) throw publishError(tool, `'${path}' holds no files to publish`)
  for (const file of files) checkFileSize(tool, kind, file.relativePath, file.sizeBytes)
  return files.map((file) => ({
    path: file.relativePath,
    absolutePath: posix.join(absolutePath, file.relativePath),
    sizeBytes: file.sizeBytes,
  }))
}

/** Refuses a file larger than one of its kind may be, before any of it is read. */
function checkFileSize(
  tool: ArtifactToolName,
  kind: ArtifactKind,
  path: string,
  sizeBytes: number
): void {
  const { maxFileBytes } = artifactSizeLimits(kind)
  if (sizeBytes > maxFileBytes) {
    throw publishError(
      tool,
      `'${path}' is ${sizeBytes} bytes; in a ${kind} artifact, a file may be at most ${maxFileBytes}`
    )
  }
}

/** What the Agent is told of an artifact it opened: where to read it, and whether it may change it. */
function openSummary(output: JsonValue): string {
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return JSON.stringify(output)
  }

  const where =
    typeof output.directory === "string"
      ? `installed under ${output.directory}/`
      : "listed in $SIXB_ARTIFACTS, but too large to install"
  return [
    `Opened "${String(output.title)}": artifact ${String(output.artifactId)}, version ${String(output.version)} at revision ${String(output.revision)}, ${where}.`,
    output.readOnly === true
      ? "The user may read it but not change it: do not update it."
      : `To change it, edit a copy of that folder and call ${CREATE_TOOL} with this id: this conversation then shares it.`,
  ].join(" ")
}

function publishSummary(output: JsonValue): string {
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return JSON.stringify(output)
  }
  const written = `artifact ${String(output.artifactId)}, version ${String(output.version)} at revision ${String(output.revision)}`
  const lines = [
    output.created === true
      ? `Published "${String(output.title)}" as ${written}.`
      : `Updated "${String(output.title)}": ${written}.`,
    output.open === false
      ? "The version is frozen."
      : `The version is open: each update replaces it until the user creates a version. To change it, call ${CREATE_TOOL} with this id.`,
  ]
  const copy = `$SIXB_ARTIFACTS_DIR/${String(output.artifactId)}/`
  const since =
    typeof output.mergedSince === "number"
      ? `, since revision ${output.mergedSince}, which you started from`
      : ""
  const from =
    typeof output.nextUpdateFrom === "number"
      ? `your next update starts from revision ${output.nextUpdateFrom} again`
      : "your next update starts from what it held before"
  if ("mergedSince" in output && output.notInstalled === true) {
    lines.push(
      `Merged with changes made meanwhile${since}, but the merged result could not be installed: your folder and ${copy} still hold your own files, and ${from}, so what others wrote stays. Read the version before editing what others may have changed, and say in your reply that others were editing it.`
    )
  } else if ("mergedSince" in output) {
    lines.push(
      `Merged with changes made meanwhile${since}: your folder now holds the merged result, as does ${copy}. Keep editing from it, and say in your reply that others were editing it.`
    )
  } else if (output.notInstalled === true) {
    lines.push(`This revision could not be installed in ${copy}: ${from}.`)
  }
  const warnings = Array.isArray(output.warnings) ? output.warnings : []
  for (const warning of warnings) {
    if (typeof warning === "object" && warning !== null && !Array.isArray(warning)) {
      lines.push(
        `Warning${warning.part ? ` (${String(warning.part)})` : ""}: ${String(warning.message)}`
      )
    }
  }
  const check = output.layoutCheck
  if (typeof check === "object" && check !== null && !Array.isArray(check)) {
    const screenshots = Array.isArray(check.screenshots) ? check.screenshots.map(String) : []
    const kind = output.kind
    if (typeof check.skipped === "string" && kind === "video") {
      lines.push(
        `The video check did not run: ${check.skipped}. Check it yourself before you reply: run hyperframes check and hyperframes snapshot on its folder, and look at the contact sheet (video.md, Check).`
      )
    } else if (typeof check.skipped === "string") {
      lines.push(
        `The layout check did not run: ${check.skipped}. ${
          kind === "page"
            ? "Read index.html and its scripts closely."
            : kind === "canvas"
              ? "Read each board's HTML closely."
              : kind === "document"
                ? "Read document.html and its stylesheets closely: what fits the paper, and where each page breaks."
                : "Read index.html slide by slide."
        }`
      )
    } else if (kind === "video") {
      lines.push(
        screenshots.length > 0
          ? videoShots(screenshots, Array.isArray(check.frames) ? check.frames : [])
          : "The video check took no frames. Look at it yourself before you reply: run hyperframes snapshot on its folder, with a timeoutMs of a few minutes, and read the contact sheet (video.md, Check)."
      )
    } else if (screenshots.length > 0) {
      const directory = posix.dirname(screenshots[0] ?? "")
      lines.push(
        kind === "page"
          ? `Layout check: the page as the reader sees it, in light mode or the mode its theme.json pins, is ${directory}/desktop.png at 1280px and ${directory}/phone.png at 390px, each its top 4000px. Open them with read, fix what the warnings name, and update the artifact.`
          : kind === "canvas"
            ? `Layout check: each board as the reader sees it, at its own size, in light mode or the mode its theme.json pins, is ${directory}/<id>.png (${screenshots.length} boards). Open them with read, fix what the warnings name, and update the artifact.${
                typeof check.overview === "string"
                  ? ` Open ${check.overview} to see the canvas as it opens, fitted to a 1440×900 window, and check that it reads at that zoom.`
                  : ""
              }`
            : kind === "document"
              ? documentShots(
                  directory,
                  screenshots,
                  typeof check.pages === "number" ? check.pages : undefined
                )
              : `Layout check: each slide as the reader sees it, in light mode or the mode its theme.json pins, is ${directory}/slide-NN.png (${screenshots.length} slides). Open them with read, fix what the warnings name, and update the artifact.`
      )
    }
  }
  return lines.join("\n")
}

function parsePublishArtifactInput(value: unknown): PublishArtifactToolInput {
  const input = inputObject(value, CREATE_TOOL, ["path", "title", "kind", "id", "attachments"])
  const kind = input.kind === undefined || input.kind === null ? undefined : input.kind
  if (kind !== undefined && !ARTIFACT_KINDS.includes(kind as ArtifactKind)) {
    throw publishError(CREATE_TOOL, `kind must be one of ${ARTIFACT_KINDS.join(", ")}`)
  }
  if (input.id !== undefined && input.id !== null && typeof input.id !== "string") {
    throw publishError(CREATE_TOOL, "id must be an artifact id such as art_k3m9q2x7tp")
  }
  // What a model sends for "no id": nothing, an empty string, or the word.
  const id = typeof input.id === "string" ? input.id.trim() : ""
  const noId = id === "" || /^(null|none|undefined)$/i.test(id)
  if (!noId && !isArtifactId(id)) {
    throw publishError(
      CREATE_TOOL,
      `id must be an artifact id such as art_k3m9q2x7tp. $SIXB_ARTIFACTS lists this conversation's artifacts; to create a new one, leave out id and pass its kind`
    )
  }
  if (noId && kind === undefined) {
    throw publishError(
      CREATE_TOOL,
      "pass kind to publish a new artifact, or the id of one to update it"
    )
  }
  const path = pathInput(input.path, CREATE_TOOL)
  const title = titleInput(input.title, CREATE_TOOL)
  const attachments = attachmentsInput(input.attachments)
  // With an id, a kind is ignored: an update keeps the artifact's, and a model that sends every
  // field, as strict mode has it, fills one in.
  return {
    path,
    title,
    target: noId ? { kind: kind as ArtifactKind } : { artifactId: id },
    ...(attachments.length === 0 ? {} : { attachments }),
  }
}

function attachmentsInput(value: unknown): { readonly path: string; readonly key: string }[] {
  if (value === undefined || value === null) return []

  const invalid = () =>
    publishError(
      CREATE_TOOL,
      "attachments must be a list of { path, key }: its path in the artifact, and its key in $SIXB_ATTACHMENTS"
    )
  if (!Array.isArray(value)) throw invalid()
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw invalid()

    const { path, key } = item as Record<string, unknown>
    if (typeof path !== "string" || !path.trim() || typeof key !== "string" || !key.trim()) {
      throw invalid()
    }
    return { path, key }
  })
}

function parseOpenArtifactInput(value: unknown): OpenArtifactToolInput {
  const input = inputObject(value, OPEN_TOOL, ["id"])
  const id = typeof input.id === "string" ? input.id.trim() : ""
  if (!isArtifactId(id)) {
    throw publishError(OPEN_TOOL, "id must be an artifact id such as art_k3m9q2x7tp")
  }
  return { id }
}

function inputObject(
  value: unknown,
  tool: ArtifactToolName,
  keys: readonly string[]
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw publishError(tool, "input must be an object")
  }
  const input = value as Record<string, unknown>
  const unknownKey = Object.keys(input).find((key) => !keys.includes(key))
  if (unknownKey) throw publishError(tool, `input has an unknown property '${unknownKey}'`)
  return input
}

function pathInput(value: unknown, tool: ArtifactToolName): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw publishError(tool, "path must be a file or directory in the sandbox")
  }
  return value
}

function titleInput(value: unknown, tool: ArtifactToolName): string {
  if (typeof value !== "string") throw publishError(tool, "title must be text")
  return value
}

/** Refusals the Agent can act on become its error text; anything else stays internal. */
function toPublishError(error: unknown, tool: ArtifactToolName, path?: string): unknown {
  if (error instanceof SandboxFileError) {
    if (error.reason === "not_found" && path !== undefined) {
      return publishError(tool, `there is no file or directory at '${path}'`)
    }
    return publishError(tool, path === undefined ? error.message : `'${path}': ${error.message}`)
  }
  if (error instanceof ArtifactRequestError) {
    return publishError(tool, error.message.replace(/^\[Sixb\] /, ""))
  }
  return error
}

function publishError(tool: ArtifactToolName, message: string): AgentToolPublicError {
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`
  return new AgentToolPublicError(`[SixbAgent] ${tool} refused: ${sentence}`)
}

/**
 * Where a video's contact sheets are, and which scene each of their frames shows: `1–3 intro,
 * 4–6 demo`, as each sheet numbers its own frames from 1.
 */
function videoShots(sheets: readonly string[], frames: readonly JsonValue[]): string {
  const scenes = frames.map((frame) =>
    typeof frame === "object" && frame !== null && !Array.isArray(frame) ? String(frame.scene) : ""
  )

  const legends = sheets.map((sheet, page) => {
    const shown = scenes.slice(page * VIDEO_SHEET_FRAMES, (page + 1) * VIDEO_SHEET_FRAMES)
    const runs: { scene: string; first: number; last: number }[] = []
    shown.forEach((scene, index) => {
      const run = runs.at(-1)
      if (run?.scene === scene) run.last = index + 1
      else runs.push({ scene, first: index + 1, last: index + 1 })
    })

    const legend = runs
      .map(({ scene, first, last }) => `${first === last ? first : `${first}–${last}`} ${scene}`)
      .join(", ")
    return `${sheet} (${legend})`
  })

  const directory = posix.dirname(sheets[0] ?? "")
  const where =
    sheets.length === 1
      ? `Its contact sheet is ${legends[0]}`
      : `Its contact sheets are ${legends.join("; ")}`
  return `Video check: HyperFrames checked the files its export renders. ${where}: ${frames.length} frames, numbered by scene on each sheet, each also a PNG at full size in ${directory}/. Open each contact sheet with read and look at every frame as a viewer would, fix what the warnings name and what you see, and update the artifact.`
}

/**
 * Where a designed document's screenshots are: its pages as they print, or its one sheet when it
 * has no paper, and the top of it on a phone.
 */
function documentShots(
  directory: string,
  screenshots: readonly string[],
  pages: number | undefined
): string {
  const shot = screenshots.filter((each) => posix.basename(each).startsWith("page-")).length
  const phone = ` ${directory}/phone.png is its top 4000px on a phone (390px), where it shows as one sheet: check that nothing runs off the side.`
  if (shot === 0) {
    return `Layout check: the document as one sheet is ${directory}/document.png. It has no paper, so no pages: give its stylesheet an @page rule with a size to print it.${phone} Open them with read, fix what the warnings name, and update the artifact.`
  }
  const count = pages ?? shot
  return `Layout check: each page as it prints is ${directory}/page-NN.png (${count} pages${count > shot ? `, the first ${shot} shot` : ""}).${phone} Open them with read, check where each page breaks and that nothing is cut off, fix what the warnings name, and update the artifact.`
}
