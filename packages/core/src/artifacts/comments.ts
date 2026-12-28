import type { Principal } from "../auth"
import { principalsEqual } from "../auth"
import { writeWithEvents } from "../events/log-entries"
import type { EventDraft } from "../events/types"
import { ArtifactStorageError } from "../storage/artifacts/errors"
import type {
  ArtifactCommentAnchor,
  ArtifactCommentAuthor,
  ArtifactCommentRecord,
  ArtifactOrigin,
  ArtifactRecord,
  ArtifactStorage,
} from "../storage/artifacts/types"
import type { ArtifactAccess } from "./access"
import { videoSceneAt } from "./comment-place"
import { ArtifactRequestError } from "./errors"
import { artifactCommentedEvent } from "./events"
import { createArtifactCommentId } from "./ids"
import { ARTIFACT_COMMENT_LIMITS } from "./limits"
import type { ArtifactOutline } from "./outline"

// Comments on an artifact: whoever reads it reads and adds them, a shared link's guest included;
// their author, or whoever may change the artifact, resolves or deletes them, and only the latter a
// guest's. Only the member who wrote one edits its words: nobody puts words in another's mouth.
// Each change is announced to its readers.
//
// A thread is the team's unless a guest started it. A guest reads only the threads started by a
// guest of the same link, themselves or whoever else opened it, with every reply, a member's
// included: the team's threads are missing to them, as if there were none.

/** A comment to add, or a reply. */
export interface ArtifactCommentInput {
  /** Plain text. */
  readonly body: string
  /**
   * What it is about: a canvas's board by its item id, an element of the board by the address
   * `boardElements` gives it, with its first words as `label`; a video's instant in its latest
   * version, `at`, and the scene playing then, or a scene; or, without, the artifact. At the
   * revision its author saw, the artifact's by default. A reply is about what it replies to.
   */
  readonly anchor?: ArtifactCommentPlaceInput
  /** The comment this one replies to. */
  readonly parentId?: string
  /** The Agent's run that writes it for the caller, and that run's conversation. */
  readonly origin?: ArtifactOrigin
}

/**
 * Where a new comment is, as its author names it: a video's instant from its start, which the
 * comment keeps as an offset into the scene playing it.
 */
export type ArtifactCommentPlaceInput = Partial<Omit<ArtifactCommentAnchor, "offset">>

/** The comments on the artifacts the caller reaches. */
export interface ArtifactCommentsRuntime {
  /**
   * Every comment and reply the caller reads, oldest first: a shared link's guest, only its link's
   * threads. `null` when the caller cannot read the artifact.
   */
  list(artifactId: string): Promise<ArtifactCommentRecord[] | null>
  /** One comment, or reply, among those `list` returns; `null` for any other. */
  getById(artifactId: string, commentId: string): Promise<ArtifactCommentRecord | null>
  /**
   * Adds a comment, or a reply, authored by the caller, who must read the artifact. A shared link's
   * guest writes it under the name they gave, and is refused with `name_required` until they give
   * one. Throws `invalid_comment` for words or an anchor that will not do, `comment_not_found` for
   * a reply to no comment the caller reads, and `comments_full`.
   */
  create(artifactId: string, input: ArtifactCommentInput): Promise<ArtifactCommentRecord>
  /**
   * Replaces a comment's words, by whoever wrote them: anyone else, whoever may change the artifact
   * included, is refused with `not_allowed`, as is every guest, and the author of a comment the
   * Agent wrote for them. The same words change nothing. Throws `invalid_comment` for words that
   * will not do, and `comment_not_found`.
   */
  update(
    artifactId: string,
    commentId: string,
    input: Pick<ArtifactCommentInput, "body">
  ): Promise<ArtifactCommentRecord>
  /**
   * Marks a comment resolved. Its author or whoever may change the artifact may: anyone else, and
   * every guest, is refused with `not_allowed`, or `comment_not_found` for a comment they do not
   * read.
   */
  resolve(artifactId: string, commentId: string): Promise<ArtifactCommentRecord>
  /** Opens a resolved comment again, as `resolve` allows. */
  reopen(artifactId: string, commentId: string): Promise<ArtifactCommentRecord>
  /** Deletes a comment and its replies, as `resolve` allows. */
  delete(artifactId: string, commentId: string): Promise<void>
}

