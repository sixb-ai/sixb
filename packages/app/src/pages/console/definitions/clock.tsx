import { useEffect, useState } from "react"
import { formatDuration } from "../../section-ui"

/** The time, read again as often as asked: often enough for minutes, unless said. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(timer)
  }, [everyMs])
  return now
}

/** How long a run has been going, counting. `behindMs` is this computer's clock behind the server's. */
export function Elapsed({ since, behindMs }: { readonly since: Date; readonly behindMs: number }) {
  const now = useNow(1000) + behindMs
  return <>{formatSpan(now - since.getTime())}</>
}

/** A length of time as runs show theirs: "<1s", "4m 30s". */
export function formatSpan(ms: number): string {
  return formatDuration(new Date(0).toISOString(), new Date(Math.max(0, ms)).toISOString())
}

/** The largest unit alone: "7h", "3d". */
export function age(ms: number, locale: string): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 60 * 24
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / (60 * 24)), "day"]
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(value)
}

/** A time of day to the second. */
export function secondsTime(at: string, locale: string): string {
  return new Date(at).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  })
}

/** A time of the last 24 hours as the clock says it, and an earlier one with its date. */
export function clockTime(at: Date, now: number, locale: string): string {
  const today = new Date(now).toDateString() === at.toDateString()
  return at.toLocaleString(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(today ? {} : { month: "short", day: "numeric" }),
  })
}
