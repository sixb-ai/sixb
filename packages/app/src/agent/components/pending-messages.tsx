import { isSixbApiError } from "@sixb/client"
import {
  listAgentThreadInboxOptions,
  listAgentThreadInboxQueryKey,
  updateAgentThreadInboxItemMutation,
  withdrawAgentThreadInboxItemMutation,
} from "@sixb/client/hooks"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  CornerDownRight,
  Ellipsis,
  ListEnd,
  type LucideIcon,
  Paperclip,
  Send,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useCurrentUser } from "../../session"
import { useAgentMessages } from "../i18n"
import { TRAY_MESSAGE_ATTRIBUTE, trayMessageKey } from "../inbox-handoff"
import { samePrincipal, userPrincipal } from "../sharing"
import type { AgentInboxItem } from "../types"

export interface PendingMessagesProps {
  readonly threadId: string | null
  /**
   * The running turn is the reader's own, as the composer's `steerable` says. Another person's
   * turn takes no steer and no Send now from the reader: their messages wait for their own turn.
   */
  readonly steerable?: boolean
  /**
   * The messages the running turn read, by id: each leaves the tray as the conversation shows it
   * where the turn read it.
   */
  readonly read?: ReadonlySet<string>
  /**
   * The reader's messages on their way to the inbox, shown from Enter. Each keeps its line once the
   * inbox read holds it: `id` is the key it was sent under, and its `messageId` the saved one once
   * the API names it.
   */
  readonly sending?: readonly AgentInboxItem[]
  /** The key each message the reader sent had while on its way, by its saved id. */
  readonly sentKeys?: ReadonlyMap<string, string>
  readonly className?: string
}

const NOTHING_READ: ReadonlySet<string> = new Set()
const NOTHING_SENDING: readonly AgentInboxItem[] = []
const NO_KEYS: ReadonlyMap<string, string> = new Map()

/** A line the reader took back, or moved: into the answer, after it, or to stop it and go now. */
type LineChange = "withdrawn" | { readonly mode: "steer" | "queue" } | { readonly immediate: true }

const NO_CHANGES: ReadonlyMap<string, LineChange> = new Map()

/** How long a line takes to fold away, or to open. */
const FOLD_MS = 320

/**
 * The messages waiting beside a running turn: steers it reads at its next step, and turns queued
 * behind it. Each can be promoted, sent now, or taken back, until a step reads it.
 */