/** An element's address, as `boardElements` writes it, and the longest one a comment keeps. */
const ELEMENT_ADDRESS = /^body(>[a-z][a-z0-9-]*:\d+)*$/
const MAX_ELEMENT_ADDRESS_LENGTH = 1024

export function createArtifactCommentsRuntime(input: {
  readonly projectId: string
  readonly storage: () => ArtifactStorage
  /** Where a comment and the event that tells of it are written together. */
  readonly transactions: Pick<Storage, "transaction">
  /** Who writes a comment the caller adds. */
  readonly author: () => Promise<ArtifactCommentAuthor>
  /** Who edits, resolves or deletes one; throws `not_allowed` for a caller who never may. */
  readonly manager: () => Principal
  /**
   * For a shared link's guest, the link they came through, by its grant: they read only the
   * threads its guests started. Without it, a member reads every thread.
   */
  readonly guest?: { readonly grantId?: string }
  readonly reach: (
    artifactId: string
  ) => Promise<{ readonly artifact: ArtifactRecord; readonly access: ArtifactAccess } | null>
}): ArtifactCommentsRuntime {
  const { projectId, guest } = input

  /** Changes a comment and logs what tells of it: the two go together or not. */
  const write = <T>(
    change: (comments: ArtifactStorage) => Promise<T>,
    event: (changed: T) => EventDraft | null
  ): Promise<T> =>
    writeWithEvents(
      { projectId, storage: input.transactions },
      (tx) => {
        if (!tx.artifacts) throw new Error("[Sixb] Storage transactions hold no artifacts.")
        return change(tx.artifacts)
      },
      (changed) => {
        const told = event(changed)
        return told ? [told] : []
      }
    )

  /** The thread a comment is in: the comment itself, or the one it replies to. */
  const threadOf = (comment: ArtifactCommentRecord) =>
    comment.parentId === undefined
      ? Promise.resolve(comment)
      : input
          .storage()
          .getComment({ projectId, artifactId: comment.artifactId, id: comment.parentId })

  /** Whether the caller reads this thread: a member every one, a guest only its link's. */
  const reads = (thread: ArtifactCommentRecord | null): thread is ArtifactCommentRecord =>
    thread !== null &&
    (!guest || (guest.grantId !== undefined && threadLink(thread) === guest.grantId))

  /** The artifact the caller reads; refused with why otherwise. */
  const readable = async (artifactId: string) => {
    const reached = await input.reach(artifactId)
    if (!reached) throw notFound(artifactId)
    if (reached.access === "none") {
      throw new ArtifactRequestError(
        "not_shared",
        `[Sixb] Artifact '${artifactId}' is not shared with you.`
      )
    }
    return reached
  }

  /** A comment with its thread; null when there is none, or in a thread the caller does not read. */
  const find = async (artifactId: string, commentId: string) => {
    const comment = await input.storage().getComment({ projectId, artifactId, id: commentId })
    const thread = comment ? await threadOf(comment) : null
    return comment && reads(thread) ? { comment, thread } : null
  }

  /**
   * A comment the caller is about to change, with its thread, and whether they wrote it. One they
   * do not read is missing; a caller who manages none, as a guest, is refused.
   */
  const changeable = async (artifactId: string, commentId: string) => {
    const { access } = await readable(artifactId)
    const found = await find(artifactId, commentId)
    if (!found) throw commentNotFound(artifactId, commentId)

    const { comment, thread } = found
    const manager = input.manager()
    const authored = comment.author.type !== "guest" && principalsEqual(comment.author, manager)
    return { access, comment, thread, authored }
  }

  /** A comment the caller may resolve or delete: theirs, or one on an artifact they may change. */
  const managed = async (artifactId: string, commentId: string) => {
    const { access, comment, thread, authored } = await changeable(artifactId, commentId)

    // A guest's comment is managed by those who may change the artifact, never by a guest.
    const changes = access === "owner" || access === "update"
    if (!changes && !authored) {
      throw new ArtifactRequestError(
        "not_allowed",
        "[Sixb] Only a comment's author, or whoever may change the artifact, resolves or deletes it."
      )
    }
    return { comment, thread }
  }

  /** Marks a comment resolved now, by the caller, or opens it again. */
  const mark = async (artifactId: string, commentId: string, action: "resolved" | "reopened") => {
    const { thread } = await managed(artifactId, commentId)
    const by = input.manager()
    const marked = await write(
      (comments) =>
        comments.resolveComment({
          projectId,
          artifactId,
          id: commentId,
          resolved: action === "resolved" ? { at: new Date(), by } : null,
        }),
      (comment) => comment && artifactCommentedEvent(comment, threadLink(thread), action)
    )
    if (!marked) throw commentNotFound(artifactId, commentId)

    return marked
  }

  return {
    async list(artifactId) {
      const reached = await input.reach(artifactId)
      if (!reached || reached.access === "none") return null

      const comments = await input.storage().listComments({ projectId, id: artifactId })
      if (!guest) return comments

      const threads = new Set(
        comments
          .filter((comment) => comment.parentId === undefined && reads(comment))
          .map((comment) => comment.id)
      )
      return comments.filter((comment) => threads.has(comment.parentId ?? comment.id))
    },

    async getById(artifactId, commentId) {
      const reached = await input.reach(artifactId)
      if (!reached || reached.access === "none") return null

      return (await find(artifactId, commentId))?.comment ?? null
    },

    async create(artifactId, comment) {
      const { artifact } = await readable(artifactId)
      const author = await input.author()
      const storage = input.storage()

      const body = checkBody(comment.body)

      // A reply is about what it replies to, in a thread the caller reads.
      let anchor: ArtifactCommentAnchor
      let parent: ArtifactCommentRecord | null = null
      if (comment.parentId !== undefined) {
        parent = await storage.getComment({ projectId, artifactId, id: comment.parentId })
        if (!reads(parent)) throw commentNotFound(artifactId, comment.parentId)
        anchor = parent.anchor
      } else {
        anchor = await checkAnchor(storage, artifact, comment.anchor ?? {})
      }

      try {
        return await write(
          (comments) =>
            comments.createComment({
              projectId,
              artifactId,
              id: createArtifactCommentId(),
              ...(comment.parentId === undefined ? {} : { parentId: comment.parentId }),
              anchor,
              body,
              author,
              ...(comment.origin ? { origin: comment.origin } : {}),
              createdAt: new Date(),
            }),
          (created) => artifactCommentedEvent(created, threadLink(parent ?? created), "created")
        )
      } catch (error) {
        throw commentRequestError(error)
      }
    },

    async update(artifactId, commentId, change) {
      const { comment, thread, authored } = await changeable(artifactId, commentId)
      if (!authored || comment.origin) {
        throw new ArtifactRequestError("not_allowed", "[Sixb] Only who wrote a comment edits it.")
      }

      const body = checkBody(change.body)
      if (body === comment.body) return comment

      const edited = await write(
        (comments) =>
          comments.updateComment({
            projectId,
            artifactId,
            id: commentId,
            body,
            editedAt: new Date(),
          }),
        (changed) => changed && artifactCommentedEvent(changed, threadLink(thread), "edited")
      )
      if (!edited) throw commentNotFound(artifactId, commentId)

      return edited
    },

    resolve: (artifactId, commentId) => mark(artifactId, commentId, "resolved"),

    reopen: (artifactId, commentId) => mark(artifactId, commentId, "reopened"),

    async delete(artifactId, commentId) {
      const { comment, thread } = await managed(artifactId, commentId)
      const deleted = await write(
        (comments) => comments.deleteComment({ projectId, artifactId, id: commentId }),
        (gone) => (gone ? artifactCommentedEvent(comment, threadLink(thread), "deleted") : null)
      )
      if (!deleted) throw commentNotFound(artifactId, commentId)
    },
  }
}

