import {
  addArtifactComment,
  type AddArtifactCommentData,
  deleteArtifactComment,
  isSixbApiError,
  type ListArtifactCommentsResponse,
  resolveArtifactComment,
  updateArtifactComment,
  type UpdateArtifactCommentData,
} from "@sixb/client"
import {
  getAuthSessionOptions,
  listArtifactCommentsOptions,
  listArtifactCommentsQueryKey,
} from "@sixb/client/hooks"
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo } from "react"
import { useCurrentUser } from "../../session"
import { useSharedGuest } from "../../shared-session"
import { useArtifactMessages } from "../messages"

// The comments on an artifact: read once, kept in step as anyone adds, edits, resolves or deletes one
// by the `artifact.commented` events the viewer follows, and changed in place by the reader's own
// actions, so the panel answers at once.

export type ArtifactComment = ListArtifactCommentsResponse["comments"][number]
export type ArtifactCommentAnchor = ArtifactComment["anchor"]

/** A comment and its replies, oldest first. */
export interface CommentThread {
  readonly comment: ArtifactComment
  readonly replies: readonly ArtifactComment[]
  /** Its place among the artifact's threads, from 1, as its pin shows it. */
  readonly number: number
}

/** Why a comment action failed, in the reader's terms. */
export type CommentFailure = "full" | "invalid" | "notAllowed" | "gone" | "failed" | "name"

export class CommentActionError extends Error {
  readonly name = "CommentActionError"

  constructor(readonly failure: CommentFailure) {
    super(`[SixbApp] The comment action failed: ${failure}.`)
  }
}

/** The threads of these comments, in the order they were started; replies under each. */
export function commentThreads(comments: readonly ArtifactComment[]): CommentThread[] {
  const replies = new Map<string, ArtifactComment[]>()
  for (const comment of comments) {
    if (!comment.parentId) continue
    const list = replies.get(comment.parentId) ?? []
    list.push(comment)
    replies.set(comment.parentId, list)
  }

  return comments
    .filter((comment) => !comment.parentId)
    .map((comment, index) => ({
      comment,
      replies: replies.get(comment.id) ?? [],
      number: index + 1,
    }))
}

const NO_COMMENTS: readonly ArtifactComment[] = []

/** An artifact's comments, as the reader reads and changes them. */
export interface ArtifactComments {
  readonly threads: readonly CommentThread[]
  readonly loading: boolean
  readonly failed: boolean
  /** Adds a comment, or, with `parentId`, a reply. */
  create(input: AddArtifactCommentData["body"]): Promise<ArtifactComment>
  /** Replaces a comment's words. */
  update(commentId: string, input: UpdateArtifactCommentData["body"]): Promise<ArtifactComment>
  resolve(commentId: string): Promise<ArtifactComment>
  /** Opens a resolved comment again. */
  reopen(commentId: string): Promise<ArtifactComment>
  /** Deletes a comment and its replies. */
  delete(commentId: string): Promise<void>
  /** What the reader may do to a comment, as the API decides. */
  readonly can: {
    /** Change its words: only who wrote it. One the Agent wrote for them stays as it wrote it. */
    edit(comment: Pick<ArtifactComment, "author" | "origin">): boolean
    /** Resolve, reopen or delete it: its author, or whoever may change the artifact. */
    manage(comment: Pick<ArtifactComment, "author">): boolean
  }
}

/**
 * The comments on an artifact the reader has this access to. They are read again whenever someone
 * changes one, as `useArtifactUpdates` hears it on the events socket; the reader's own changes show
 * as soon as the API takes them, and throw a `CommentActionError` when it does not. Without an
 * artifact, there are none, and nothing changes them.
 */
export function useArtifactComments(
  artifactId: string | null,
  access: "owner" | "update" | "read"
): ArtifactComments {
  const queries = useQueryClient()
  const query = useQuery({
    ...listArtifactCommentsOptions({ path: { artifactId: artifactId ?? "" } }),
    enabled: artifactId !== null,
    retry: false,
  })

  const comments = query.data?.comments ?? NO_COMMENTS
  const threads = useMemo(() => commentThreads(comments), [comments])
  const actions = useMemo(() => commentActions(queries, artifactId), [queries, artifactId])

  const writer = useCommentWriter()
  const can = useMemo<ArtifactComments["can"]>(() => {
    const wrote = ({ author }: Pick<ArtifactComment, "author">) =>
      author.type === writer?.type && author.id === writer.id

    return {
      edit: (comment) => wrote(comment) && !comment.origin,
      manage: (comment) => access !== "read" || wrote(comment),
    }
  }, [writer, access])

  return useMemo(
    () => ({ threads, loading: query.isLoading, failed: query.isError, ...actions, can }),
    [threads, query.isLoading, query.isError, actions, can]
  )
}

/**
 * Whom the API takes the reader's comments to be from: them, or, where nobody signs in, the
 * project. Null for a shared link's guest, who changes no comment once it is posted.
 */
