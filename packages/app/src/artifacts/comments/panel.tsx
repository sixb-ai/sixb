import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import {
  Check,
  CornerDownRight,
  Eye,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useSharedGuest } from "../../shared-session"
import { GuestBadge } from "../guest-badge"
import { useArtifactMessages } from "../messages"
import { PersonAvatar } from "../person-avatar"
import { IconButton, SidePanel } from "../side-panel"
import { useWhen } from "../use-when"
import {
  type ArtifactComment,
  CommentActionError,
  type CommentAuthor,
  type CommentThread,
} from "./comments"
import { CommentComposer } from "./composer"

// An artifact's comments, as threads: the open ones, or those resolved, each saying where it is,
// who wrote it and its replies, resolved, reopened, replied to or deleted in place, and each
// comment edited where it reads, by who wrote it. The reader picks some to send to the Agent, which
// puts them, quoted with where they are, in the message they are writing. Beside the artifact while
// it is wide, a sheet over its foot on a phone. Where a thread is, its kind says: a canvas's board
// and element, a video's instant and scene.
//
// A member is told who reads what: a reply in a guest's thread reaches the guest, and once guests
// comment on the artifact, the team's own threads are marked internal. A guest reads only their
// link's threads, as the API lists them, and is told nothing of the others.

export type CommentFilter = "open" | "resolved"

