import { describe, expect, test } from "bun:test"
import { getStatusQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { LateEvents } from "../src/pages/console/late-events"

function noticeFor(events: {
  readonly behind: number
  readonly since: string | null
  readonly late: boolean
  readonly missed?: boolean
}) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(getStatusQueryKey(), {
    status: events.late ? "degraded" : "ok",
    objectTypes: 0,
    maintenance: { owner: "orchestrator", beatAt: null, stale: false, passes: [] },
    events: { target: "pipeline:rollup", missed: false, ...events },
  })

  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <LateEvents />
    </QueryClientProvider>
  )
}

describe("LateEvents", () => {
  const since = new Date(Date.now() - 12 * 60_000).toISOString()

  test("says how far behind the orchestrator is, and since when", () => {
    expect(noticeFor({ behind: 1_240, since, late: true })).toContain(
      "1,240 events behind for pipeline:rollup: the oldest was logged 12 minutes ago"
    )
  })

  test("says that events are gone, when nothing is left to read either", () => {
    expect(noticeFor({ behind: 0, since: null, late: true, missed: true })).toContain(
      "events it had not read for pipeline:rollup are gone"
    )
  })

  test("says nothing while the orchestrator reads its way through a burst", () => {
    expect(noticeFor({ behind: 1_240, since, late: false })).toBe("")
  })
})