function useCommentWriter(): Pick<ArtifactComment["author"], "type" | "id"> | null {
  const { data } = useQuery({ ...getAuthSessionOptions(), staleTime: Number.POSITIVE_INFINITY })
  const guest = useSharedGuest()

  return useMemo(() => {
    if (guest || !data) return null
    if (data.authenticated) return { type: "user", id: data.user.id }
    return data.authEnabled ? null : { type: "system", id: "system" }
  }, [data, guest])
}

/** The changes a reader makes to an artifact's comments, each shown once the API took it. */
function commentActions(
  queries: QueryClient,
  artifactId: string | null
): Pick<ArtifactComments, "create" | "update" | "resolve" | "reopen" | "delete"> {
  /** Sends a change, then shows what the API answered in the comments read. */
  const send = async <T>(
    request: (artifactId: string) => Promise<{ readonly data: T }>,
    show: (comments: readonly ArtifactComment[], answer: T) => readonly ArtifactComment[]
  ): Promise<T> => {
    if (artifactId === null) throw new CommentActionError("gone")

    try {
      const { data } = await request(artifactId)
      queries.setQueryData<ListArtifactCommentsResponse>(
        listArtifactCommentsQueryKey({ path: { artifactId } }),
        (current) =>
          current ? { ...current, comments: [...show(current.comments, data)] } : current
      )
      return data
    } catch (error) {
      throw commentError(error)
    }
  }

  const replaced = (comments: readonly ArtifactComment[], changed: ArtifactComment) =>
    comments.map((comment) => (comment.id === changed.id ? changed : comment))

  const mark = (commentId: string, resolved: boolean) =>
    send(
      (artifactId) =>
        resolveArtifactComment({
          path: { artifactId, commentId },
          body: { resolved },
          throwOnError: true,
        }),
      replaced
    )

  return {
    create: (body) =>
      send(
        (artifactId) => addArtifactComment({ path: { artifactId }, body, throwOnError: true }),
        // Its event may have had the comments read again first.
        (comments, created) =>
          comments.some((comment) => comment.id === created.id) ? comments : [...comments, created]
      ),

    update: (commentId, body) =>
      send(
        (artifactId) =>
          updateArtifactComment({
            path: { artifactId, commentId },
            body,
            throwOnError: true,
          }),
        replaced
      ),

    resolve: (commentId) => mark(commentId, true),

    reopen: (commentId) => mark(commentId, false),

    delete: async (commentId) => {
      await send(
        (artifactId) =>
          deleteArtifactComment({ path: { artifactId, commentId }, throwOnError: true }),
        (comments) =>
          comments.filter((comment) => comment.id !== commentId && comment.parentId !== commentId)
      )
    },
  }
}

function commentError(error: unknown): CommentActionError {
  if (!isSixbApiError(error)) return new CommentActionError("failed")
  switch (error.code) {
    case "comments_full":
      return new CommentActionError("full")
    case "invalid_comment":
      return new CommentActionError("invalid")
    case "name_required":
    case "invalid_name":
      return new CommentActionError("name")
    case "not_allowed":
      return new CommentActionError("notAllowed")
    case "comment_not_found":
    case "artifact_not_found":
      return new CommentActionError("gone")
    default:
      return new CommentActionError("failed")
  }
}

/** Who wrote a comment, as the panel says it. */
export interface CommentAuthor {
  readonly name: string
  readonly you: boolean
  /** The Agent wrote it, for its author. */
  readonly agent?: boolean
  /** A shared link's visitor wrote it, under a name nobody vouches for. */
  readonly guest?: boolean
}

/**
 * Who wrote a comment: the reader themselves, else the name the API gives its author, and the
 * Agent for them when its run wrote it. A shared link's guest is marked as one, for everyone, and
 * is "you" to themselves. A guest never learns a member's email: one without a profile name is a
 * team member to them, as on the canvas's presence. Null for an author the project cannot name.
 */
export function useCommentAuthors(): (
  comment: Pick<ArtifactComment, "author" | "authorName" | "origin">
) => CommentAuthor | null {
  const user = useCurrentUser()
  const guest = useSharedGuest()
  const all = useArtifactMessages()
  const messages = all.comments
  const unnamed = guest ? all.live.teamMember : null

  return ({ author, authorName, origin }) => {
    if (author.type === "guest") {
      const name = authorName ?? messages.guest
      return { name, you: author.id === guest?.id, guest: true }
    }

    const own = author.type === "user" && author.id === user?.id
    if (origin) {
      const name = own ? messages.you.toLowerCase() : (authorName ?? unnamed ?? messages.someone)
      return { name: messages.agentFor(name), you: false, agent: true }
    }
    if (own) return { name: user.displayName ?? user.email ?? authorName ?? "", you: true }
    const name = authorName ?? unnamed
    return name ? { name, you: false } : null
  }
}