export function CommentsPanel({
  threads,
  loading,
  failed,
  filter,
  active,
  where,
  emptyHint,
  nameOf,
  canManage,
  canEdit,
  onFilter,
  onActivate,
  onReply,
  onEdit,
  onResolve,
  onDelete,
  onSend,
  onClose,
  inline = false,
}: {
  readonly threads: readonly CommentThread[]
  readonly loading: boolean
  readonly failed: boolean
  readonly filter: CommentFilter
  readonly active: string | null
  /** Where a thread is, as its artifact's kind says it. */
  readonly where: (thread: CommentThread) => ReactNode
  /** How to leave the first comment, under the empty list. */
  readonly emptyHint: ReactNode
  readonly nameOf: (comment: ArtifactComment) => CommentAuthor | null
  readonly canManage: (comment: ArtifactComment) => boolean
  readonly canEdit: (comment: ArtifactComment) => boolean
  readonly onFilter: (filter: CommentFilter) => void
  readonly onActivate: (id: string) => void
  readonly onReply: (thread: CommentThread, body: string) => Promise<void>
  readonly onEdit: (comment: ArtifactComment, body: string) => Promise<void>
  readonly onResolve: (thread: CommentThread, resolved: boolean) => Promise<void>
  readonly onDelete: (thread: CommentThread) => Promise<void>
  /** Puts these threads in the message to the Agent; none where there is no conversation. */
  readonly onSend: ((threads: readonly CommentThread[]) => void) | null
  readonly onClose: () => void
  /** Filling the room it is given, as `SidePanel` says. */
  readonly inline?: boolean
}) {
  const messages = useArtifactMessages().comments
  const open = threads.filter((thread) => !thread.comment.resolvedAt)
  const resolved = threads.filter((thread) => thread.comment.resolvedAt)
  const shown = filter === "open" ? open : resolved
  const [choosing, setChoosing] = useState(false)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [sent, setSent] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  // Guests reach the artifact once one has commented: the team's own threads then say so. A guest
  // is listed no thread of the team's.
  const member = useSharedGuest() === null
  const guestsHere = threads.some((thread) => thread.comment.author.type === "guest")

  // What is chosen stays among the threads shown.
  useEffect(() => {
    setChosen((current) => {
      const ids = new Set(shown.map((thread) => thread.comment.id))
      const kept = [...current].filter((id) => ids.has(id))
      return kept.length === current.size ? current : new Set(kept)
    })
  }, [shown])
  useEffect(() => {
    if (!sent) return
    const timer = window.setTimeout(() => setSent(false), 4000)
    return () => window.clearTimeout(timer)
  }, [sent])

  const act = async (action: () => Promise<void>) => {
    setFailure(null)
    try {
      await action()
    } catch (error) {
      setFailure(messages.failures[error instanceof CommentActionError ? error.failure : "failed"])
    }
  }

  const send = () => {
    if (!onSend) return
    onSend(shown.filter((thread) => chosen.has(thread.comment.id)))
    setChoosing(false)
    setChosen(new Set())
    setSent(true)
  }

  return (
    <SidePanel
      label={messages.panel}
      title={messages.title}
      count={open.length}
      closeLabel={messages.close}
      onClose={onClose}
      inline={inline}
      data-comments-panel=""
      actions={
        onSend && filter === "open" && open.length > 0 && !choosing ? (
          <button
            type="button"
            onClick={() => setChoosing(true)}
            className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-primary outline-none transition-colors hover:bg-[color-mix(in_oklab,var(--primary)_10%,transparent)] focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5"
          >
            <Sparkles aria-hidden="true" />
            {messages.select}
          </button>
        ) : null
      }
    >
      <div className="flex shrink-0 items-center gap-2 px-3 pb-2">
        <div
          role="group"
          aria-label={messages.filter}
          className="flex flex-1 items-center rounded-lg bg-muted/70 p-0.5"
        >
          {(["open", "resolved"] as const).map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={filter === each}
              onClick={() => {
                onFilter(each)
                setChoosing(false)
              }}
              className={cn(
                "flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                filter === each && "bg-background text-foreground shadow-sm"
              )}
            >
              {messages[each]}
              <span className="tabular-nums opacity-60">
                {(each === "open" ? open : resolved).length}
              </span>
            </button>
          ))}
        </div>
      </div>

      {choosing ? (
        <p className="m-0 shrink-0 px-4 pb-2 text-xs text-muted-foreground">
          {messages.chooseHint}
        </p>
      ) : null}
      {failure ? (
        <p role="alert" className="m-0 shrink-0 px-4 pb-2 text-xs text-destructive">
          {failure}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
        {failed ? (
          <Empty title={messages.loadFailed} />
        ) : loading ? (
          <div className="flex flex-col gap-2 p-1" aria-busy="true">
            {[0, 1].map((index) => (
              <div key={index} className="h-20 animate-pulse rounded-xl bg-muted/60" />
            ))}
          </div>
        ) : shown.length === 0 ? (
          filter === "open" ? (
            resolved.length > 0 ? (
              <Empty title={messages.emptyOpen} />
            ) : (
              <Empty title={messages.empty} hint={emptyHint} />
            )
          ) : (
            <Empty title={messages.emptyResolved} />
          )
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {shown.map((thread) => (
              <ThreadCard
                key={thread.comment.id}
                thread={thread}
                where={where(thread)}
                active={active === thread.comment.id}
                choosing={choosing}
                chosen={chosen.has(thread.comment.id)}
                nameOf={nameOf}
                guest={
                  member && thread.comment.author.type === "guest"
                    ? (nameOf(thread.comment)?.name ?? messages.guest)
                    : null
                }
                internal={guestsHere && thread.comment.author.type !== "guest"}
                manages={canManage(thread.comment)}
                canEdit={canEdit}
                onChoose={(next) =>
                  setChosen((current) => {
                    const updated = new Set(current)
                    if (next) updated.add(thread.comment.id)
                    else updated.delete(thread.comment.id)
                    return updated
                  })
                }
                onActivate={() => onActivate(thread.comment.id)}
                onReply={(body) => onReply(thread, body)}
                onEdit={onEdit}
                onResolve={(next) => act(() => onResolve(thread, next))}
                onDelete={() => act(() => onDelete(thread))}
              />
            ))}
          </ul>
        )}
      </div>

      {choosing ? (
        <footer className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => {
              setChoosing(false)
              setChosen(new Set())
            }}
            className="h-8 rounded-lg px-3 text-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {messages.cancelSelect}
          </button>
          <button
            type="button"
            disabled={chosen.size === 0}
            onClick={send}
            className="ml-auto flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground outline-none transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-40 [&_svg]:size-4"
          >
            <Sparkles aria-hidden="true" />
            {messages.send(chosen.size)}
          </button>
        </footer>
      ) : sent ? (
        <p
          role="status"
          className="m-0 flex shrink-0 items-center gap-2 border-t border-border px-4 py-2.5 text-xs text-muted-foreground"
        >
          <Check className="size-3.5 text-primary" aria-hidden="true" />
          {messages.sent}
        </p>
      ) : null}
    </SidePanel>
  )
}

