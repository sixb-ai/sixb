import type { VideoOutline } from "@sixb/core/artifacts"
import { cn } from "@sixb/ui/lib/utils"
import { MessageSquarePlus, X } from "lucide-react"
import { useCallback, useMemo, useState } from "react"
import { commentsContext } from "../comments-context"
import { useArtifactMessages } from "../messages"
import { useAgentDraft, useArtifactView } from "../view-context"
import {
  type ArtifactCommentAnchor,
  type CommentThread,
  useArtifactComments,
  useCommentAuthors,
} from "./comments"
import type { CommentFilter } from "./panel"

// Commenting on an artifact, whatever its kind places a comment on: whether the reader is placing
// one, the thread open in the panel, and which threads it lists. A kind adds where its comments go,
// a canvas's boards or a video's instants, and posts them with `add`.

/** What a new comment is about, as its kind places it; the artifact's revision is added. */
export type CommentPlace = Omit<Partial<ArtifactCommentAnchor>, "revision">

export function useArtifactCommenting({
  artifactId,
  kind,
  title,
  revision,
  outline,
}: {
  /** The artifact commented on; null where its comments are not shown, as on an older version. */
  readonly artifactId: string | null
  readonly kind: "canvas" | "video"
  readonly title: string
  readonly revision: number
  /** The video's version shown, which places each comment's instant as the Agent reads it. */
  readonly outline?: VideoOutline
}) {
  const messages = useArtifactMessages().comments
  const access = useArtifactView()?.access ?? "read"
  const agentDraft = useAgentDraft()
  const comments = useArtifactComments(artifactId, access)
  const { threads, create } = comments
  const nameOf = useCommentAuthors()

  const [commenting, setCommenting] = useState(false)
  const [panel, setPanel] = useState(false)
  const [filter, setFilter] = useState<CommentFilter>("open")
  const [active, setActive] = useState<string | null>(null)

  /** Posts a new comment there, and opens the panel at it. */
  const add = useCallback(
    async (place: CommentPlace, body: string) => {
      const created = await create({ body, anchor: { ...place, revision } })
      setActive(created.id)
      setFilter("open")
      setPanel(true)
    },
    [create, revision]
  )

  /** Leaves a thread that is no longer where it was, and its pin with it. */
  const leave = useCallback(
    (thread: CommentThread) =>
      setActive((current) => (current === thread.comment.id ? null : current)),
    []
  )

  // Sent to the Agent, the comments go as context of the reader's message, a chip they read as
  // words; the sentence that asks for them is theirs to change.
  const send = useMemo(
    () =>
      agentDraft && artifactId
        ? (chosen: readonly CommentThread[]) => {
            if (chosen.length === 0) return
            const { context } = commentsContext({
              artifactId,
              kind,
              title,
              label: (count) => messages.contextLabel(count, title),
              threads: chosen,
              ...(outline ? { outline } : {}),
            })
            agentDraft({ text: messages.askAgent, context })
          }
        : null,
    [agentDraft, messages, title, artifactId, kind, outline]
  )

  /** A thread's pin, as the panel and the pins name it. */
  const pinLabel = useCallback(
    (thread: CommentThread) =>
      messages.pin(thread.number, nameOf(thread.comment)?.name ?? messages.someone),
    [messages, nameOf]
  )

  return {
    enabled: artifactId !== null,
    comments,
    /** The threads, in the order the kind lists them: by default, as they were started. */
    threads,
    open: threads.filter((thread) => !thread.comment.resolvedAt).length,
    nameOf,
    pinLabel,
    commenting,
    setCommenting,
    panel,
    setPanel,
    filter,
    setFilter,
    active,
    setActive,
    add,
    leave,
    send,
  }
}

export type ArtifactCommenting = ReturnType<typeof useArtifactCommenting>

/** Whether a thread is among those the panel lists: the open ones, or those resolved. */
export function listed(thread: CommentThread, filter: CommentFilter): boolean {
  return Boolean(thread.comment.resolvedAt) === (filter === "resolved")
}

/**
 * Says, while the reader is placing a comment, what a click places it on, and how to stop: Esc,
 * or under a finger, which has no keys, a close mark.
 */
export function CommentModeHint({
  hint,
  onExit,
}: {
  readonly hint: string
  readonly onExit: () => void
}) {
  const messages = useArtifactMessages().comments
  const touch = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches
  return (
    <div
      role="status"
      className="pointer-events-auto flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-border bg-background/95 py-1 pr-1 pl-3 text-xs text-muted-foreground shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_24px_-12px_rgb(0_0_0/0.25)] backdrop-blur motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1"
    >
      <MessageSquarePlus className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
      <span className="min-w-0 truncate">{hint}</span>
      <button
        type="button"
        onClick={onExit}
        aria-label={messages.exit}
        title={messages.exit}
        className={cn(
          "shrink-0 rounded-full border border-border bg-muted text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
          touch
            ? "flex size-6 items-center justify-center [&_svg]:size-3.5"
            : "px-1.5 font-mono text-[10px] leading-4 font-medium"
        )}
      >
        {touch ? <X aria-hidden="true" /> : "Esc"}
      </button>
    </div>
  )
}
