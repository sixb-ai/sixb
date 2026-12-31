import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { ConsoleOverviewPage, SectionsProvider } from "../src/pages"
import { DAY_MS, type RunMark } from "../src/pages/console/definitions/run-day"
import { dayBars } from "../src/pages/console/overview/day-bars"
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
client.setConfig({ baseUrl: "https://api.sixb.test" })
beforeAll(() => {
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

const sync = (id: string, more: object = {}) => ({
  id,
  folder: id.split("-")[1],
  mode: "snapshot",
  connector: { id: id.split("-")[1], type: "http" },
  target: { kind: "dataset", dataset: { id: "rows", schema: { columns: [] } } },
  triggers: [],
  latestRun: { id: `run-${id}`, status: "succeeded", startedAt: ago(30), finishedAt: ago(30) },
  ...more,
})
const revoked = { code: "sync.execution_failed", message: "Mercury answered 401" }
const failed = (id: string) => ({
  id: `run-${id}`,
  status: "failed",
  startedAt: ago(10),
  finishedAt: ago(10),
  error: revoked,
})
const signedOut = (needsReconnecting: number) => ({
  latestRun: failed("google"),
  accounts: { total: 4, running: 0, needsReconnecting, failing: 0, synced: 2 },
})
const day = (definitionId: string, more: object = {}) => ({
  definitionId,
  total: 1,
  failed: 0,
  latest: { status: "succeeded", startedAt: ago(30), finishedAt: ago(30) },
  marks: [],
  ...more,
})
const running = (definitionId: string, more: object = {}) => ({
  kind: "sync",
  id: `run-${definitionId}`,
  definitionId,
  status: "running",
  startedAt: ago(1),
  ...more,
})

const days: Record<string, readonly object[]> = {
  sync: [
    day("sync-mercury-customers", {
      total: 9,
      failed: 3,
      failing: { since: ago(185), inARow: 3, runId: "run-mercury" },
    }),
    day("sync-github-files", {
      usualMs: 60_000,
      marks: [{ status: "running", from: ago(90), runs: 1 }],
    }),
    day("sync-google-mail", {
      failed: 1,
      failing: { since: ago(20), inARow: 1, runId: "run-mail" },
    }),
  ],
  webhook: [
    day("github/push", { failed: 1, failing: { since: ago(5), inARow: 1, runId: "delivery" } }),
    day("github/release"),
  ],
}

const project = {
  "/api/connectors": [
    { id: "google", type: "google", syncIds: [], webhooks: [] },
    { id: "github", type: "github", syncIds: [], webhooks: [{ id: "push" }, { id: "release" }] },
  ],
  "/api/syncs": [
    sync("sync-mercury-customers", { latestRun: failed("mercury") }),
    sync("sync-github-files"),
    sync("sync-google-mail", { accounts: signedOut(1).accounts, latestRun: failed("mail") }),
    sync("sync-google-calendar", signedOut(2)),
  ],
  "/api/pipelines": [
    {
      id: "invoices",
      triggers: [],
      graph: { kind: "sequence", nodes: [] },
      latestRun: { ...failed("invoices"), error: { ...revoked, message: "No such column" } },
    },
  ],
  "/api/projections": { objectProjections: [], linkProjections: [], telemetryProjections: [] },
  "/api/workflows": [],
  "/api/actions": [],
  "/api/runs/active": {
    runs: [
      running("sync-github-files", { startedAt: ago(90), rowsRead: 1204, canCancel: true }),
      running("invoices", { kind: "pipeline", step: { number: 2, total: 3 } }),
      running("removed-by-a-deploy", { kind: "projection", status: "queued" }),
    ],
    total: 3,
  },
}

/** The last line of a run that failed, as `GET /api/logs` answers it. */
const failureLine = (runId: string, message: string) => ({
  count: 1,
  lines: [
    {
      level: "error",
      message,
      fields: { error: { name: "Error", code: "sync.execution_failed" } },
      at: ago(10),
      context: { run: { kind: "sync", id: runId } },
      cursor: "l1.1",
    },
  ],
  hasMore: false,
})

function Address() {
  const { pathname, search } = useLocation()
  return <output>{pathname + search}</output>
}

/** The page on what the API answers. What a test leaves out answers 503, as does the
 * day of the kind it names as `noDay`. */
function renderOverview(answers: Readonly<Record<string, unknown>>) {
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(new Request(input, init).url)
    const kind = searchParams.get("kind") ?? ""
    if (pathname === "/api/runs/day" && answers[pathname] !== null && answers.noDay !== kind) {
      const definitions = days[kind] ?? []
      return Response.json({ from: ago(24 * 60), to: ago(0), definitions })
    }
    const answer = answers[pathname]
    return answer
      ? Response.json(answer)
      : Response.json({ error: "Storage is unavailable." }, { status: 503 })
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  queryClient.setQueryDefaults(getAuthSessionQueryKey(), { staleTime: Number.POSITIVE_INFINITY })
  return render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={["/console/overview"]}>
          <Address />
          <ConsoleOverviewPage />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
}

/** The rows of the section with this heading, as they read. */
function rows(view: ReturnType<typeof renderOverview>, heading: RegExp) {
  const section = view.getByRole("heading", { name: heading }).closest("section")
  return within(section as HTMLElement).getAllByRole("listitem")
}

test("lists what fails first, then late runs and the connectors at fault", async () => {
  const view = renderOverview(project)
  // Someone who may not read logs, or this API without them, still has what the run's record says.
  await waitFor(() => view.getByText("Mercury answered 401"))

  const attention = rows(view, /^Needs attention/).map((row) => row.textContent)
  expect(attention).toHaveLength(5)
  expect(attention[0]).toContain("invoicesNo such columnPipelineSince")
  expect(attention[1]).toContain("mercury / customersMercury answered 401Sync3 in a row since")
  expect(attention[2]).toContain("github / filesUsually 1mSyncRunning 1h 30m")
  // One connector, not each of its syncs, whatever failed on the accounts that signed out.
  expect(attention[3]).toContain("google2 accounts")
  expect(attention[4]).toContain("github1 webhook failing")
})

test("lists every run under way, with how far it is", async () => {
  const view = renderOverview(project)
  await waitFor(() => view.getByText(/of about 1m/))
  // What waits its turn is listed, not counted.
  expect(view.getByRole("heading", { name: /^Running/ }).textContent).toBe("Running2")

  const [late, step, queued] = rows(view, /^Running/).map((row) => row.textContent)
  expect(late).toContain("github / files1,204 rows readSync1h 30m of about 1m")
  expect(step).toContain("invoicesStep 2 of 3Pipeline")
  expect(queued).toContain("removed-by-a-deployProjectionQueued")

  // Only the run this person may cancel offers it.
  const cancels = view.getAllByRole("button", { name: /^Cancel the run/ })
  expect(cancels.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Cancel the run of sync-github-files",
  ])
})

// A definition can need attention and run at once. Regression proof: look for the next row from the
// first open one in `useRowKeys`, and the last ArrowDown stays on `github / files`.
test("a row opens its panel on the page, and the arrow keys pass one listed twice", async () => {
  const view = renderOverview(project)
  await waitFor(() => view.getByText(/of about 1m/))
  await waitFor(() => view.getByText(/3 in a row since/))
  const open = () => view.container.querySelector("output")?.textContent
  const down = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" })

  fireEvent.click(view.getByRole("link", { name: "mercury / customers" }))
  expect(view.getByRole("complementary", { name: "Customers" })).toBeDefined()
  expect(open()).toBe("/console/overview?open=sync%3Async-mercury-customers")

  down()
  expect(open()).toEndWith("sync-github-files")
  down()
  expect(open()).toEndWith("invoices")
})

test("a project with nothing wrong and nothing running says so", async () => {
  const quiet = {
    ...project,
    "/api/connectors": [],
    "/api/syncs": [sync("sync-mercury-invoices")],
    "/api/pipelines": [],
    "/api/runs/active": { runs: [], total: 0 },
  }
  const view = renderOverview(quiet)
  await waitFor(() => view.getByText("Nothing is failing"))
  await waitFor(() => view.getByText("Nothing is running"))
})

// Regression proof: drop `incomplete` from the page, and it says that nothing is failing.
test("a list that did not load is not a project where nothing fails", async () => {
  const view = renderOverview({
    ...project,
    "/api/syncs": undefined,
    "/api/pipelines": [],
    "/api/runs/active": undefined,
    "/api/runs/day": null,
  })
  await waitFor(() => view.getByText("Some of the project could not be loaded."))
  await waitFor(() => view.getByText("What is running could not be loaded."))
  await waitFor(() => view.getByText("The last 24 hours could not be loaded."))
  expect(view.queryByText("Nothing is failing") === null).toBe(true)
})

test("a day that did not load for one kind leaves the others, and says so", async () => {
  const view = renderOverview({ ...project, noDay: "pipeline" })
  await waitFor(() => view.getByText(/3 in a row since/))
  await waitFor(() => view.getByText("The last 24 hours could not be loaded."))
  expect(rows(view, /^Needs attention/)).toHaveLength(5)
})

test("what failed and runs again still needs attention", async () => {
  const again = { id: "run-again", status: "running", startedAt: ago(1) }
  const view = renderOverview({
    ...project,
    "/api/connectors": [],
    "/api/syncs": [sync("sync-mercury-customers", { latestRun: again })],
    "/api/pipelines": [],
  })
  await waitFor(() => view.getByText(/3 in a row since/))
  expect(rows(view, /^Needs attention/)).toHaveLength(1)
})

// Red check: take the latest run's message first, as its record has it, and each case shows that.
test.each([
  ["failed", "Sync execution failed."],
  ["cancelled", "Execution was cancelled."],
  ["running", undefined],
])("says what the code threw, while the latest run is %s", async (status, message) => {
  const latestRun = {
    id: status === "failed" ? "run-mercury" : "run-after",
    status,
    startedAt: ago(1),
    ...(message ? { error: { code: "sync.execution_failed", message } } : {}),
  }
  const view = renderOverview({
    ...project,
    "/api/connectors": [],
    "/api/syncs": [sync("sync-mercury-customers", { latestRun })],
    "/api/pipelines": [],
    "/api/logs": failureLine("run-mercury", "Mercury answered 401: the key was revoked"),
  })

  await waitFor(() => view.getByText("Mercury answered 401: the key was revoked"))
  expect(rows(view, /^Needs attention/)[0]?.textContent).toContain("3 in a row since")
})

test("a day's bars count each run in the quarter of an hour it started", () => {
  const now = Date.UTC(2026, 11, 30, 12)
  const at = (minutes: number) => new Date(now - DAY_MS + minutes * 60_000).toISOString()
  const marks: RunMark[] = [
    // A band: four runs, fifteen minutes apart.
    { status: "succeeded", from: at(0), to: at(60), runs: 4 },
    { status: "failed", from: at(16), to: at(17), runs: 1 },
    { status: "running", from: at(120), runs: 1 },
  ]
  const bars = dayBars(marks, now)

  expect(bars).toHaveLength(96)
  expect(bars.slice(0, 5).map(({ runs, failed }) => [runs, failed])).toEqual([
    [1, 0],
    [2, 1],
    [1, 0],
    [1, 0],
    [0, 0],
  ])
  // What has not ended is a matter of now.
  expect(bars[8]).toEqual({ runs: 0, failed: 0, active: 0 })
  expect(bars[95]).toEqual({ runs: 0, failed: 0, active: 1 })
})