/**
 * The shared link whose guests read a thread, by its grant: the one its first comment's guest came
 * through. None for a thread a member started, which is the team's.
 */
function threadLink(thread: Pick<ArtifactCommentRecord, "author">): string | undefined {
  return thread.author.type === "guest" ? thread.author.grantId : undefined
}

/** A comment's words as they are kept: trimmed, some, and no more than it holds. */
function checkBody(words: string): string {
  const body = words.trim()
  if (body.length === 0 || body.length > ARTIFACT_COMMENT_LIMITS.maxBodyLength) {
    throw invalid(
      `A comment holds 1 to ${ARTIFACT_COMMENT_LIMITS.maxBodyLength} characters of text.`
    )
  }
  return body
}

/**
 * The anchor as it is kept: a place its artifact's latest version has, as its kind places a
 * comment, its label cut to length, and a revision the artifact has had.
 */
async function checkAnchor(
  storage: ArtifactStorage,
  artifact: ArtifactRecord,
  anchor: ArtifactCommentPlaceInput
): Promise<ArtifactCommentAnchor> {
  const revision = anchor.revision ?? artifact.revision
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > artifact.revision) {
    throw invalid(`A comment is about a revision of the artifact, 1 to ${artifact.revision}.`)
  }

  // A video's scene is named by its own label, which still names it once a version drops it.
  const { label: named, ...place } = await checkPlace(storage, artifact, anchor)
  const label = (named ?? anchor.label)
    ?.replace(/\s+/g, " ")
    .trim()
    .slice(0, ARTIFACT_COMMENT_LIMITS.maxLabelLength)
  return { ...place, ...(label ? { label } : {}), revision }
}

