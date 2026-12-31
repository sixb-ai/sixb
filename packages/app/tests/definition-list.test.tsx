import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, within } from "@testing-library/react"
import { RefreshCw } from "lucide-react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { SectionsProvider } from "../src/pages"
import {
  type DefinitionItem,
  DefinitionList,
} from "../src/pages/console/definitions/definition-list"
import { DefinitionPanel } from "../src/pages/console/definitions/definition-panel"
import type { DefinitionDay, RunDay } from "../src/pages/console/definitions/run-day"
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

let sockets: ReturnType<typeof stubWebSockets> | undefined
beforeAll(() => {
  sockets = stubWebSockets()
})
afterEach(cleanup)
afterAll(() => {
  sockets?.restore()
})

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

type Listed = Omit<DefinitionItem, "panel">

const item = (id: string, folder: string, more: Partial<Listed> = {}): Listed => ({
  id,
  folder,
  failing: false,
  lastRanAt: ago(30),
  figures: ["120", "4s"],
  never: "Never run",
  ...more,
})

const items = [
  item("sync-github-labels", "github", { keywords: ["Issue label"] }),
  item("sync-github-commits", "github", { failing: true }),
  item("sync-google-calendars", "google"),
  item("sync-google-messages", "google", { lastRanAt: undefined }),
]

const definitionDay = (definitionId: string, more: Partial<DefinitionDay>): DefinitionDay => ({
  definitionId,
  total: 1,
  failed: 0,
  latest: { status: "succeeded", startedAt: ago(30), finishedAt: ago(30) },
  marks: [],
  ...more,
})

const day: RunDay = {
  behindMs: 0,
  pending: false,
  failed: false,
  byId: new Map(
    [
      definitionDay("sync-github-commits", {
        failing: { since: ago(185), inARow: 4, runId: "run_2" },
      }),
      definitionDay("sync-google-calendars", {
        usualMs: 60_000,
        marks: [{ status: "running", from: ago(20), runs: 1 }],
      }),
    ].map((definition) => [definition.definitionId, definition])
  ),
}

const runs = [
  {
    id: "run_2",
    status: "failed",
    startedAt: ago(5),
    finishedAt: ago(5),
    error: { code: "sync.execution_failed", message: "GitHub answered 401" },
  },
  { id: "run_1", status: "succeeded", startedAt: ago(200), finishedAt: ago(199) },
]

function Address() {
  const { pathname, search } = useLocation()
  return <output>{pathname + search}</output>
}

/** Each test lists a page of its own: closed folders are remembered by page. */
function renderList(
  page: string,
  path = "/console/syncs",
  underWay: readonly {
    readonly id: string
    readonly status: string
    readonly startedAt: string
  }[] = [],
  listed: readonly Listed[] = items,
  overlaps = false
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  queryClient.setQueryDefaults([], { queryFn: () => null })
  return render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[path]}>
          <Address />
          <DefinitionList
            page={page}
            kind="sync"
            title="Syncs"
            columns={["Rows", "Took"]}
            items={listed.map((each) => ({
              ...each,
              panel: (
                <DefinitionPanel
                  open={{ label: "Open sync", href: `/console/syncs/${each.id}` }}
                  facts={[{ label: "Mode", value: "Snapshot" }]}
                  action={<button type="button">Sync now</button>}
                  cancels="sync"
                  overlaps={overlaps}
                  runs={{ data: { runs: [...underWay, ...runs] }, error: null }}
                />
              ),
            }))}
            error={null}
            day={day}
            empty={{ icon: RefreshCw, title: "No syncs", description: "" }}
          />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
}

const rows = (view: ReturnType<typeof renderList>) =>
  view.getAllByRole("link").flatMap((link) => {
    const id = link.getAttribute("title")
    return id?.startsWith("sync-") ? [id] : []
  })

test("a row says what is wrong or under way, and its latest figures otherwise", () => {
  const view = renderList("syncs")

  expect(view.getByTitle("sync-github-commits").textContent).toBe("commitsFailing 3h")
  expect(view.getByTitle("sync-google-calendars").textContent).toBe("calendarsRunning 20m")
  expect(view.getByTitle("Usually 1m")).toBeDefined()
  expect(view.getByTitle("sync-github-labels").textContent).toBe("labels1204s")
  expect(view.getByTitle("sync-google-messages").textContent).toBe("messagesNever run")
})

test("a closed folder counts what fails in it, and stays closed after a visit elsewhere", () => {
  const view = renderList("pipelines")
  fireEvent.click(view.getByRole("button", { name: /^github/ }))

  expect(rows(view)).toEqual(["sync-google-calendars", "sync-google-messages"])
  expect(view.getByRole("button", { name: /^github/ }).textContent).toBe("github21 failing")

  view.unmount()
  expect(rows(renderList("pipelines"))).toHaveLength(2)
  cleanup()
  // The way back from one of its definitions opens it.
  expect(rows(renderList("pipelines", "/console/pipelines?folder=github"))).toHaveLength(4)
})

