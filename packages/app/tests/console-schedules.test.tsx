import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { ConsoleSchedulesPage, SectionsProvider } from "../src/pages"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

const originalConfig = client.getConfig()
let sockets: ReturnType<typeof stubWebSockets> | undefined
beforeAll(() => {
  client.setConfig({ baseUrl: "https://api.sixb.test" })
  sockets = stubWebSockets()
})
afterEach(() => {
  cleanup()
  client.setConfig({ fetch: originalConfig.fetch })
})
afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
})

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const nightly = {
  id: "nightly",
  folder: "finance",
  trigger: { type: "cron", expression: "0 7 * * *", timeZone: "America/New_York" },
  starts: [
    { kind: "sync", id: "sync-invoices" },
    { kind: "workflow", id: "remind" },
  ],
  // Half a minute more than its two hours, for the time the test takes.
  nextAt: ago(-120.5),
  canRun: true,
}
const onEvent = (id: string, event: object) => ({
  id,
  folder: "finance",
  trigger: { type: "event", topic: "objects", eventTypes: [], conditional: false, ...event },
  starts: [{ kind: "pipeline", id: "totals" }],
  canRun: false,
})

/** The page on these schedules, whose sync has failed three times in a row. */
function renderSchedules(schedules: readonly object[], open?: string) {
  const requests: string[] = []
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const { pathname, searchParams } = new URL(request.url)
    if (request.method !== "GET") requests.push(`${request.method} ${pathname}`)
    if (pathname === "/api/schedules") return Response.json(schedules)
    if (pathname !== "/api/runs/day") return Response.json({})
    const failing = {
      definitionId: "sync-invoices",
      total: 9,
      failed: 3,
      failing: { since: ago(185), inARow: 3 },
      latest: { status: "failed", startedAt: ago(5), finishedAt: ago(5) },
      marks: [],
    }
    const definitions = searchParams.get("kind") === "sync" ? [failing] : []
    return Response.json({ from: ago(24 * 60), to: ago(0), definitions })
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  queryClient.setQueryDefaults(getAuthSessionQueryKey(), { staleTime: Number.POSITIVE_INFINITY })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[`/console/schedules${open ? `?open=${open}` : ""}`]}>
          <ConsoleSchedulesPage />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
  return { view, requests }
}

test("a schedule says when it is next, and that what it starts is failing", async () => {
  const { view, requests } = renderSchedules([nightly], "nightly")
  const panel = await waitFor(() => view.getByRole("complementary"))
  await waitFor(() => within(panel).getByText("Failing"))

  const text = panel.textContent?.replace(/\s/g, " ")
  expect(text).toContain("Every day at 7:00 AM0 7 * * *")
  expect(text).toContain("America/New York")
  expect(
    within(panel)
      .getAllByRole("listitem")
      .map((row) => row.textContent)
  ).toEqual(["Syncsync-invoicesFailing", "Workflowremind"])
  expect(view.getAllByText("2h").length).toBeGreaterThan(0)

  fireEvent.click(within(panel).getByRole("button", { name: "Run now" }))
  await waitFor(() => expect(requests).toEqual(["POST /api/schedules/nightly/runs"]))
})

for (const [event, reads] of [
  [
    { datasetId: "raw.orders", eventTypes: ["dataset.version.committed"] },
    "raw.orders has a new version",
  ],
  [
    { syncId: "sync-orders", runStatus: "failed", eventTypes: ["sync.run.finished"] },
    "sync-orders fails",
  ],
  [{ pipelineId: "totals", eventTypes: ["pipeline.run.finished"] }, "totals ends"],
  [
    {
      objectTypeId: "Deal",
      propertyId: "stage",
      conditional: true,
      eventTypes: ["object.updated"],
    },
    "Deal.stage changesOnly when its condition comes true",
  ],
  [
    { objectTypeId: "Deal", eventTypes: ["object.created", "object.updated"] },
    "Deal is created or updated",
  ],
  [{ topic: "custom", eventTypes: ["order.shipped"] }, "order.shipped"],
  [{ topic: "custom" }, "custom"],
] as const) {
  test(`an event schedule reads "${reads}"`, async () => {
    const { view } = renderSchedules([onEvent("orders", event)], "orders")
    const panel = await waitFor(() => view.getByRole("complementary"))
    expect(within(panel).getByText("When").parentElement?.textContent).toBe(`When${reads}`)
    // Only a schedule on a clock can be run by hand.
    expect(within(panel).queryByRole("button", { name: "Run now" }) === null).toBe(true)
  })
}

test("a project without schedules says how to define one", async () => {
  const { view } = renderSchedules([])
  await waitFor(() => view.getByText("No schedules"))
})
