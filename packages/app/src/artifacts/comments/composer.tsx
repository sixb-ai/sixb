import { cn } from "@sixb/ui/lib/utils"
import { ArrowUp, LoaderCircle, X } from "lucide-react"
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import { useGiveGuestName, useSharedGuest } from "../../shared-session"
import { GuestBadge } from "../guest-badge"
import { useArtifactMessages } from "../messages"
import { PersonAvatar } from "../person-avatar"
import { CommentActionError, type CommentFailure } from "./comments"

// What every artifact's comments are drawn with: a pin, numbered as the panel lists them, the box a
// comment or a reply is written in, and the card a new comment is written in beside its pin.

/** The widest a new comment's card is. */
const CARD_WIDTH = 288

/**
 * Where a new comment's card sits from its pin, `x` along a view `width` wide: beside the pin,
 * else as far left as it must to stay in view, and narrower in a view narrower than it.
 */
export function cardPlace(x: number, width: number): { left: number; width: number } {
  const card = Math.min(CARD_WIDTH, width - 16)
  const beside = 36
  const left = Math.max(8 - x, Math.min(beside, width - 8 - card - x))
  return { left, width: card }
}

/** A pin: a bubble with its number, pointing at its place from its bottom left. */
export function CommentPin({
  number,
  label,
  active,
  resolved,
  draft = false,
  onClick,
  style,
}: {
  readonly number?: number
  readonly label: string
  readonly active: boolean
  readonly resolved: boolean
  readonly draft?: boolean
  readonly onClick?: () => void
  readonly style?: CSSProperties
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={onClick ? active : undefined}
      data-comment-pin={number ?? "draft"}
      onClick={(event) => {
        event.stopPropagation()
        onClick?.()
      }}
      // React Flow leaves a press on it to the pin: no pan, no drag, no selection.
      className={cn(
        "nodrag nopan nowheel pointer-events-auto absolute flex h-7 min-w-7 origin-bottom-left -translate-y-full items-center justify-center rounded-full rounded-bl-[4px] px-1.5 text-[12px] font-semibold tabular-nums shadow-[0_1px_2px_rgb(0_0_0/0.12),0_6px_16px_-6px_rgb(0_0_0/0.35)] outline-none ring-2 ring-background transition-[transform,background-color] duration-150 focus-visible:ring-ring motion-safe:hover:scale-110",
        draft || active
          ? "bg-primary text-primary-foreground"
          : resolved
            ? "bg-muted text-muted-foreground"
            : "bg-foreground text-background",
        draft && "motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:fade-in-0"
      )}
      style={style}
    >
      {draft ? <span className="size-1.5 rounded-full bg-current" aria-hidden="true" /> : number}
    </button>
  )
}

/**
 * Where a comment is written: its words, posted with ↩ or the arrow, a new line with ⇧↩, given
 * up with Esc. A failure says why, and keeps the words. A shared link's guest who gave no name yet
 * gives it here, once, above their first comment: their session keeps it for the next ones.
 *
 * With `initial`, it edits the words a comment already has: saved with ↩ or Save, given up with Esc
 * or Cancel, and left as they were when nothing changed.
 */