test("a search and a filter look inside closed folders", () => {
  const view = renderList("projections", "/console/projections?show=failing")
  // React DOM may have loaded before Happy DOM, and then sees typing through its fallback: a keyup
  // in the field that has focus.
  const type = (value: string) => {
    const search = view.getByLabelText("Find in Syncs")
    fireEvent.focusIn(search)
    fireEvent.input(search, { target: { value } })
    fireEvent.keyUp(search, { key: value.at(-1) })
  }
  expect(rows(view)).toEqual(["sync-github-commits"])

  fireEvent.click(view.getByRole("tab", { name: "All 4" }))
  fireEvent.click(view.getByRole("button", { name: /^google/ }))
  type("GOOGLE")
  expect(rows(view)).toEqual(["sync-google-calendars", "sync-google-messages"])

  type("issue")
  expect(rows(view)).toEqual(["sync-github-labels"])

  type("invoices")
  expect(view.getByText("Nothing matches")).toBeDefined()
})

test("a row opens its panel, the arrow keys go to its neighbours, and Escape closes it", () => {
  const view = renderList("workflows", "/console/syncs?show=all")
  const address = () => view.container.querySelector("output")?.textContent
  const press = (key: string) => fireEvent.keyDown(document.body, { key })

  fireEvent.click(view.getByTitle("sync-github-commits"))
  const panel = within(view.getByRole("complementary", { name: "Commits" }))
  expect(panel.getByText("GitHub answered 401")).toBeDefined()
  expect(panel.getByText(/^4 runs in a row, since/)).toBeDefined()
  expect(panel.getByText("Last success")).toBeDefined()
  expect(panel.getByRole("link", { name: "Open sync" }).getAttribute("href")).toBe(
    "/console/syncs/sync-github-commits"
  )

  press("ArrowDown")
  expect(view.getByRole("complementary", { name: "Labels" })).toBeDefined()
  press("ArrowDown")
  press("ArrowUp")
  expect(address()).toBe("/console/syncs?show=all&open=sync-github-labels")
  // Typing in the list is not moving through it.
  fireEvent.keyDown(view.getByLabelText("Find in Syncs"), { key: "ArrowDown" })
  expect(address()).toEndWith("open=sync-github-labels")

  press("Escape")
  expect(view.queryByRole("complementary") === null).toBe(true)
  // Back at the list it was opened from, not at the row looked at before.
  expect(address()).toBe("/console/syncs?show=all")
})

// What a panel holds comes next after its row, not after every other row.
test("a panel takes the focus, and gives it back to the row", () => {
  const view = renderList("datasets")
  const row = view.getByTitle("sync-github-commits")
  row.focus()
  fireEvent.click(row)
  const panel = view.getByRole("complementary", { name: "Commits" })
  expect(document.activeElement === panel).toBe(true)

  // The arrows still go through the list from there, but not from what is in the panel.
  fireEvent.keyDown(within(panel).getByRole("link", { name: "Open sync" }), { key: "ArrowDown" })
  expect(view.queryByRole("complementary", { name: "Labels" }) === null).toBe(true)
  fireEvent.keyDown(panel, { key: "ArrowDown" })
  const labels = view.getByRole("complementary", { name: "Labels" })
  expect(document.activeElement === labels).toBe(true)

  fireEvent.keyDown(labels, { key: "Escape" })
  expect(document.activeElement?.getAttribute("title")).toBe("sync-github-labels")
})

// Removal proof: drop the provider's key from DefinitionList, and the second panel opens where the
// first was scrolled to, without the focus.
test("the next row's panel opens at its top, though both rows have one name", () => {
  const view = renderList("schedules", "/console/syncs?open=sync-crm-contacts", undefined, [
    item("sync-crm-contacts", "crm"),
    item("sync-mail-contacts", "mail"),
  ])
  const first = view.getByRole("complementary", { name: "Contacts" })
  first.scrollTop = 240
  fireEvent.keyDown(first, { key: "ArrowDown" })

  const second = view.getByRole("complementary", { name: "Contacts" })
  expect(within(second).getByTitle("sync-mail-contacts")).toBeDefined()
  expect(second.scrollTop).toBe(0)
  expect(document.activeElement === second).toBe(true)
})

test("an address that opens a row opens the folder it is in", () => {
  const view = renderList("actions")
  fireEvent.click(view.getByRole("button", { name: /^github/ }))
  view.unmount()

  const opened = renderList("actions", "/console/syncs?open=sync-github-labels")
  const row = opened.container.querySelector("a[data-row][aria-current]")
  expect(row?.getAttribute("title")).toBe("sync-github-labels")

  fireEvent.click(opened.getByRole("button", { name: "Close the panel" }))
  expect(opened.queryByRole("complementary") === null).toBe(true)
})

test("a run under way is cancelled where its sync is started, and several each on their row", () => {
  const running = (id: string) => ({ id, status: "running", startedAt: ago(1) })
  const offers = (underWay: Parameters<typeof renderList>[2], overlaps = false) => {
    const path = "/console/syncs?open=sync-github-labels"
    const view = renderList("syncs", path, underWay, items, overlaps)
    const panel = view.getByRole("complementary", { name: "Labels" })
    const names = within(panel)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "")
      .filter((name) => /cancel|sync now/i.test(name))
    view.unmount()
    return names
  }

  expect(offers([])).toEqual(["Sync now"])
  expect(offers([running("run_3")])).toEqual(["Cancel run"])
  // Another can start beside it: what starts one stays, with the form someone may be filling in.
  expect(offers([running("run_3")], true)).toEqual(["Sync now", "Cancel run"])
  expect(offers([running("run_4"), running("run_3")])).toEqual([
    "Sync now",
    "Cancel the run of sync-github-labels",
    "Cancel the run of sync-github-labels",
  ])
})