type CommentPlace = Omit<ArtifactCommentAnchor, "revision">

/**
 * Where on the artifact a comment is, as its kind places one: on a canvas, a board, an element of
 * it, and a point on it; on a video, an instant, its scene, and a point on the frame. A comment on
 * any other kind is about the whole artifact.
 */
async function checkPlace(
  storage: ArtifactStorage,
  artifact: ArtifactRecord,
  anchor: ArtifactCommentPlaceInput
): Promise<CommentPlace> {
  const { board, element, at, scene, point } = anchor
  const placed = [board, element, at, scene, point].some((value) => value !== undefined)
  if (!placed) return {}

  if (
    point !== undefined &&
    ![point.x, point.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)
  ) {
    throw invalid("A comment's point is on what it is about: x and y from 0 to 1.")
  }

  const latest = async () =>
    (
      await storage.getVersion({
        projectId: artifact.projectId,
        artifactId: artifact.id,
        version: artifact.latestVersion,
      })
    )?.outline

  switch (artifact.kind) {
    case "canvas":
      return checkBoardPlace(anchor, latest)
    case "video":
      return checkScenePlace(anchor, latest)
    default:
      throw invalid(
        `A comment on a ${artifact.kind} is about the whole artifact: it names no board, scene, or instant.`
      )
  }
}

