import type { LogLevel } from "../../logging/types"
import type { CountLogsInput, LogCount } from "./types"

/** Counts lines by the span they were logged in and their level. */
export class LogCounter {
  private readonly counts = new Map<string, { span: number; level: LogLevel; lines: number }>()

  constructor(private readonly input: Pick<CountLogsInput, "from" | "everyMs">) {}

  /** `loggedAt` is in milliseconds. */
  add(loggedAt: number, level: LogLevel): void {
    this.addSpan(Math.floor((loggedAt - this.input.from.getTime()) / this.input.everyMs), level, 1)
  }

  /** `span` is its place among those the count covers, from 0. */
  addSpan(span: number, level: LogLevel, lines: number): void {
    const key = `${span}:${level}`
    const counted = this.counts.get(key)
    if (counted) counted.lines += lines
    else this.counts.set(key, { span, level, lines })
  }

  /** Oldest first. */
  result(): readonly LogCount[] {
    const { from, everyMs } = this.input
    return [...this.counts.values()]
      .sort((a, b) => a.span - b.span || a.level.localeCompare(b.level))
      .map(({ span, level, lines }) => ({
        from: new Date(from.getTime() + span * everyMs),
        level,
        lines,
      }))
  }
}