export function PendingMessages({
  threadId,
  steerable = true,
  read = NOTHING_READ,
  sending = NOTHING_SENDING,
  sentKeys = NO_KEYS,
  className,
}: PendingMessagesProps) {
  const labels = useAgentMessages().composer
  const me = userPrincipal(useCurrentUser())
  const queryClient = useQueryClient()
  // Why the last change did not go through, until the next one is asked for.
  const [failure, setFailure] = useState<string | null>(null)
  // What the reader just asked of a line, shown at once: taken back, or moved. A refusal undoes it.
  const [changes, setChanges] = useState<ReadonlyMap<string, LineChange>>(NO_CHANGES)
  const change = (itemId: string, next: LineChange | null) =>
    setChanges((current) => {
      const copy = new Map(current)
      if (next === null) copy.delete(itemId)
      else copy.set(itemId, next)
      return copy
    })
  const inbox = useQuery({
    ...listAgentThreadInboxOptions({ path: { threadId: threadId ?? "" } }),
    enabled: threadId !== null,
    // The turn's stream says when a step reads a steer. While anything waits the tray reads again
    // all the same: a message a turn took, or one that started a turn, leaves it.
    refetchInterval: (query) => ((query.state.data?.items.length ?? 0) > 0 ? 5_000 : false),
  })
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: listAgentThreadInboxQueryKey({ path: { threadId: threadId ?? "" } }),
    })

  // Read again either way. A message a turn already read has left the tray for the conversation,
  // which needs no word; any other refusal says why nothing changed.
  const failed = (message: string) => (error: unknown) => {
    if (isSixbApiError(error) && error.code === "invalid_state") return
    setFailure(
      isSixbApiError(error) && error.code === "not_run_requester" ? labels.notYourAnswer : message
    )
  }
  // Once the tray reads again, the line shows what the inbox holds: the change made, or refused.
  const settled = async (itemId: string) => {
    await refresh()
    change(itemId, null)
  }
  const promote = useMutation({
    ...updateAgentThreadInboxItemMutation(),
    onMutate: (variables) => {
      setFailure(null)
      const { delivery, immediate } = variables.body ?? {}
      const asked = immediate ? { immediate: true as const } : delivery ? { mode: delivery } : null
      change(variables.path.itemId, asked)
    },
    onError: (error, variables) => {
      change(variables.path.itemId, null)
      failed(labels.changeFailed)(error)
    },
    onSuccess: (_data, variables) => settled(variables.path.itemId),
  })
  const withdraw = useMutation({
    ...withdrawAgentThreadInboxItemMutation(),
    onMutate: (variables) => {
      setFailure(null)
      change(variables.path.itemId, "withdrawn")
    },
    onError: (error, variables) => {
      change(variables.path.itemId, null)
      failed(labels.withdrawFailed)(error)
    },
    onSuccess: (_data, variables) => settled(variables.path.itemId),
  })

  // A line the turn read folds away as its message takes its place in the conversation, from the
  // copy the tray last held: the list read again no longer has it.
  const held = useRef(new Map<string, AgentInboxItem>())
  const [folded, setFolded] = useState<ReadonlySet<string>>(NOTHING_READ)
  // An edit waiting for the turn it stopped shows in place of the message it replaces, not here.
  const fetched =
    threadId === null
      ? []
      : (inbox.data?.items ?? []).filter((item) => item.replacesMessageId === undefined)
  for (const item of fetched) held.current.set(item.messageId, item)
  const leaving = [...read].flatMap((messageId) => {
    const item = held.current.get(messageId)
    return item && !folded.has(messageId) && item.threadId === threadId ? [item] : []
  })
  const fetchedIds = new Set(fetched.map((item) => item.messageId))
  const onTheirWay = sending.filter(
    (item) => item.threadId === threadId && !fetchedIds.has(item.messageId)
  )
  const items = [
    ...fetched.filter((item) => !read.has(item.messageId)),
    ...leaving,
    ...onTheirWay.filter((item) => !read.has(item.messageId)),
  ]
    .flatMap((item) => {
      const asked = changes.get(item.id)
      if (asked === undefined) return [item]
      return asked === "withdrawn" ? [] : [{ ...item, ...asked }]
    })
    .sort((a, b) => a.seq - b.seq)
  const waiting = new Set(onTheirWay.map((item) => item.id))
  const open = useOpened(items.length > 0)
  if (items.length === 0) return null

  const fold = (messageId: string) => {
    held.current.delete(messageId)
    setFolded((current) => new Set(current).add(messageId))
  }

  return (
    // The composer's own column: the tray lines up with the input it waits above. It opens and
    // closes by its height, so the conversation above moves with it instead of jumping.
    <div
      className={cn(
        "grid transition-[grid-template-rows] ease-out motion-reduce:transition-none",
        open && leaving.length < items.length ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
      )}
      style={{ transitionDuration: `${FOLD_MS}ms` }}
      data-pending-messages=""
    >
      <div className="min-h-0 overflow-hidden">
        <div className={cn("px-4", className)}>
          <div className="mx-auto flex w-full max-w-[46rem] flex-col rounded-2xl bg-muted/60 p-1">
            {items.map((item) => (
              <PendingMessage
                // The key it was sent under, so its line stays put as the inbox read takes over.
                key={sentKeys.get(item.messageId) ?? item.id}
                item={item}
                leaving={read.has(item.messageId)}
                onLeft={() => fold(item.messageId)}
                // Without a signed-in user the app acts for the project, which sent every message.
                mine={me === null || samePrincipal(item.authorPrincipal, me)}
                steerable={steerable}
                labels={labels}
                // Until the API has it, there is nothing to change it in.
                busy={waiting.has(item.id) || promote.isPending || withdraw.isPending}
                onMove={(delivery) =>
                  threadId !== null &&
                  promote.mutate({ path: { threadId, itemId: item.id }, body: { delivery } })
                }
                onSendNow={() =>
                  threadId !== null &&
                  promote.mutate({ path: { threadId, itemId: item.id }, body: { immediate: true } })
                }
                onWithdraw={() =>
                  threadId !== null && withdraw.mutate({ path: { threadId, itemId: item.id } })
                }
              />
            ))}
            {failure ? (
              <p role="alert" className="px-3 pt-1 pb-1.5 text-[13px] text-destructive">
                {failure}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

/** False on the first frame `shown` is true, then true: what opens by a transition starts closed. */
function useOpened(shown: boolean): boolean {
  const [opened, setOpened] = useState(false)
  useEffect(() => {
    if (!shown) {
      setOpened(false)
      return
    }
    const frame = requestAnimationFrame(() => setOpened(true))
    return () => cancelAnimationFrame(frame)
  }, [shown])
  return shown && opened
}

function PendingMessage({
  item,
  leaving,
  onLeft,
  mine,
  steerable: turnSteerable,
  labels,
  busy,
  onMove,
  onSendNow,
  onWithdraw,
}: {
  readonly item: AgentInboxItem
  /** The turn read it: the line folds away, and its message rises into the conversation. */
  readonly leaving: boolean
  readonly onLeft: () => void
  /** Only the person who sent it may change it: another participant's shows without actions. */
  readonly mine: boolean
  readonly steerable: boolean
  readonly labels: ReturnType<typeof useAgentMessages>["composer"]
  readonly busy: boolean
  /** Into the answer in flight, or after it. */
  readonly onMove: (delivery: "steer" | "queue") => void
  readonly onSendNow: () => void
  readonly onWithdraw: () => void
}) {
  const text = item.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join(" ")
    .trim()
  const files = item.parts.flatMap((part) => (part.type === "file" ? [part.fileRef] : []))
  const status =
    item.immediate === true
      ? labels.sendNowPending
      : item.mode === "steer"
        ? labels.steerPending
        : labels.queuePending
  const Status = item.immediate === true ? Send : item.mode === "steer" ? CornerDownRight : ListEnd
  const opened = useOpened(true)

  // What can still be done with it. A steer is read mid-turn, which prepares no file: one that
  // carries a file stays queued. Only whoever asked for the answer in flight steers it or stops it
  // to send now; anyone takes their own message back.
  const actions: PendingAction[] = []
  if (turnSteerable && item.immediate !== true) {
    if (item.mode === "queue" && files.length === 0) {
      actions.push({ label: labels.steer, Icon: CornerDownRight, run: () => onMove("steer") })
    }
    if (item.mode === "steer") {
      actions.push({ label: labels.queue, Icon: ListEnd, run: () => onMove("queue") })
    }
    actions.push({ label: labels.sendNow, Icon: Send, run: onSendNow })
  }
  actions.push({ label: labels.withdraw, Icon: X, run: onWithdraw })

  // The chat draws again with every chunk of the answer: the fold's end is not put off by it.
  const left = useRef(onLeft)
  left.current = onLeft
  useEffect(() => {
    if (!leaving) return
    const timer = setTimeout(() => left.current(), FOLD_MS)
    return () => clearTimeout(timer)
  }, [leaving])

  return (
    // A line opens as it arrives and folds away once read, while its message rises into place.
    <div
      className={cn(
        "grid transition-[grid-template-rows,opacity] ease-out motion-reduce:transition-none",
        opened && !leaving ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        leaving && "opacity-0"
      )}
      // Its words leave at once, for the conversation's copy; the space they held closes after.
      style={{ transitionDuration: `${FOLD_MS}ms, ${leaving ? 120 : FOLD_MS}ms` }}
      aria-hidden={leaving || undefined}
    >
      <div className="min-h-0 overflow-hidden">
        {/* One quiet line: where it goes, what it says, and what can still be done with it. */}
        <div
          title={status}
          className="group flex h-9 items-center gap-2.5 rounded-xl pr-1 pl-3 text-[14px] tracking-[-0.006em] transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04] [@media(hover:none)]:h-11"
        >
          <Status aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="sr-only">{status}: </span>
          {files.length > 0 ? (
            <Paperclip aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          <p
            className="min-w-0 flex-1 truncate text-foreground/75"
            {...{ [TRAY_MESSAGE_ATTRIBUTE]: trayMessageKey(item.messageId) }}
          >
            {text || files.map((file) => file.fileName ?? labels.waitingFile).join(", ")}
          </p>
          {mine ? (
            <>
              {/* With a pointer: each action as an icon, named on hover. */}
              <div className="flex shrink-0 items-center transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:none)]:hidden">
                {actions.map(({ label, Icon, run }) => (
                  <button
                    key={label}
                    type="button"
                    onClick={run}
                    disabled={busy}
                    title={label}
                    aria-label={label}
                    className={ACTION_CLASS}
                  >
                    <Icon className="size-3.5" />
                  </button>
                ))}
              </div>
              {/* By touch, where nothing hovers: one button, and the actions named in a menu. */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={labels.messageActions}
                    className={cn(ACTION_CLASS, "size-9 [@media(hover:hover)]:hidden")}
                  >
                    <Ellipsis className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-56">
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    {status}
                  </DropdownMenuLabel>
                  {actions.map(({ label, Icon, run }) => (
                    <DropdownMenuItem key={label} onSelect={run} className="gap-2.5 py-2.5">
                      <Icon className="size-4 text-muted-foreground" />
                      {label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

interface PendingAction {
  readonly label: string
  readonly Icon: LucideIcon
  readonly run: () => void
}

const ACTION_CLASS = cn(
  "flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors",
  "hover:bg-black/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
  "dark:hover:bg-white/[0.08]"
)
