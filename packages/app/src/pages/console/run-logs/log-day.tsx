import type { GetLogDayResponse } from "@sixb/client"
import type { LogLevel } from "@sixb/client/logs"
import { type RefObject, useMemo, useRef, useState } from "react"
import { DayAxis, DayLines } from "../definitions/day-timeline"
import { DAY_MS, dayPosition } from "../definitions/run-day"
import { useLogMessages } from "./messages"

const BARS = 96
const BAR_MS = DAY_MS / BARS

/** How the last 24 hours of logs went, a quarter of an hour to a bar. A click goes to its time. */
export function LogDay({
  day,
  level,
  onGo,
  viewRef,
}: {
  readonly day: GetLogDayResponse
  /** The only level counted, or undefined for all. */
  readonly level: LogLevel | undefined
  readonly onGo: (time: Date | undefined) => void
  /** The mark of what the list has on screen, which the list moves. */
  readonly viewRef: RefObject<HTMLElement | null>
}) {
  const messages = useLogMessages()
  const now = new Date(day.to).getTime()
  const plotRef = useRef<HTMLButtonElement>(null)
  const [pointed, setPointed] = useState<number>()
  const bars = useMemo(() => logBars(day, level), [day, level])
  const most = Math.max(1, ...bars.map(({ lines }) => lines))

  const at = (clientX: number) => {
    const { left, width } = plotRef.current?.getBoundingClientRect() ?? { left: 0, width: 0 }
    return width === 0 ? 1 : Math.min(1, Math.max(0, (clientX - left) / width))
  }

  return (
    <div className="text-xs text-muted-foreground">
      <div className="h-6">
        <DayAxis now={now} at={pointed} />
      </div>
      <button
        ref={plotRef}
        type="button"
        tabIndex={-1}
        aria-label={messages.goToTime}
        onPointerMove={(event) =>
          setPointed(event.pointerType === "mouse" ? at(event.clientX) : undefined)
        }
        onPointerLeave={() => setPointed(undefined)}
        onClick={(event) => {
          const bar = Math.floor(at(event.clientX) * BARS)
          // The end of the bar, so its newest line is the first on screen.
          onGo(bar >= BARS - 1 ? undefined : new Date(now - DAY_MS + (bar + 1) * BAR_MS))
        }}
        className="relative block h-11 w-full border-b border-border"
      >
        <span className="absolute inset-0">
          <DayLines now={now} at={pointed} />
        </span>
        <span
          aria-hidden
          className="relative flex h-full items-end gap-px @[40rem]/console:gap-0.5"
        >
          {bars.map(({ lines, warn, error }, index) => {
            const height = lines === 0 ? 0 : 6 + 34 * Math.sqrt(lines / most)
            const part = (count: number) =>
              count === 0 ? 0 : Math.max(Math.min(6, height), (height * count) / lines)
            return (
              <i
                key={index}
                style={{ height }}
                className="flex min-w-0 flex-1 flex-col justify-end overflow-hidden rounded-t-[2px] bg-[color-mix(in_srgb,var(--foreground)_17%,var(--background))]"
              >
                <i
                  style={{ height: part(warn) }}
                  className="shrink-0 bg-amber-500 dark:bg-amber-400"
                />
                <i
                  style={{ height: part(error) }}
                  className="shrink-0 bg-red-600 dark:bg-red-400"
                />
              </i>
            )
          })}
        </span>
        <i
          ref={viewRef}
          aria-hidden
          hidden
          className="absolute -bottom-0.5 h-[3px] min-w-[3px] rounded-full bg-foreground"
        />
      </button>
    </div>
  )
}

/** Moves the mark of what is on screen. More than half a day of it says nothing. */
export function markView(
  mark: HTMLElement | null,
  day: GetLogDayResponse | undefined,
  view: { readonly newest: string; readonly oldest: string } | undefined
) {
  if (!mark) return
  const now = day ? new Date(day.to).getTime() : 0
  const [from, to] = view
    ? [new Date(view.oldest).getTime(), new Date(view.newest).getTime()]
    : [0, 0]
  mark.hidden = to < now - DAY_MS || to - from > DAY_MS / 2
  mark.style.right = `${(1 - dayPosition(to, now)) * 100}%`
  mark.style.width = `${(dayPosition(to, now) - dayPosition(from, now)) * 100}%`
}

interface Bar {
  readonly lines: number
  readonly warn: number
  readonly error: number
}

export function logBars(
  { from, counts }: GetLogDayResponse,
  level: LogLevel | undefined
): readonly Bar[] {
  const start = new Date(from).getTime()
  const bars = Array.from({ length: BARS }, () => ({ lines: 0, warn: 0, error: 0 }))
  for (const count of counts) {
    if (level && count.level !== level) continue
    const bar = bars[Math.floor((new Date(count.from).getTime() - start) / BAR_MS)]
    if (!bar) continue
    bar.lines += count.lines
    if (count.level === "warn" || count.level === "error") bar[count.level] += count.lines
  }
  return bars
}
