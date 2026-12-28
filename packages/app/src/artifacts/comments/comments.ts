import {
  type AddArtifactCommentData,
  addArtifactComment,
  deleteArtifactComment,
  editArtifactComment,
  isSixbApiError,
  type ListArtifactCommentsResponse,
  resolveArtifactComment,
} from "@sixb/client"
import {
  getAuthSessionOptions,
  listArtifactCommentsOptions,
  listArtifactCommentsQueryKey,
} from "@sixb/client/hooks"
import { type QueryClient, useQuery } from "@tanstack/react-query"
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

/**
 * The comments on an artifact, as threads. They are read again whenever someone changes one, as
 * `useArtifactUpdates` hears it on the events socket.
 */
export function useArtifactComments(artifactId: string | null): {
  readonly threads: readonly CommentThread[]
  readonly loading: boolean
  readonly failed: boolean
} {
  const query = useQuery({
    ...listArtifactCommentsOptions({ path: { artifactId: artifactId ?? "" } }),
    enabled: artifactId !== null,
    retry: false,
  })

  const comments = query.data?.comments ?? NO_COMMENTS
  const threads = useMemo(() => commentThreads(comments), [comments])
  return { threads, loading: query.isLoading, failed: query.isError }
}

function commentsKey(artifactId: string) {
  return listArtifactCommentsQueryKey({ path: { artifactId } })
}

/** Changes the cached comments of an artifact, as a change the reader made shows at once. */
function updateCached(
  queries: QueryClient,
  artifactId: string,
  update: (comments: readonly ArtifactComment[]) => readonly ArtifactComment[]
): void {
  queries.setQueryData<ListArtifactCommentsResponse>(commentsKey(artifactId), (current) =>
    current ? { ...current, comments: [...update(current.comments)] } : current
  )
}

/** Shows a comment as the API answered it, once changed. */
function replaceCached(queries: QueryClient, artifactId: string, changed: ArtifactComment): void {
  updateCached(queries, artifactId, (comments) =>
    comments.map((comment) => (comment.id === changed.id ? changed : comment))
  )
}

/** Adds a comment, or a reply, as the reader; it shows in the panel as soon as it is taken. */
export async function addComment(
  queries: QueryClient,
  artifactId: string,
  body: AddArtifactCommentData["body"]
): Promise<ArtifactComment> {
  try {
    const { data } = await addArtifactComment({
      path: { artifactId },
      body,
      throwOnError: true,
    })
    updateCached(queries, artifactId, (comments) =>
      comments.some((comment) => comment.id === data.id) ? comments : [...comments, data]
    )
    return data
  } catch (error) {
    throw commentError(error)
  }
}

/** Replaces the words of a comment the reader wrote. */
export async function editComment(
  queries: QueryClient,
  artifactId: string,
  commentId: string,
  body: string
): Promise<void> {
  try {
    const { data } = await editArtifactComment({
      path: { artifactId, commentId },
      body: { body },
      throwOnError: true,
    })
    replaceCached(queries, artifactId, data)
  } catch (error) {
    throw commentError(error)
  }
}

/** Marks a comment resolved, or opens it again. */
export async function resolveComment(
  queries: QueryClient,
  artifactId: string,
  commentId: string,
  resolved: boolean
): Promise<void> {
  try {
    const { data } = await resolveArtifactComment({
      path: { artifactId, commentId },
      body: { resolved },
      throwOnError: true,
    })
    replaceCached(queries, artifactId, data)
  } catch (error) {
    throw commentError(error)
  }
}

/** Deletes a comment and its replies. */
export async function deleteComment(
  queries: QueryClient,
  artifactId: string,
  commentId: string
): Promise<void> {
  try {
    await deleteArtifactComment({ path: { artifactId, commentId }, throwOnError: true })
    updateCached(queries, artifactId, (comments) =>
      comments.filter((comment) => comment.id !== commentId && comment.parentId !== commentId)
    )
  } catch (error) {
    throw commentError(error)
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

/**
 * Whether the reader may resolve or delete a comment: its author, or whoever may change the
 * artifact, as the API decides.
 */
export function canManageComment(
  comment: Pick<ArtifactComment, "author">,
  access: "owner" | "update" | "read",
  userId: string | null
): boolean {
  if (access === "owner" || access === "update") return true
  return comment.author.type === "user" && comment.author.id === userId
}

/**
 * Whom the API takes the reader's comments to be from: them, or, where nobody signs in, the
 * project. Null for a shared link's guest, who changes no comment once it is posted.
 */
export function useCommentWriter(): Pick<ArtifactComment["author"], "type" | "id"> | null {
  const { data } = useQuery({ ...getAuthSessionOptions(), staleTime: Number.POSITIVE_INFINITY })
  const guest = useSharedGuest()

  return useMemo(() => {
    if (guest || !data) return null
    if (data.authenticated) return { type: "user", id: data.user.id }
    return data.authEnabled ? null : { type: "system", id: "system" }
  }, [data, guest])
}

/**
 * Whether the reader may edit a comment's words: only who wrote it, as the API decides. One the
 * Agent wrote for them stays as it wrote it.
 */
export function canEditComment(
  { author, origin }: Pick<ArtifactComment, "author" | "origin">,
  writer: ReturnType<typeof useCommentWriter>
): boolean {
  return author.type === writer?.type && author.id === writer.id && !origin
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
