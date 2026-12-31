import type { RunSpan, RunSpanStatus } from "../storage/run-listing"

/** One stretch of a day: a run, or several with one status too close together to tell apart. */
export interface RunMark {
  readonly from: Date
  /** Absent while the run has not ended. */
  readonly to?: Date
  readonly status: RunSpanStatus
  readonly runs: number
}

/** How one definition's runs went over a day. */
export interface DefinitionRunDay {
  readonly definitionId: string
  readonly total: number
  readonly failed: number
  /** The middle duration of the runs that succeeded. Absent under three of them. */
  readonly usualMs?: number
  /**
   * Absent when the latest run to end did not fail. On a sync of an OAuth connector each account
   * is followed on its own, and one that fails is enough. One the sync no longer reads, once it was
   * disconnected or its owner suspended, has nothing left to mend.
   */
  readonly failing?: {
    /** When the first of the failures in a row started, or the first of this day. */
    readonly since: Date
    readonly inARow: number
    /** The last of them, whose logs say why. */
    readonly runId: string
  }
  /** The run that started last. */
  readonly latest: Pick<RunSpan, "status" | "startedAt" | "finishedAt">
  /** In the order they started. */
  readonly marks: readonly RunMark[]
}

/**
 * Runs with one status and less than this between them share a mark, whatever ran in between. A day
 * is drawn about 500 pixels wide, three minutes to a pixel: the 288 runs of a five-minute schedule
 * are one band there, and a half-hourly one keeps its 48 marks.
 */
const JOINED_WITHIN_MS = 10 * 60_000

/** How many runs have to agree before their middle duration says how long one usually takes. */
const USUAL_FROM_RUNS = 3

/** Each definition that ran, by id. `accountsRead` leaves out the failures of every other account. */
export function summarizeRunDay(
  spans: readonly RunSpan[],
  accountsRead?: ReadonlySet<string>
): readonly DefinitionRunDay[] {
  const oldestFirst = [...spans].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
  const byDefinition = groupBy(oldestFirst, (span) => span.definitionId)

  return [...byDefinition]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([definitionId, runs]) => {
      const usualMs = usualDuration(runs)
      const failing = failuresInARow(runs, accountsRead)
      const { status, startedAt, finishedAt } = runs[runs.length - 1]!
      return {
        definitionId,
        total: runs.length,
        failed: runs.filter((run) => run.status === "failed").length,
        ...(usualMs === undefined ? {} : { usualMs }),
        ...(failing === undefined ? {} : { failing }),
        latest: { status, startedAt, ...(finishedAt === undefined ? {} : { finishedAt }) },
        marks: joinRuns(runs),
      }
    })
}

/** The middle duration of the runs that succeeded, when there are enough of them. */
export function usualDuration(runs: readonly RunSpan[]): number | undefined {
  const durations = runs
    .flatMap((run) =>
      run.status === "succeeded" && run.finishedAt
        ? [run.finishedAt.getTime() - run.startedAt.getTime()]
        : []
    )
    .sort((a, b) => a - b)
  return durations.length < USUAL_FROM_RUNS
    ? undefined
    : durations[Math.floor(durations.length / 2)]
}

function groupBy<TKey>(
  runs: readonly RunSpan[],
  keyOf: (run: RunSpan) => TKey
): ReadonlyMap<TKey, readonly RunSpan[]> {
  const groups = new Map<TKey, RunSpan[]>()
  for (const run of runs) {
    const key = keyOf(run)
    const group = groups.get(key)
    if (group) group.push(run)
    else groups.set(key, [run])
  }
  return groups
}

function failuresInARow(
  oldestFirst: readonly RunSpan[],
  accountsRead: ReadonlySet<string> | undefined
): DefinitionRunDay["failing"] {
  let failing: DefinitionRunDay["failing"]
  let last: RunSpan | undefined
  for (const [account, runs] of groupBy(oldestFirst, (run) => run.connectionId)) {
    if (account !== undefined && accountsRead?.has(account) === false) continue

    // A cancelled or superseded run says nothing about whether the next one works.
    const ended = runs.filter((run) => run.status === "succeeded" || run.status === "failed")
    const latest = ended.slice(ended.map((run) => run.status).lastIndexOf("succeeded") + 1)
    const [first] = latest
    const newest = latest.at(-1)
    if (!first || !newest) continue

    if (!last || newest.startedAt > last.startedAt) last = newest
    failing = {
      since: failing && failing.since < first.startedAt ? failing.since : first.startedAt,
      inARow: Math.max(failing?.inARow ?? 0, latest.length),
      runId: last.id,
    }
  }
  return failing
}

function joinRuns(oldestFirst: readonly RunSpan[]): readonly RunMark[] {
  const marks: RunMark[] = []
  // Where each status's latest mark is: a failure between two successes does not split them.
  const latest = new Map<RunSpanStatus, number>()
  for (const { startedAt, finishedAt, status } of oldestFirst) {
    const index = latest.get(status)
    const last = index === undefined ? undefined : marks[index]
    if (
      index !== undefined &&
      last?.to !== undefined &&
      finishedAt !== undefined &&
      startedAt.getTime() - last.to.getTime() < JOINED_WITHIN_MS
    ) {
      const to = last.to > finishedAt ? last.to : finishedAt
      marks[index] = { ...last, to, runs: last.runs + 1 }
      continue
    }
    latest.set(status, marks.length)
    marks.push({
      from: startedAt,
      ...(finishedAt === undefined ? {} : { to: finishedAt }),
      status,
      runs: 1,
    })
  }
  return marks
}
