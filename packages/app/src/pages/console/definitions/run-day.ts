import type { GetRunDayData, GetRunDayResponse } from "@sixb/client"
import { getRunDayOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"

export type RunKind = GetRunDayData["query"]["kind"]
type ReadDay = GetRunDayResponse["definitions"][number]
export interface DefinitionDay extends ReadDay {
  /** The days it is made of. Each has a usual time of its own, and the whole has none. */
  readonly sources?: readonly DefinitionDay[]
}
export type RunMark = ReadDay["marks"][number]

export const DAY_MS = 24 * 60 * 60_000
/** Events refresh it sooner, on the kinds that have them. */
export const DAY_REFRESH_MS = 60_000

/** How the last 24 hours went for each definition of a kind. */
export interface RunDay {
  readonly byId: ReadonlyMap<string, DefinitionDay>
  /** How far this computer's clock is behind the server's, whose times the marks are in. */
  readonly behindMs: number
  readonly pending: boolean
  readonly failed: boolean
}

export function useRunDay(kind: RunKind, { enabled = true } = {}): RunDay {
  const { data, dataUpdatedAt, isError } = useQuery({
    ...getRunDayOptions({ query: { kind } }),
    enabled,
    retry: false,
    refetchInterval: DAY_REFRESH_MS,
  })
  return useMemo(
    () => ({
      byId: new Map(data?.definitions.map((definition) => [definition.definitionId, definition])),
      behindMs: data ? new Date(data.to).getTime() - dataUpdatedAt : 0,
      pending: !data && !isError,
      failed: isError && !data,
    }),
    [data, dataUpdatedAt, isError]
  )
}

/** Several definitions' days as one, such as a dataset's from everything that writes it. */
function mergeDays(
  id: string,
  each: readonly (DefinitionDay | undefined)[]
): DefinitionDay | undefined {
  const [first, ...others] = each.filter((day) => day !== undefined)
  if (!first || others.length === 0) return first && { ...first, definitionId: id }

  const days = [first, ...others]
  return {
    definitionId: id,
    total: days.reduce((sum, day) => sum + day.total, 0),
    failed: days.reduce((sum, day) => sum + day.failed, 0),
    failing: days
      .flatMap((day) => day.failing ?? [])
      .reduce<DefinitionDay["failing"]>((a, b) => (a && a.since <= b.since ? a : b), undefined),
    latest: days.map((day) => day.latest).reduce((a, b) => (b.startedAt > a.startedAt ? b : a)),
    marks: [...mergeMarks(days.flatMap((day) => day.marks))],
    sources: days,
  }
}

/** The day of items that do not run themselves, each from the definitions whose runs are its own. */
export function mergedRunDay(
  sources: readonly RunDay[],
  items: readonly {
    readonly id: string
    readonly days: readonly (DefinitionDay | undefined)[]
  }[]
): RunDay {
  return {
    byId: new Map(
      items.flatMap(({ id, days }) => {
        const day = mergeDays(id, days)
        return day ? [[id, day] as const] : []
      })
    ),
    behindMs: sources[0]?.behindMs ?? 0,
    pending: sources.some((day) => day.pending),
    failed: sources.some((day) => day.failed),
  }
}

/** What a list says about a definition, from its day and its latest run. */
export interface DefinitionState {
  /** The last of its runs to end failed. `since` is absent when no run of the day says when that began. */
  readonly failing?: { readonly since?: Date }
  readonly active?: {
    readonly status: "running" | "queued" | "waiting"
    readonly since: Date
    readonly usualMs?: number
    /** It has taken much longer than it usually does. */
    readonly late: boolean
  }
}

export function definitionState(
  day: DefinitionDay | undefined,
  failing: boolean,
  now: number
): DefinitionState {
  const active = activeRun(day?.sources ?? (day ? [day] : []), now)
  return {
    ...(failing ? { failing: day?.failing ? { since: new Date(day.failing.since) } : {} } : {}),
    ...(active ? { active } : {}),
  }
}

/** The one to report of the runs that have not ended: a late one, the longest, then what waits. */
function activeRun(days: readonly DefinitionDay[], now: number): DefinitionState["active"] {
  for (const status of ["running", "queued", "waiting"] as const) {
    const runs = days.flatMap(({ marks, usualMs }) => {
      const mark = marks.find((candidate) => candidate.status === status && !candidate.to)
      if (!mark) return []
      const since = new Date(mark.from)
      const late = status === "running" && isLate(now - since.getTime(), usualMs)
      return [{ status, since, usualMs, late }]
    })
    const [first] = runs.sort(
      (a, b) => Number(b.late) - Number(a.late) || a.since.getTime() - b.since.getTime()
    )
    if (first) return first
  }
  return undefined
}

/** Three times the usual, and five minutes over it: twice a two-second run is nothing to show. */
export function isLate(elapsedMs: number, usualMs: number | undefined): boolean {
  return usualMs !== undefined && elapsedMs > Math.max(3 * usualMs, usualMs + 5 * 60_000)
}

/**
 * The runs of several definitions as marks on one line. Those that touch are one: they started
 * together, off one schedule, and drawn over each other would only look darker.
 */
export function mergeMarks(marks: readonly RunMark[]): readonly RunMark[] {
  const merged: RunMark[] = []
  const latest = new Map<RunMark["status"], number>()
  for (const mark of [...marks].sort((a, b) => a.from.localeCompare(b.from))) {
    const index = latest.get(mark.status)
    const last = index === undefined ? undefined : merged[index]
    if (
      index === undefined ||
      !last ||
      (last.to && timeOf(mark.from) - timeOf(last.to) >= PIXEL_MS)
    ) {
      latest.set(mark.status, merged.length)
      merged.push(mark)
      continue
    }
    // One still going reaches now, whatever ends inside it.
    const to = last.to && mark.to && (last.to > mark.to ? last.to : mark.to)
    merged[index] = {
      from: last.from,
      status: last.status,
      runs: last.runs + mark.runs,
      ...(to ? { to } : {}),
    }
  }
  return merged
}

/** About a pixel of a day's width: two marks closer than that touch. */
const PIXEL_MS = 3 * 60_000

function timeOf(timestamp: string): number {
  return new Date(timestamp).getTime()
}

/** The local hours a day is marked at, as fractions of the 24 hours that end `now`. */
export function dayTicks(now: number): readonly { readonly at: Date; readonly left: number }[] {
  const start = now - DAY_MS
  const tick = new Date(start)
  tick.setHours(Math.ceil((tick.getHours() + 1) / 6) * 6, 0, 0, 0)

  const ticks: { at: Date; left: number }[] = []
  while (tick.getTime() < now) {
    ticks.push({ at: new Date(tick), left: dayPosition(tick.getTime(), now) })
    tick.setHours(tick.getHours() + 6)
  }
  return ticks
}

/** Where a time is in the 24 hours that end `now`, from 0 to 1. */
export function dayPosition(time: number, now: number): number {
  return Math.min(1, Math.max(0, (time - (now - DAY_MS)) / DAY_MS))
}