/** A board the canvas's latest version shows, an element's address under it, and a point on it. */
async function checkBoardPlace(
  anchor: ArtifactCommentPlaceInput,
  latest: () => Promise<ArtifactOutline | undefined>
): Promise<CommentPlace> {
  const { board, element, point } = anchor
  if (anchor.at !== undefined || anchor.scene !== undefined) {
    throw invalid("A comment on a canvas is about a board, not an instant or a scene.")
  }

  if (element !== undefined && board === undefined) {
    throw invalid("A comment on an element names the board it is on.")
  }
  if (
    element !== undefined &&
    (element.length > MAX_ELEMENT_ADDRESS_LENGTH || !ELEMENT_ADDRESS.test(element))
  ) {
    throw invalid(`'${element}' is no element's address, as a board's elements have.`)
  }
  if (point !== undefined && board === undefined) {
    throw invalid("A comment's point is on the board it names.")
  }

  if (board !== undefined) {
    const outline = await latest()
    const shows =
      outline?.kind === "canvas" &&
      outline.items.some((item) => item.type === "board" && item.id === board)
    if (!shows) throw invalid(`The artifact shows no board '${board}'.`)
  }

  return {
    ...(board === undefined ? {} : { board }),
    ...(element === undefined ? {} : { element }),
    ...(point === undefined ? {} : { point: { x: point.x, y: point.y } }),
  }
}

/**
 * An instant within the video's latest version, a scene it has, and a point on the frame at that
 * instant: the frame changes as it plays, so a point needs its instant. An instant is kept as how
 * far into the scene playing it, the one named or else the one on screen then, so that it follows
 * the scene in later versions; one that plays no scene keeps its instant from the video's start.
 */
async function checkScenePlace(
  anchor: ArtifactCommentPlaceInput,
  latest: () => Promise<ArtifactOutline | undefined>
): Promise<CommentPlace> {
  const { at, scene, point } = anchor
  if (anchor.board !== undefined || anchor.element !== undefined) {
    throw invalid("A comment on a video is about an instant or a scene, not a board.")
  }
  if (point !== undefined && at === undefined) {
    throw invalid("A comment's point is on the frame at its instant: give it `at` too.")
  }

  const outline = await latest()
  if (outline?.kind !== "video") throw invalid("The artifact has no video to comment on.")

  if (at !== undefined && !(Number.isSafeInteger(at) && at >= 0 && at <= outline.durationMs)) {
    throw invalid(
      `A comment's instant is in the video: \`at\` is 0 to ${outline.durationMs} milliseconds.`
    )
  }
  const named = scene === undefined ? undefined : outline.scenes.find((each) => each.id === scene)
  if (scene !== undefined && !named) throw invalid(`The video has no scene '${scene}'.`)
  if (named && at !== undefined && (at < named.startMs || at > named.startMs + named.durationMs)) {
    throw invalid(
      `Scene '${named.id}' plays from ${named.startMs} to ${named.startMs + named.durationMs} milliseconds: a comment's \`at\` is in the scene it names, or names none.`
    )
  }

  const playing = named ?? (at === undefined ? undefined : videoSceneAt(outline, at))
  const instant = at === undefined ? {} : playing ? { offset: at - playing.startMs } : { at }
  return {
    ...(playing ? { scene: playing.id } : {}),
    ...(playing?.label === undefined ? {} : { label: playing.label }),
    ...instant,
    ...(point === undefined ? {} : { point: { x: point.x, y: point.y } }),
  }
}

function commentRequestError(error: unknown): unknown {
  if (!(error instanceof ArtifactStorageError)) return error
  switch (error.code) {
    case "artifact_not_found":
      return new ArtifactRequestError("artifact_not_found", error.message)
    case "comment_not_found":
      return new ArtifactRequestError("comment_not_found", error.message)
    case "artifact_comments_full":
      return new ArtifactRequestError("comments_full", error.message)
    default:
      return error
  }
}

function invalid(message: string): ArtifactRequestError {
  return new ArtifactRequestError("invalid_comment", `[Sixb] ${message}`)
}

function notFound(artifactId: string): ArtifactRequestError {
  return new ArtifactRequestError(
    "artifact_not_found",
    `[Sixb] Artifact '${artifactId}' was not found.`
  )
}

function commentNotFound(artifactId: string, commentId: string): ArtifactRequestError {
  return new ArtifactRequestError(
    "comment_not_found",
    `[Sixb] Artifact '${artifactId}' has no comment '${commentId}'.`
  )
}