function ThreadCard({
  thread,
  where,
  active,
  choosing,
  chosen,
  nameOf,
  guest,
  internal,
  manages,
  canEdit,
  onChoose,
  onActivate,
  onReply,
  onEdit,
  onResolve,
  onDelete,
}: {
  readonly thread: CommentThread
  readonly where: ReactNode
  readonly active: boolean
  readonly choosing: boolean
  readonly chosen: boolean
  readonly nameOf: (comment: ArtifactComment) => CommentAuthor | null
  /** The guest who started the thread, who reads its replies, as a member is told. */
  readonly guest: string | null
  /** The team's own thread, on an artifact guests comment on. */
  readonly internal: boolean
  readonly manages: boolean
  readonly canEdit: (comment: ArtifactComment) => boolean
  readonly onChoose: (chosen: boolean) => void
  readonly onActivate: () => void
  readonly onReply: (body: string) => Promise<void>
  readonly onEdit: (comment: ArtifactComment, body: string) => Promise<void>
  readonly onResolve: (resolved: boolean) => Promise<void>
  readonly onDelete: () => Promise<void>
}) {
  const messages = useArtifactMessages().comments
  const { comment, replies, number } = thread
  const resolved = Boolean(comment.resolvedAt)
  const [replying, setReplying] = useState(false)
  const [confirming, setConfirming] = useState(false)
  /** The comment being edited, the thread's or a reply's: one at a time. */
  const [editing, setEditing] = useState<string | null>(null)
  const card = useRef<HTMLElement | null>(null)

  // The thread its pin opened comes into view.
  useEffect(() => {
    if (active) card.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [active])

  /** How a comment of the thread is shown, and edited in its place. */
  const message = (each: ArtifactComment) => ({
    comment: each,
    nameOf,
    editing: editing === each.id,
    onSave: async (body: string) => {
      await onEdit(each, body)
      setEditing(null)
    },
    onCancel: () => setEditing(null),
  })

  return (
    <li>
      <article
        ref={card}
        aria-label={messages.pin(number, nameOf(comment)?.name ?? messages.someone)}
        data-comment-thread={comment.id}
        data-active={active ? "" : undefined}
        className={cn(
          "group relative flex gap-2.5 rounded-xl px-2.5 py-2.5 transition-colors",
          // As the app's lists mark where the reader is: a quiet fill, no edge.
          active ? "bg-muted" : "hover:bg-muted/50",
          resolved && "opacity-80"
        )}
      >
        {choosing ? (
          <Checkbox
            checked={chosen}
            onCheckedChange={(value) => onChoose(value === true)}
            aria-label={messages.selectLabel(number)}
            className="mt-0.5"
          />
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              "mt-px flex h-5 min-w-5 items-center justify-center rounded-full rounded-bl-[3px] px-1 text-[10.5px] font-semibold tabular-nums",
              active
                ? "bg-primary text-primary-foreground"
                : resolved
                  ? "bg-muted text-muted-foreground"
                  : "bg-foreground text-background"
            )}
          >
            {number}
          </span>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-1">
            <button
              type="button"
              onClick={onActivate}
              className="min-w-0 flex-1 rounded-sm text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {where}
            </button>
            {manages ? (
              <div className="-mt-1 -mr-1 flex shrink-0 items-center opacity-100 transition-opacity @3xl:opacity-0 @3xl:group-focus-within:opacity-100 @3xl:group-hover:opacity-100 @3xl:group-data-[active]:opacity-100">
                <IconButton
                  label={resolved ? messages.reopen : messages.resolve}
                  onClick={() => void onResolve(!resolved)}
                >
                  {resolved ? <RotateCcw /> : <Check />}
                </IconButton>
                <CommentMenu
                  editing={editing === comment.id}
                  onEdit={canEdit(comment) ? () => setEditing(comment.id) : null}
                  onDelete={() => setConfirming(true)}
                />
              </div>
            ) : null}
          </div>

          <Message {...message(comment)} {...(internal ? { badge: <InternalBadge /> } : {})} />
          {replies.map((reply) => (
            <div key={reply.id} className="mt-2.5 border-l-2 border-border/70 pl-2.5">
              <Message
                {...message(reply)}
                {...(canEdit(reply)
                  ? {
                      actions: (
                        <CommentMenu
                          editing={editing === reply.id}
                          onEdit={() => setEditing(reply.id)}
                          onDelete={null}
                        />
                      ),
                    }
                  : {})}
              />
            </div>
          ))}

          {/* Kept while a comment is edited, for a reply being written, but out of its way. */}
          <div hidden={editing !== null}>
            {resolved ? null : replying || active ? (
              <CommentComposer
                compact
                autoFocus={replying}
                placeholder={messages.replyPlaceholder}
                notice={
                  guest ? (
                    <p
                      title={messages.guestSeesHint}
                      className="m-0 flex items-center gap-1 text-[11px] leading-4 text-muted-foreground [&_svg]:size-3 [&_svg]:shrink-0"
                    >
                      <Eye aria-hidden="true" />
                      <span className="min-w-0 truncate">{messages.guestSees(guest)}</span>
                    </p>
                  ) : undefined
                }
                onSubmit={async (body) => {
                  await onReply(body)
                  setReplying(false)
                }}
                onCancel={() => setReplying(false)}
                className="mt-2.5"
              />
            ) : (
              <button
                type="button"
                onClick={() => setReplying(true)}
                className="mt-1.5 flex items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3"
              >
                <CornerDownRight aria-hidden="true" />
                {replies.length > 0 ? messages.replies(replies.length) : messages.reply}
              </button>
            )}
          </div>
        </div>
      </article>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.deleteTitle}</AlertDialogTitle>
            <AlertDialogDescription>{messages.deleteDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void onDelete()}>
              {messages.delete}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}

/**
 * What a comment's own menu offers: editing its words, for who wrote it, and deleting it. It takes
 * the focus back once the words are saved or given up.
 */
function CommentMenu({
  editing,
  onEdit,
  onDelete,
}: {
  /** Its words are being edited: the menu, closing, leaves the focus there. */
  readonly editing: boolean
  readonly onEdit: (() => void) | null
  readonly onDelete: (() => void) | null
}) {
  const messages = useArtifactMessages().comments
  const trigger = useRef<HTMLButtonElement | null>(null)
  const edited = useRef(false)

  useEffect(() => {
    // Nothing else took the focus the words had.
    if (edited.current && !editing && document.activeElement === document.body) {
      trigger.current?.focus({ preventScroll: true })
    }
    edited.current = editing
  }, [editing])

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton ref={trigger} label={messages.more}>
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (editing) event.preventDefault()
        }}
      >
        {onEdit ? (
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil aria-hidden="true" />
            {messages.edit}
          </DropdownMenuItem>
        ) : null}
        {onDelete ? (
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 aria-hidden="true" />
            {messages.delete}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Beside a thread only the team reads, on an artifact guests comment on. */
function InternalBadge() {
  const messages = useArtifactMessages().comments
  return (
    <span
      title={messages.internalHint}
      className="inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[10.5px] leading-none font-medium tracking-[0.01em] text-muted-foreground ring-1 ring-border/70 ring-inset [&_svg]:size-2.5"
    >
      <Lock aria-hidden="true" />
      {messages.internal}
    </span>
  )
}

function Message({
  comment,
  nameOf,
  badge,
  actions,
  editing,
  onSave,
  onCancel,
}: {
  readonly comment: ArtifactComment
  readonly nameOf: (comment: ArtifactComment) => CommentAuthor | null
  /** At the end of its author's line: what the thread is, such as internal. */
  readonly badge?: ReactNode
  /** Its own menu, a reply's: the thread's is beside where it is. */
  readonly actions?: ReactNode
  /** Its words are being edited, where they read. */
  readonly editing: boolean
  readonly onSave: (body: string) => Promise<void>
  readonly onCancel: () => void
}) {
  const messages = useArtifactMessages().comments
  const when = useWhen()
  const author = nameOf(comment)
  const name = author ? (author.you ? messages.you : author.name) : messages.someone
  return (
    <div className="group/message mt-1.5">
      <div className="flex items-center gap-1.5 text-xs">
        {author?.agent ? (
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--primary)_14%,var(--background))] text-primary">
            <Sparkles className="size-3" aria-hidden="true" />
          </span>
        ) : (
          <PersonAvatar name={author?.name || name} size="xs" />
        )}
        <span className="truncate font-medium text-foreground">{name}</span>
        {author?.guest ? <GuestBadge /> : null}
        <time dateTime={comment.createdAt} className="shrink-0 text-muted-foreground">
          {when(comment.createdAt)}
        </time>
        {comment.editedAt ? (
          <span
            title={messages.editedAt(when(comment.editedAt))}
            className="-ml-0.5 shrink-0 text-muted-foreground"
          >
            · {messages.edited}
          </span>
        ) : null}
        {badge ? <span className="ml-auto flex shrink-0 pl-1">{badge}</span> : null}
        {actions ? (
          // As the thread's own actions: there under a finger, and on a wide view's hover.
          <span className="-my-1 -mr-1 ml-auto flex shrink-0 transition-opacity @3xl:pointer-fine:opacity-0 @3xl:group-focus-within/message:opacity-100 @3xl:group-hover/message:opacity-100 @3xl:has-[[data-state=open]]:opacity-100">
            {actions}
          </span>
        ) : null}
      </div>
      {editing ? (
        <CommentComposer
          initial={comment.body}
          placeholder={messages.editLabel}
          onSubmit={onSave}
          onCancel={onCancel}
          className="mt-1.5"
        />
      ) : (
        <p className="m-0 mt-1 text-sm leading-5 break-words whitespace-pre-wrap text-foreground">
          {comment.body}
        </p>
      )}
    </div>
  )
}

function Empty({ title, hint }: { readonly title: string; readonly hint?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <MessageSquare className="size-4" aria-hidden="true" />
      </span>
      <p className="m-0 text-sm font-medium text-foreground">{title}</p>
      {hint ? <p className="m-0 max-w-[24ch] text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}
