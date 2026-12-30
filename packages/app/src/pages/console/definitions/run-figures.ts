import { formatDuration, useNumbers } from "../../section-ui"
import type { DefinitionItem } from "./definition-list"
import { isFailing } from "./failing"
import { useDefinitionMessages } from "./messages"
import type { RunDay } from "./run-day"

interface LatestRun {
  readonly status: string
  readonly queuedAt?: string
  readonly startedAt?: string
  readonly finishedAt?: string
}

/** The figures of a definition that its runs alone describe: how many of them, and how long the latest took. */
export function useRunFigures(day: RunDay) {
  const messages = useDefinitionMessages()
  const numbers = useNumbers()
  return {
    columns: [messages.runs, messages.took] as const,
    of(
      id: string,
      latestRun: LatestRun | null
    ): Pick<DefinitionItem, "failing" | "lastRanAt" | "figures" | "never"> {
      const total = day.byId.get(id)?.total
      return {
        failing: isFailing({ latestRun }),
        lastRanAt: latestRun?.startedAt ?? latestRun?.queuedAt,
        figures: [
          total === undefined ? null : numbers.count(total),
          formatDuration(latestRun?.startedAt, latestRun?.finishedAt),
        ],
        never: messages.neverRun,
      }
    },
  }
}
