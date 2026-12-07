import { cn } from "@sixb/ui/lib/utils"
import { Check, CloudOff, LoaderCircle, Sparkles, TriangleAlert } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useArtifactMessages } from "../messages"
import { PersonAvatar } from "../person-avatar"
import { livePersonName, useLivePresence } from "./presence"
import type { LiveArtifact, LiveArtifactState } from "./session"

/** The most people the header shows faces of; the rest count in a `+N`. */
const MAX_FACES = 3

/**
 * Who else is on the artifact, as faces beside the title, each ringed in the color their
 * selection takes on the canvas, and the Agent while a turn changes it. Nothing when nobody is.
 */
export function LiveAvatars({ live }: { readonly live: LiveArtifact }) {
  const messages = useArtifactMessages()
  const { people, agents } = useLivePresence(live)
  const working = agents.length > 0
  if (people.length === 0 && !working) return null

  // A shared link's guest is named as one: the name is only what they typed.
  const labels = { guest: messages.comments.guest, teamMember: messages.live.teamMember }
  const nameOf = (person: (typeof people)[number]) => {
    const name = livePersonName(person, labels)
    return person.guest && person.name ? `${name} (${labels.guest})` : name
  }
  const shown = people.slice(0, MAX_FACES)
  const names = [...people.map(nameOf), ...(working ? [messages.live.agent] : [])]
  return (
    <div
      role="group"
      aria-label={messages.live.here(names.join(", "))}
      title={names.join(", ")}
      data-live-avatars=""
      className="flex shrink-0 items-center gap-0 pl-1 -space-x-1"
    >
      {working ? (
        <span
          data-live-agent=""
          className="relative flex size-6 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--primary)_14%,var(--background))] text-primary ring-2 ring-background"
        >
          <Sparkles className="size-3.5 motion-safe:animate-pulse" aria-hidden="true" />
        </span>
      ) : null}
      {shown.map((person) => (
        <span
          key={person.id}
          className="relative rounded-full"
          style={{ boxShadow: `0 0 0 1.5px var(--background), 0 0 0 3px ${person.color}` }}
          title={nameOf(person)}
        >
          <PersonAvatar name={livePersonName(person, labels)} size="sm" className="bg-background" />
        </span>
      ))}
      {people.length > shown.length ? (
        <span className="relative flex size-6 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-2 ring-background">
          {messages.live.more(people.length - shown.length)}
        </span>
      ) : null}
    </div>
  )
}

/** What the header says of an edit's write-back, as a document editor does. */
export type LiveSaveLabel = "saved" | "saving" | "failed" | "refused" | "offline"

/**
 * Where what the reader changed is: saved, being saved, kept here while the socket is down,
 * failed and tried again by the server, or refused until someone changes it.
 */
export function liveSaveLabel(state: LiveArtifactState): LiveSaveLabel {
  if (state.connection !== "online") return "offline"
  if (state.save?.state === "failed") return state.save.refused ? "refused" : "failed"
  if (state.pending || state.save?.state === "unsaved" || state.save?.state === "saving") {
    return "saving"
  }
  return "saved"
}

/** How long "Saved" stays after a save lands, before it fades. */
const SAVED_SHOWN_MS = 1600

/**
 * The save state, discreet beside the title: a spinner while a save runs, then "Saved" for a
 * moment, and nothing while the artifact rests saved. Its words fold into the icon on a narrow
 * header. Only a failure or a refusal is announced; offline with nothing kept, it says it is
 * reconnecting.
 */
export function LiveSaveStatus({ state }: { readonly state: LiveArtifactState }) {
  const messages = useArtifactMessages().live
  const label = liveSaveLabel(state)
  const justSaved = useJustSaved(label)
  const text = label === "offline" && !state.pending ? messages.reconnecting : messages[label]
  const warns = label === "failed" || label === "refused"
  const resting = label === "saved" && !justSaved
  const Icon =
    label === "saved" ? Check : label === "saving" ? LoaderCircle : warns ? TriangleAlert : CloudOff
  return (
    <span
      role={warns ? "status" : undefined}
      title={resting ? undefined : text}
      aria-hidden={resting || undefined}
      data-save={label}
      className={cn(
        "flex h-5 shrink-0 items-center gap-1 text-xs whitespace-nowrap transition-[color,opacity] duration-300",
        warns ? "text-warning" : "text-muted-foreground",
        resting && "opacity-0"
      )}
    >
      <Icon
        className={cn("size-3.5", label === "saving" && "animate-spin motion-reduce:animate-none")}
        aria-hidden="true"
      />
      <span className="sr-only @2xl:not-sr-only">{text}</span>
    </span>
  )
}

/** Whether a save has just landed: true from the moment the label turns saved, for a moment. */
function useJustSaved(label: LiveSaveLabel): boolean {
  const [justSaved, setJustSaved] = useState(false)
  const previous = useRef(label)

  useEffect(() => {
    const was = previous.current
    previous.current = label
    if (label !== "saved") {
      setJustSaved(false)
      return
    }
    if (was === "saved") return

    setJustSaved(true)
    const timer = setTimeout(() => setJustSaved(false), SAVED_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [label])

  return justSaved
}

/** Why the reader's hold on a live artifact changed: they may only watch now, or it is gone. */
export type LiveNoticeReason = "access" | "not_shared" | "not_found"

/** Under the header, when the reader's hold on the artifact changed, saying how. */
export function LiveNotice({ reason }: { readonly reason: LiveNoticeReason }) {
  const messages = useArtifactMessages().live
  const text =
    reason === "not_shared"
      ? messages.notShared
      : reason === "not_found"
        ? messages.deleted
        : messages.accessLost
  return (
    <p
      role="status"
      data-live-notice={reason}
      className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-4 py-2 text-[13px] text-muted-foreground animate-in fade-in-0 duration-200"
    >
      <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
      {text}
    </p>
  )
}