export function CommentComposer({
  placeholder,
  initial,
  onSubmit,
  onCancel,
  autoFocus = true,
  compact = false,
  notice,
  className,
}: {
  readonly placeholder: string
  /** The words of the comment it edits. */
  readonly initial?: string
  readonly onSubmit: (body: string) => Promise<void>
  readonly onCancel?: () => void
  readonly autoFocus?: boolean
  /** A reply's: one line until it grows. */
  readonly compact?: boolean
  /** Under the words, before they are posted: who else will read them. */
  readonly notice?: ReactNode
  readonly className?: string
}) {
  const messages = useArtifactMessages().comments
  const guest = useSharedGuest()
  const giveName = useGiveGuestName()
  const editing = initial !== undefined
  const [body, setBody] = useState(initial ?? "")
  const [name, setName] = useState("")
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<CommentFailure | null>(null)

  // Asked once: the name stays with the session, whichever composer it was given in.
  const naming = guest !== null && guest.name === undefined
  const ready = body.trim().length > 0 && (!naming || name.trim().length > 0) && !sending

  // Edited from where the words end, with Save in view under them.
  const box = useRef<HTMLDivElement | null>(null)
  const field = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    if (!editing || !field.current) return
    const end = field.current.value.length
    field.current.setSelectionRange(end, end)
    field.current.scrollTop = field.current.scrollHeight
    box.current?.scrollIntoView({ block: "nearest" })
  }, [editing])

  const submit = async () => {
    if (!ready) return
    if (body.trim() === initial) {
      onCancel?.()
      return
    }
    setSending(true)
    setFailure(null)
    try {
      if (naming) {
        await giveName(name).catch(() => {
          throw new CommentActionError("name")
        })
      }
      await onSubmit(body.trim())
      if (!editing) setBody("")
    } catch (error) {
      setFailure(error instanceof CommentActionError ? error.failure : "failed")
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    // The canvas's keys stay out of the words.
    event.stopPropagation()
    // Not the Enter that ends a word typed through an input method: Safari sends it as 229.
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
    if (event.key === "Enter" && !event.shiftKey && !composing) {
      event.preventDefault()
      void submit()
    }
    if (event.key === "Escape") {
      event.preventDefault()
      onCancel?.()
    }
  }

  return (
    <div ref={box} className={cn("flex flex-col gap-1.5", className)} data-board-tools="">
      {naming ? (
        <GuestNameField
          value={name}
          onChange={setName}
          autoFocus={autoFocus}
          invalid={failure === "name"}
          onKeyDown={onKeyDown}
        />
      ) : null}
      <div className="flex items-end gap-1.5 rounded-xl border border-border bg-background px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-ring/40">
        <textarea
          ref={field}
          autoFocus={autoFocus && !naming}
          value={body}
          rows={1}
          maxLength={4000}
          aria-label={placeholder}
          placeholder={placeholder}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={onKeyDown}
          // One line that grows with the words, as a message's does.
          className="max-h-40 min-h-6 flex-1 resize-none bg-transparent py-0.5 text-sm leading-5 outline-none [field-sizing:content] placeholder:text-muted-foreground"
        />
        {editing ? null : (
          <button
            type="button"
            aria-label={compact ? messages.reply : messages.post}
            title={compact ? messages.reply : messages.post}
            disabled={!ready}
            onClick={() => void submit()}
            className="mb-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background outline-none transition-colors hover:bg-foreground/85 focus-visible:ring-2 focus-visible:ring-ring disabled:bg-foreground/20 [&_svg]:size-3.5"
          >
            {sending ? (
              <LoaderCircle
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <ArrowUp aria-hidden="true" />
            )}
          </button>
        )}
      </div>
      {failure ? (
        <p role="alert" className="m-0 px-1 text-xs text-destructive">
          {messages.failures[failure]}
        </p>
      ) : notice ? (
        <div className="px-1">{notice}</div>
      ) : null}
      {editing ? (
        <div className="flex justify-end gap-1">
          <button
            type="button"
            onClick={onCancel}
            className="h-7 rounded-lg px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {messages.cancel}
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={() => void submit()}
            className="flex h-7 items-center gap-1.5 rounded-lg bg-foreground px-2.5 text-xs font-medium text-background outline-none transition-colors hover:bg-foreground/85 focus-visible:ring-2 focus-visible:ring-ring disabled:bg-foreground/20 [&_svg]:size-3"
          >
            {sending ? (
              <LoaderCircle
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : null}
            {messages.save}
          </button>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Who a guest comments as, asked before their first comment: their name, which everyone reads
 * beside their comments with a guest's badge.
 */
function GuestNameField({
  value,
  onChange,
  autoFocus,
  invalid,
  onKeyDown,
}: {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly autoFocus: boolean
  readonly invalid: boolean
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}) {
  const messages = useArtifactMessages().comments
  const id = useId()

  return (
    <div className="flex flex-col gap-1 px-1 pt-0.5">
      <div className="flex items-center gap-2">
        <PersonAvatar name={value.trim() || messages.guest} size="xs" />
        <input
          id={id}
          autoFocus={autoFocus}
          value={value}
          maxLength={GUEST_NAME_INPUT_LENGTH}
          autoComplete="name"
          aria-label={messages.guestName}
          aria-invalid={invalid}
          aria-describedby={`${id}-hint`}
          placeholder={messages.guestName}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          className="h-7 min-w-0 flex-1 bg-transparent text-sm font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground"
        />
        <GuestBadge />
      </div>
      <p id={`${id}-hint`} className="m-0 pl-7 text-[11px] leading-4 text-muted-foreground">
        {messages.guestNameHint}
      </p>
    </div>
  )
}

/** A name a little past what the server keeps, so it says why rather than cutting it short. */
const GUEST_NAME_INPUT_LENGTH = 80

/** The card a new comment is written in, by its pin: what it is about, then its words. */
export function DraftCard({
  anchor,
  heading,
  onSubmit,
  onCancel,
}: {
  /** What it is about, as "On …" says it: a slide, a part. */
  readonly anchor?: string
  /** What it is about, said whole, where "On …" does not read right: a video's "At 0:25". */
  readonly heading?: string
  readonly onSubmit: (body: string) => Promise<void>
  readonly onCancel: () => void
}) {
  const messages = useArtifactMessages().comments
  return (
    <div
      role="dialog"
      aria-label={messages.newPin}
      className="nodrag nopan nowheel pointer-events-auto w-full min-w-56 rounded-2xl border border-border bg-popover p-1.5 text-popover-foreground shadow-[0_2px_4px_rgb(0_0_0/0.06),0_18px_40px_-16px_rgb(0_0_0/0.35)] motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:slide-in-from-top-1"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex h-7 items-center gap-1 pr-0.5 pl-2">
        <p className="m-0 min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {heading ?? (anchor ? messages.about(anchor) : messages.newPin)}
        </p>
        <button
          type="button"
          aria-label={messages.cancel}
          title={messages.cancel}
          onClick={onCancel}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5"
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <CommentComposer placeholder={messages.placeholder} onSubmit={onSubmit} onCancel={onCancel} />
    </div>
  )
}
