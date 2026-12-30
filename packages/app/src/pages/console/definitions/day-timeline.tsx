import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { type RefObject, useMemo } from "react"
import { useDefinitionMessages } from "./messages"
import { DAY_MS, dayPosition, dayTicks, type RunMark } from "./run-day"

/** Drawn in this order: a failure or a live run stays visible over the runs around it. */
const drawn = [
  "superseded",
  "cancelled",
  "waiting",
  "queued",
  "succeeded",
  "failed",
  "running",
] as const satisfies readonly RunMark["status"][]

const markClass: Record<RunMark["status"], string> = {
  superseded: "bg-foreground/15",
  cancelled: "bg-foreground/15",
  waiting: "bg-foreground/15",
  queued: "bg-foreground/15",
  succeeded: "bg-foreground/35",
  failed: "bg-red-600 dark:bg-red-400",
  running: "min-w-[5px] rounded-[2px] bg-blue-600 dark:bg-blue-400",
}

const lateClass =
  "min-w-[5px] rounded-[2px] bg-linear-to-r from-amber-500/25 to-amber-500 dark:from-amber-400/20 dark:to-amber-400"

/** Runs too close together to draw one by one, as a fine texture where there is room for one. */
const TEXTURED_FROM = 0.02
const textureClass =
  "bg-transparent bg-[repeating-linear-gradient(90deg,currentColor_0_1px,transparent_1px_3px)]"

/** Runs of the last 24 hours, each at its time and as long as it took. */
export function DayTimeline({
  marks,
  now,
  late = false,
  className,
}: {
  readonly marks: readonly RunMark[]
  readonly now: number
  /** The run that has not ended is past its usual time. */
  readonly late?: boolean
  readonly className?: string
}) {
  const ordered = useMemo(
    () => [...marks].sort((a, b) => drawn.indexOf(a.status) - drawn.indexOf(b.status)),
    [marks]
  )
  return (
    <span aria-hidden className={cn("relative block h-3 min-w-0 overflow-hidden", className)}>
      {ordered.map((mark) => {
        const from = dayPosition(new Date(mark.from).getTime(), now)
        const to = mark.to ? dayPosition(new Date(mark.to).getTime(), now) : 1
        const live = mark.status === "running"
        return (
          <i
            key={`${mark.status}:${mark.from}`}
            style={{
              // A run that just started ends at now, whatever its least width.
              ...(live
                ? { right: 0 }
                : { ["--at" as string]: `min(${percent(from)}, calc(100% - 2px))` }),
              width: percent(to - from),
            }}
            className={cn(
              "absolute inset-y-0 min-w-0.5 rounded-[1px]",
              // On a whole pixel, so runs of one length look the same.
              !live &&
                "left-(--at) supports-[left:round(down,1px,1px)]:left-[round(down,var(--at),1px)]",
              live && late ? lateClass : markClass[mark.status],
              mark.runs > 1 &&
                mark.status === "succeeded" &&
                to - from > TEXTURED_FROM && [textureClass, "text-foreground/40"]
            )}
          />
        )
      })}
    </span>
  )
}

/** The hours over a day's timelines. `at` is the time under the pointer. */
export function DayAxis({
  now,
  dayRef,
  at,
}: {
  readonly now: number
  readonly dayRef?: RefObject<HTMLSpanElement | null>
  readonly at: number | undefined
}) {
  const messages = useDefinitionMessages()
  const locale = useLocale()
  const hour = useMemo(() => new Intl.DateTimeFormat(locale, { hour: "numeric" }), [locale])
  const time = useMemo(
    () => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
    [locale]
  )
  return (
    <span
      ref={dayRef}
      aria-hidden
      className="@container relative block h-full min-w-0 tabular-nums"
    >
      {dayTicks(now)
        // The first and the last hours would run into the names and into "Now".
        .filter((tick) => tick.left > 0.05 && tick.left < 0.88)
        // The time under the pointer takes the place of the hour beside it.
        .filter((tick) => at === undefined || Math.abs(tick.left - at) > 0.08)
        .map((tick) => (
          <span
            key={tick.at.getTime()}
            style={{ left: percent(tick.left) }}
            className={cn(
              "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap",
              tick.left > 0.75 && "@max-[320px]:hidden"
            )}
          >
            {hour.format(tick.at)}
          </span>
        ))}
      <span className="absolute top-1/2 right-0 -translate-y-1/2 font-medium text-foreground">
        {messages.now}
      </span>
      {at === undefined ? null : (
        <span
          style={{ left: percent(at) }}
          className="absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-md bg-foreground px-1.5 py-0.5 font-medium whitespace-nowrap text-background"
        >
          {time.format(now - (1 - at) * DAY_MS)}
        </span>
      )}
    </span>
  )
}

/** The same hours as lines behind the timelines, with one under the pointer. */
export function DayLines({ now, at }: { readonly now: number; readonly at: number | undefined }) {
  return (
    <span className="relative block h-full min-w-0">
      {dayTicks(now).map((tick) => (
        <i
          key={tick.at.getTime()}
          style={{ left: percent(tick.left) }}
          className="absolute inset-y-0 w-px bg-border/60"
        />
      ))}
      <i className="absolute inset-y-0 right-0 w-px bg-foreground/20" />
      {at === undefined ? null : (
        <i style={{ left: percent(at) }} className="absolute inset-y-0 w-px bg-foreground/40" />
      )}
    </span>
  )
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(3)}%`
}
