import { getStatusOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { useFormat, useNumbers, Warning } from "../section-ui"
import { useConsoleMessages } from "./messages"

const REFRESH_MS = 30_000

/**
 * Says that the orchestrator is behind on the project's events, above the pages of what events
 * start: nothing else there tells a schedule that is late from one that never fired.
 */
export function LateEvents() {
  const messages = useConsoleMessages().lateEvents
  const format = useFormat()
  const numbers = useNumbers()
  const { data } = useQuery({
    ...getStatusOptions(),
    refetchInterval: REFRESH_MS,
    retry: false,
  })

  const events = data?.events
  if (events?.missed) return <Warning>{messages.missed}</Warning>
  if (!events?.late || events.since === null) return null

  const count = numbers.count(events.behind)

  return <Warning>{messages.notice(events.behind, count, format.relative(events.since))}</Warning>
}
