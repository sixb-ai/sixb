import { cn } from "@sixb/ui/lib/utils"
import { useMemo } from "react"
import { DAY_MS, type RunMark } from "../definitions/run-day"

/** A quarter of an hour each. */
const BARS = 96
const BAR_MS = DAY_MS / BARS

export interface DayBar {
  readonly runs: number
  readonly failed: number
  /** Runs that have not ended, all in the last bar: they are a matter of now. */
  readonly active: number
}

/** How many runs started in each quarter of an hour of the last 24. */
export function dayBars(marks: readonly RunMark[], now: number): readonly DayBar[] {
  const bars = Array.from({ length: BARS }, () => ({ runs: 0, failed: 0, active: 0 }))
  const start = now - DAY_MS
  const barAt = (time: number) =>
    bars[Math.min(BARS - 1, Math.max(0, Math.floor((time - start) / BAR_MS)))]

  for (const mark of marks) {
    const last = bars[BARS - 1]
    if (!mark.to) {
      if (last) last.active += mark.runs
      continue
    }
    // A mark can stand for many runs, evenly apart as a schedule has them.
    const from = new Date(mark.from).getTime()
    const apart = (new Date(mark.to).getTime() - from) / mark.runs
    for (let run = 0; run < mark.runs; run++) {
      const bar = barAt(from + run * apart)
      if (!bar) continue
      bar.runs += 1
      if (mark.status === "failed") bar.failed += 1
    }
  }
  return bars
}

const LEAST = 0.28

/** A kind's day, as tall as it was busy. `busiest` is the most runs in a bar of any kind shown. */
export function DayBars({
  marks,
  now,
  busiest,
  className,
}: {
  readonly marks: readonly RunMark[]
  readonly now: number
  readonly busiest: number
  readonly className?: string
}) {
  const bars = useMemo(() => dayBars(marks, now), [marks, now])
  const height = (runs: number) =>
    // Counts range from one to hundreds: each doubling adds the same.
    `${(LEAST + (1 - LEAST) * (Math.log2(runs) / Math.max(1, Math.log2(busiest)))) * 100}%`

  return (
    <span aria-hidden className={cn("flex h-5 min-w-0 items-end gap-[1.5px]", className)}>
      {bars.map((bar, index) => {
        const total = bar.runs + bar.active
        return (
          <i
            key={index}
            style={{ height: total === 0 ? 0 : height(total) }}
            className={cn(
              "relative min-w-0 flex-1 overflow-hidden rounded-[1px]",
              bar.active > 0 ? "bg-blue-600 dark:bg-blue-400" : "bg-foreground/20"
            )}
          >
            {bar.failed > 0 ? (
              <i
                style={{ height: `${Math.max(35, (bar.failed / total) * 100)}%` }}
                className="absolute inset-x-0 bottom-0 bg-red-600 dark:bg-red-400"
              />
            ) : null}
          </i>
        )
      })}
    </span>
  )
}
