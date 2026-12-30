import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import {
  client,
  type GetConnectorResponse,
  type GetDatasetResponse,
  type GetLakeHealthResponse,
  type GetSyncResponse,
  type ListConnectorAccountsResponse,
  type ListDatasetRowsResponse,
  type ListSyncsResponse,
} from "@sixb/client"
import {
  getAuthSessionQueryKey,
  getConnectorQueryKey,
  getDatasetQueryKey,
  getLakeHealthQueryKey,
  getRunDayQueryKey,
  getSyncQueryKey,
  listConnectorAccountsQueryKey,
  listDatasetRowsQueryKey,
  listDatasetsQueryKey,
  listDatasetVersionsQueryKey,
  listProjectionsQueryKey,
  listSyncRunsQueryKey,
  listSyncsQueryKey,
  listWebhookRunsQueryKey,
} from "@sixb/client/hooks"
import type { FileRef } from "@sixb/core/blob-storage"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { type ReactNode, useLayoutEffect } from "react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { SyncButton } from "../src"
import {
  ConsoleConnectorPage,
  ConsoleDatasetPage,
  ConsoleDatasetsPage,
  ConsoleLakeHealthRedirect,
  ConsoleProjectionsPage,
  ConsoleSyncPage,
  ConsoleSyncsPage,
  SectionsProvider,
} from "../src/pages"
import { DatasetCell, datasetColumnNames } from "../src/pages/console/data/datasets"
import { projectionRunsPollInterval } from "../src/pages/console/data/projections"
import { DatasetStorageFacts } from "../src/pages/console/data/storage"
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
const apiUrl = "https://api.sixb.test"
const originalConfig = client.getConfig()
let sockets: ReturnType<typeof stubWebSockets> | undefined
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: apiUrl })

// Radix picks its layout effect when it loads, a no-op without a `document`, and a sheet then
// never mounts. This file or another of the run loads it before the window exists, so it is given
// React's own, and its own back after the file.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

beforeAll(() => {
  sockets = stubWebSockets()
})

// A closed sheet's focus scope gives focus back on the next task; let it run while the window is
// still here, or it lands in the next file.
afterEach(async () => {
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

function renderPage(
  ui: ReactNode,
  options: {
    readonly path: string
    readonly data?: readonly (readonly [readonly unknown[], unknown])[]
  }
) {
  // Cached answers never go stale, so a page only fetches what the test leaves out.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  for (const [key, value] of options.data ?? []) queryClient.setQueryData(key, value)
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[options.path]}>
          <Routes>
            <Route path="/console/connectors/:connectorId" element={ui} />
            <Route path="/console/datasets/:datasetId" element={ui} />
            <Route path="/console/syncs/:syncId" element={ui} />
            <Route path="*" element={ui} />
          </Routes>
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
  return { view, queryClient }
}

const now = Date.UTC(2026, 9, 7, 12)

// Removal proof: return RUN_POLL_MS unconditionally (the old `refetchInterval: 5000`) and the
// settled cases poll again.
test("projection runs poll while one is pending, or after a source commit until its run can have been queued", () => {
  expect(projectionRunsPollInterval([{ status: "queued" }], 0, now)).toBe(5000)
  expect(projectionRunsPollInterval([{ status: "running" }], 0, now)).toBe(5000)
  expect(projectionRunsPollInterval([{ status: "succeeded" }, { status: "failed" }], 0, now)).toBe(
    false
  )
  // The commit event arrives before the orchestrator persists the run it queues.
  expect(projectionRunsPollInterval([{ status: "succeeded" }], now - 59_000, now)).toBe(5000)
  expect(projectionRunsPollInterval([{ status: "succeeded" }], now - 60_000, now)).toBe(false)
})

test("dataset cells show files only in columns declared fileRef", () => {
  const fileRef: FileRef = {
    blobId: "blob_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    sizeBytes: 7789,
    fileName: "download.jpeg",
    mediaType: "image/jpeg",
  }
  // Removal proof: drop `type === "fileRef" &&` from DatasetCell and the json cell shows a file.
  const markup = (cell: ReactNode) => {
    const html = render(cell).container.innerHTML
    cleanup()
    return html
  }
  const file = markup(<DatasetCell type="fileRef" value={fileRef} hiddenLabel={null} />)
  const record = markup(<DatasetCell type="json" value={fileRef} hiddenLabel={null} />)
  expect(file).toContain(">download.jpeg<")
  expect(file).not.toContain(fileRef.blobId)
  expect(record).toContain(fileRef.blobId)
  expect(markup(<DatasetCell type="string" value="secret" hiddenLabel="Hidden" />)).not.toContain(
    "secret"
  )
})

// Removal proof: return `page.columns` from datasetColumnNames and the withheld column disappears.
test("a withheld column keeps its place in the grid", () => {
  const schema = [{ name: "id" }, { name: "email" }, { name: "plan" }]
  expect(
    datasetColumnNames(schema, {
      columns: ["id", "plan"],
      redactions: { email: { reason: "missing_clearance" } },
    })
  ).toEqual(["id", "email", "plan"])
  // A column the page left out for any other reason stays out.
  expect(datasetColumnNames(schema, { columns: ["id"] })).toEqual(["id"])
  expect(datasetColumnNames(schema)).toEqual(["id", "email", "plan"])
})

function answerWith(answer: (request: Request) => Response) {
  const api = async (input: RequestInfo | URL, init?: RequestInit) =>
    answer(new Request(input, init))
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
}

// Removal proof: drop `error.status === 404` from useLoadFailure and the outage reads "Not found".
test("a detail page says Not found for a 404 alone", async () => {
  for (const [status, heading, text] of [
    [404, "Not found", "Nothing is called “github”. It may have been renamed or removed."],
    [503, "Could not load", "Storage is unavailable."],
  ] as const) {
    answerWith(() => Response.json({ error: "Storage is unavailable." }, { status }))
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/github",
      data: [[listSyncsQueryKey(), []]],
    })
    expect(await view.findByRole("heading", { level: 1, name: heading })).toBeDefined()
    expect(view.getByText(text)).toBeDefined()
    cleanup()
  }
})

describe("a connector's webhooks", () => {
  const connector: GetConnectorResponse = {
    id: "github",
    type: "github",
    connection: null,
    syncIds: [],
    webhooks: [],
  }
  const webhook = {
    id: "push",
    method: "POST" as const,
    route: "/api/webhooks/github/push",
    bodyFormat: "json" as const,
    hasVerify: true,
    hasIdempotency: false,
  }
  const runsKey = listWebhookRunsQueryKey({
    query: { connectorId: "github", limit: "20", order: "desc" },
  })

  // Removal proof: drop `enabled` from the deliveries query and the request goes out; render the
  // sections without the `webhooks.length > 0` check and they show.
  test("stay hidden, deliveries unrequested, on a connector without any", () => {
    const { view, queryClient } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/github",
      data: [
        [getConnectorQueryKey({ path: { connectorId: "github" } }), connector],
        [listSyncsQueryKey(), []],
      ],
    })
    expect(view.getByRole("heading", { name: "Github" })).toBeDefined()
    expect(view.queryByText("Webhooks")).toBeNull()
    expect(queryClient.getQueryState(runsKey)?.fetchStatus ?? "idle").toBe("idle")
    expect(queryClient.getQueryState(runsKey)?.dataUpdatedAt ?? 0).toBe(0)
  })

  test("show their full address", () => {
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/github",
      data: [
        [
          getConnectorQueryKey({ path: { connectorId: "github" } }),
          { ...connector, webhooks: [webhook] },
        ],
        [listSyncsQueryKey(), []],
        [runsKey, { runs: [], hasMore: false, total: 0 }],
      ],
    })
    expect(view.getByText("Webhooks")).toBeDefined()
    expect(view.getByText(`POST ${apiUrl}/api/webhooks/github/push`)).toBeDefined()
    expect(view.getByText("No deliveries yet")).toBeDefined()
  })
})

describe("SyncButton", () => {
  const sync = (latestRun: GetSyncResponse["latestRun"]): GetSyncResponse => ({
    id: "sync-orbit",
    mode: "snapshot",
    connector: { id: "github", type: "github" },
    target: { kind: "dataset", dataset: { id: "orbit", schema: { columns: [] } } },
    triggers: [],
    latestRun,
  })
  const run = (status: "queued" | "succeeded" | "failed") => ({
    id: "run-1",
    projectId: "project",
    syncId: "sync-orbit",
    datasetId: "orbit",
    mode: "snapshot" as const,
    status,
    attempt: 1,
    queuedAt: "2026-10-14T09:00:00.000Z",
    finishedAt: status === "queued" ? undefined : "2026-10-14T09:01:00.000Z",
  })
  const syncKey = getSyncQueryKey({ path: { syncId: "sync-orbit" } })

  test("says how the last sync went", () => {
    for (const [latestRun, text] of [
      [null, "Never synced"],
      [run("failed"), "Last sync failed"],
      [run("succeeded"), /^Synced /],
    ] as const) {
      const { view } = renderPage(<SyncButton sync="sync-orbit" showStatus />, {
        path: "/",
        data: [[syncKey, sync(latestRun)]],
      })
      expect(view.getByText(text)).toBeDefined()
      expect(view.getByRole("button", { name: "Sync now" })).toBeDefined()
      cleanup()
    }
  })

  // Removal proof: show the status only with `showStatus` and the refusal goes unseen.
  test("shows a refused request beside the button", async () => {
    answerWith((request) =>
      request.method === "POST"
        ? Response.json({ error: "You may not run this sync." }, { status: 403 })
        : Response.json(sync(run("succeeded")))
    )
    const { view } = renderPage(<SyncButton sync="sync-orbit" />, {
      path: "/",
      data: [[syncKey, sync(run("succeeded"))]],
    })
    expect(view.queryByText(/^Synced /)).toBeNull()
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Sync now" }))
    })
    expect(await view.findByText("You may not run this sync.")).toBeDefined()
  })

  // Removal proof: drop the queued and running statuses from `working` and the button turns back
  // to "Sync now" as soon as the request returns, while the run still waits.
  test("starts a run, then stays busy while it is queued", async () => {
    const requests: string[] = []
    // The API: starting a run queues it, and the sync then reports that run.
    const api = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return request.method === "POST"
        ? Response.json(run("queued"), { status: 202 })
        : Response.json(sync(run("queued")))
    }
    client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
    const { view } = renderPage(<SyncButton sync="sync-orbit" />, {
      path: "/",
      data: [[syncKey, sync(run("succeeded"))]],
    })

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Sync now" }))
    })
    await waitFor(() => expect(requests).toContain("GET /api/syncs/sync-orbit"))
    expect(requests[0]).toBe("POST /api/syncs/sync-orbit/runs")
    const busy = await view.findByRole("button", { name: "Syncing…" })
    expect(busy.hasAttribute("disabled")).toBe(true)
  })
})

describe("a connector's accounts", () => {
  const connector: GetConnectorResponse = {
    id: "outlook",
    type: "microsoft",
    connection: { authentication: "oauth2" },
    syncIds: ["inbox", "calendar"],
    webhooks: [],
  }
  const sync = (id: string): ListSyncsResponse[number] => ({
    id,
    mode: "merge",
    connector: { id: "outlook", type: "microsoft" },
    target: { kind: "dataset", dataset: { id, schema: { columns: [] } } },
    triggers: [],
    latestRun: null,
    accounts: { total: 3, running: 0, needsReconnecting: 1, failing: 0, synced: 1 },
  })
  const run = (
    syncId: string,
    connectionId: string,
    status: "succeeded" | "failed",
    code?: "connector.authorization_required"
  ) => ({
    id: `run-${syncId}-${connectionId}`,
    projectId: "project",
    syncId,
    connectionId,
    datasetId: syncId,
    mode: "merge" as const,
    status,
    attempt: 1,
    queuedAt: "2026-10-07T11:50:00.000Z",
    finishedAt: "2026-10-07T11:51:00.000Z",
    rowsRead: 12,
    ...(code
      ? { error: { code, message: "Reconnect.", retryable: false, at: "2026-10-07T11:51:00.000Z" } }
      : {}),
  })
  const account = (
    id: string,
    latestRuns: ListConnectorAccountsResponse["accounts"][number]["latestRuns"]
  ) => ({
    connection: {
      id,
      owner: { type: "user" as const, id: `usr_${id}` },
      slot: "default",
      account: { id, label: `${id}@example.com` },
    },
    latestRuns,
  })
  const accounts: ListConnectorAccountsResponse = {
    accounts: [
      account("ada", [run("inbox", "ada", "succeeded"), run("calendar", "ada", "succeeded")]),
      account("grace", []),
      account("linus", [run("inbox", "linus", "failed", "connector.authorization_required")]),
    ],
  }
  const connectorPath = { connectorId: "outlook" }
  const data = (answer: ListConnectorAccountsResponse = accounts) =>
    [
      [getConnectorQueryKey({ path: connectorPath }), connector],
      [listSyncsQueryKey(), [sync("inbox"), sync("calendar")]],
      [listConnectorAccountsQueryKey({ path: connectorPath }), answer],
    ] as const
  const rowLabels = (view: ReturnType<typeof render>) =>
    within(view.getByText("Accounts").closest("section")!)
      .getAllByText(/@example\.com$/)
      .map((element) => element.textContent)

  // Removal proof: drop the sort in ConnectorAccountsSection; Linus is no longer first.
  test("list the accounts that need attention first, with each sync's last run", () => {
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/outlook",
      data: data(),
    })

    expect(rowLabels(view)).toEqual(["linus@example.com", "grace@example.com", "ada@example.com"])
    const panel = within(view.getByText("Accounts").closest("section")!)
    // Once as the row's pill, once on its own line on a narrow screen.
    expect(panel.getAllByText("Needs reconnecting")).toHaveLength(2)
    expect(panel.getAllByText("Not synced yet")).toHaveLength(2)
    expect(panel.getByText(/^Calendar /)).toBeDefined()
  })

  test("show eight, then all of them, and offer a search past twenty", () => {
    const many = {
      accounts: Array.from({ length: 25 }, (_, index) =>
        account(`person${String(index).padStart(2, "0")}`, [
          run("inbox", `person${index}`, "succeeded"),
        ])
      ),
    }
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/outlook",
      data: data(many),
    })

    const search = view.getByRole("searchbox", { name: "Search accounts" })
    // React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in
    // the field that has focus.
    const type = (value: string) => {
      fireEvent.focusIn(search)
      fireEvent.input(search, { target: { value } })
      fireEvent.keyUp(search, { key: value.at(-1) ?? "Backspace" })
    }

    expect(rowLabels(view)).toHaveLength(8)
    type("person07")
    expect(rowLabels(view)).toEqual(["person07@example.com"])
    type("")
    fireEvent.click(view.getByRole("button", { name: "Show all 25 accounts" }))
    expect(rowLabels(view)).toHaveLength(25)
  })

  // Removal proof: send an empty body from AccountSyncButton; each request runs every account.
  test("sync one account across its syncs from its row", async () => {
    const posts: { path: string; body: unknown }[] = []
    const api = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const pathname = new URL(request.url).pathname
      if (request.method === "POST") {
        posts.push({ path: pathname, body: await request.json() })
        return Response.json({ runs: [] }, { status: 202 })
      }
      if (pathname.endsWith("/accounts")) return Response.json(accounts)
      if (pathname === "/api/syncs") return Response.json([sync("inbox"), sync("calendar")])
      return Response.json(connector)
    }
    client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/outlook",
      data: data(),
    })

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Sync grace@example.com" }))
    })
    await waitFor(() =>
      expect(posts).toEqual([
        { path: "/api/syncs/inbox/runs", body: { connectionId: "grace" } },
        { path: "/api/syncs/calendar/runs", body: { connectionId: "grace" } },
      ])
    )
  })

  test("name each run's account on the sync's page, a reconnect as a status", () => {
    const { view } = renderPage(<ConsoleSyncPage />, {
      path: "/console/syncs/inbox",
      data: [
        ...data(),
        [getSyncQueryKey({ path: { syncId: "inbox" } }), sync("inbox")],
        [
          listSyncRunsQueryKey({ query: { syncId: "inbox", limit: "20", order: "desc" } }),
          {
            runs: [run("inbox", "linus", "failed", "connector.authorization_required")],
            hasMore: false,
            total: 1,
          },
        ],
      ],
    })

    expect(view.getByText("3 accounts")).toBeDefined()
    const runs = within(view.getByText("Runs").closest("section")!)
    expect(runs.getByText("linus@example.com")).toBeDefined()
    expect(runs.getByText("Needs reconnecting")).toBeDefined()
    expect(runs.queryByText("Reconnect.")).toBeNull()
  })
})

describe("a sync of an OAuth connector", () => {
  // Grace and Ada synced; Linus ran last, and his account needs reconnecting.
  const linusRun = {
    id: "run-inbox-linus",
    projectId: "project",
    syncId: "inbox",
    connectionId: "linus",
    datasetId: "inbox",
    mode: "merge" as const,
    status: "failed" as const,
    attempt: 1,
    queuedAt: "2026-10-07T11:50:00.000Z",
    finishedAt: "2026-10-07T11:51:00.000Z",
    rowsRead: 0,
    error: {
      code: "connector.authorization_required" as const,
      message: "Reconnect.",
      retryable: false,
      at: "2026-10-07T11:51:00.000Z",
    },
  }
  const accounts = {
    total: 3,
    running: 0,
    needsReconnecting: 1,
    failing: 0,
    synced: 2,
    lastSyncedAt: "2026-10-07T11:40:00.000Z",
  }
  const sync = (summary = accounts): GetSyncResponse => ({
    id: "inbox",
    mode: "merge",
    connector: { id: "outlook", type: "microsoft" },
    target: { kind: "dataset", dataset: { id: "inbox", schema: { columns: [] } } },
    triggers: [],
    latestRun: linusRun,
    accounts: summary,
  })
  const syncKey = getSyncQueryKey({ path: { syncId: "inbox" } })

  // Removal proof: read `sync.latestRun` again in ConsoleSyncPage; Linus's failure becomes the
  // sync's, in the header and in "The last run failed".
  test("is described by its accounts on its page, not by the account that ran last", () => {
    const { view } = renderPage(<ConsoleSyncPage />, {
      path: "/console/syncs/inbox",
      data: [
        [syncKey, sync()],
        [
          listSyncRunsQueryKey({ query: { syncId: "inbox", limit: "20", order: "desc" } }),
          { runs: [linusRun], hasMore: false, total: 1 },
        ],
      ],
    })

    expect(view.getByText("Needs attention")).toBeDefined()
    expect(view.queryByText("Failed")).toBeNull()
    expect(view.queryByText("The last run failed")).toBeNull()
    expect(view.getByText("Need attention").nextElementSibling?.textContent).toBe("1")
    expect(view.getByText("Synced").nextElementSibling?.textContent).toBe("2")
  })

  // Removal proof: drop the `sync.accounts` branches of ConsoleSyncsPage's items; the row says
  // "Failing" with no word on the account.
  test("is described by its accounts in the list of syncs", () => {
    const { view } = renderPage(<ConsoleSyncsPage />, {
      path: "/console/syncs",
      data: [[listSyncsQueryKey(), [sync()]]],
    })

    const row = within(view.getByTitle("inbox"))
    expect(row.getByText("1 needs reconnecting")).toBeDefined()
    expect(view.getByRole("tab", { name: "Failing 1" })).toBeDefined()
  })

  // Removal proof: read `sync.latestRun` again in the connector page's sync rows; they say
  // "Failed".
  test("is described by its accounts on its connector's page", () => {
    const connectorPath = { connectorId: "outlook" }
    const { view } = renderPage(<ConsoleConnectorPage />, {
      path: "/console/connectors/outlook",
      data: [
        [
          getConnectorQueryKey({ path: connectorPath }),
          {
            id: "outlook",
            type: "microsoft",
            connection: { authentication: "oauth2" },
            syncIds: ["inbox"],
            webhooks: [],
          },
        ],
        [listSyncsQueryKey(), [sync()]],
        [listConnectorAccountsQueryKey({ path: connectorPath }), { accounts: [] }],
      ],
    })

    const syncs = within(
      view.getByText("What this connector copies into the project.").closest("section")!
    )
    expect(syncs.getByText("Needs attention")).toBeDefined()
    expect(syncs.queryByText("Failed")).toBeNull()
  })

  // Removal proof: drop the `sync.accounts` branches of isSyncing and syncStatus; the button
  // says "Last sync failed", then "Sync now" while an account still runs.
  test("gives SyncButton its status, and keeps it busy while an account runs", () => {
    const synced = { ...accounts, needsReconnecting: 0, synced: 3 }

    for (const [summary, text] of [
      [accounts, "An account needs reconnecting"],
      [synced, /^Synced /],
    ] as const) {
      const { view } = renderPage(<SyncButton sync="inbox" showStatus />, {
        path: "/",
        data: [[syncKey, sync(summary)]],
      })
      expect(view.getByText(text)).toBeDefined()
      cleanup()
    }

    const { view } = renderPage(<SyncButton sync="inbox" />, {
      path: "/",
      data: [[syncKey, sync({ ...synced, running: 1, synced: 2 })]],
    })
    const busy = view.getByRole("button", { name: "Syncing…" })
    expect(busy.hasAttribute("disabled")).toBe(true)
  })
})

describe("Projections", () => {
  // Removal proof: drop the row's `keywords`, and nothing matches "Invoice".
  test("say how many times each ran and how long it took, and are found by what they fill", () => {
    const ranAt = new Date(Date.now() - 3_600_000)
    const latestRun = {
      id: "prj_1",
      projectId: "p",
      status: "succeeded",
      queuedAt: ranAt.toISOString(),
      startedAt: ranAt.toISOString(),
      finishedAt: new Date(ranAt.getTime() + 12_000).toISOString(),
    }
    const projection = (id: string, objectTypeId: string, run: typeof latestRun | null) => ({
      _tag: "ObjectProjectionDefinition",
      id,
      objectTypeId,
      datasetId: `erp.${id}`,
      latestRun: run,
    })
    const { view } = renderPage(<ConsoleProjectionsPage />, {
      path: "/console/projections",
      data: [
        [
          listProjectionsQueryKey(),
          {
            objectProjections: [
              projection("bills", "Invoice", latestRun),
              projection("people", "Customer", null),
            ],
            linkProjections: [],
            telemetryProjections: [],
          },
        ],
        [
          getRunDayQueryKey({ query: { kind: "projection" } }),
          {
            from: new Date(Date.now() - 86_400_000).toISOString(),
            to: new Date().toISOString(),
            definitions: [{ definitionId: "bills", total: 48, failed: 0, marks: [] }],
          },
        ],
      ],
    })

    expect(view.getByTitle("bills").textContent).toBe("bills4812s")
    expect(view.getByTitle("people").textContent).toBe("peopleNever run")

    const search = view.getByLabelText("Find in Projections")
    fireEvent.focusIn(search)
    fireEvent.input(search, { target: { value: "invoice" } })
    fireEvent.keyUp(search, { key: "e" })
    expect(view.getByTitle("bills")).toBeDefined()
    expect(view.queryByTitle("people")).toBeNull()
  })
})

describe("a dataset version's details", () => {
  const dataset: GetDatasetResponse = {
    id: "service-cases",
    schema: { columns: [{ name: "status", type: "string" }] },
    kind: "dataset",
    materialized: true,
    latestVersion: {
      datasetId: "service-cases",
      versionId: "ducklake:84",
      mode: "snapshot",
      createdAt: "2026-10-30T09:00:00.000Z",
    },
    syncIds: [],
    sourcePipelineIds: ["reports"],
    targetPipelineIds: ["controls"],
    projectionIds: [],
  }
  const rows = (version: Partial<ListDatasetRowsResponse["version"]>): ListDatasetRowsResponse => ({
    datasetId: "service-cases",
    versionId: "ducklake:84",
    version: {
      datasetId: "service-cases",
      versionId: "ducklake:84",
      mode: "snapshot",
      createdAt: "2026-10-30T09:00:00.000Z",
      schema: dataset.schema,
      ...version,
    },
    columns: ["status"],
    rows: [],
    count: 0,
    limit: 100,
    offset: 0,
    hasMore: false,
  })
  const path = { datasetId: "service-cases" }
  const openDetails = async (version: Partial<ListDatasetRowsResponse["version"]>) => {
    const { view } = renderPage(<ConsoleDatasetPage />, {
      path: "/console/datasets/service-cases",
      data: [
        [getDatasetQueryKey({ path }), dataset],
        [listDatasetVersionsQueryKey({ path }), { versions: [], count: 0 }],
        [listDatasetRowsQueryKey({ path, query: { limit: "100", offset: "0" } }), rows(version)],
      ],
    })
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Details" })))
    return await view.findByRole("dialog")
  }

  // Removal proof: drop the producer and inputs facts from DatasetDetail and neither shows.
  test("say which run wrote it and the versions it was computed from", async () => {
    const sheet = await openDetails({
      producer: { kind: "pipeline", id: "controls", runId: "run_7", stepId: "join-cases" },
      inputs: [{ datasetId: "raw-cases", versionId: "ducklake:80" }],
    })

    // "Written by" names the pipeline too; the version's producer opens the run that wrote it.
    const pipelineLinks = within(sheet).getAllByRole("link", { name: "Controls" })
    expect(pipelineLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/console/pipelines/controls",
      "/console/pipelines/controls?run=run_7",
    ])
    expect(within(sheet).getByText("Join cases")).toBeDefined()

    const input = within(sheet).getByRole("link", { name: /raw-cases/ })
    expect(input.getAttribute("href")).toBe("/console/datasets/raw-cases?version=ducklake%3A80")
  })

  // Removal proof: swap `targetPipelineIds` and `sourcePipelineIds` back in DatasetDetail.
  test("list the pipeline that writes it under written by and the one that reads it under read by", async () => {
    const sheet = await openDetails({})

    const row = (label: string) => within(within(sheet).getByText(label).parentElement!)
    expect(row("Written by").getByRole("link", { name: "Controls" })).toBeDefined()
    expect(row("Read by").getByRole("link", { name: "Reports" })).toBeDefined()
    expect(row("Written by").queryByRole("link", { name: "Reports" })).toBeNull()
  })

  test("name a producer the reader may not follow by its kind alone", async () => {
    const sheet = await openDetails({ producer: { kind: "sync" } })

    expect(within(sheet).getByText("A sync")).toBeDefined()
    expect(within(sheet).queryByText("Computed from")).toBeNull()
  })
})

describe("Datasets", () => {
  // Removal proof: drop the page's `views` from its list, and the failing row loses its figures.
  test("keep their figures while what writes them fails, and say that it does", () => {
    const at = new Date().toISOString()
    const { view } = renderPage(<ConsoleDatasetsPage />, {
      path: "/console/datasets",
      data: [
        [
          listDatasetsQueryKey(),
          [
            {
              id: "raw.orders",
              kind: "dataset",
              schema: { columns: [{ name: "id", type: "string" }] },
              materialized: true,
              latestVersion: {
                datasetId: "raw.orders",
                versionId: "v1",
                mode: "snapshot",
                createdAt: at,
                rowCount: 1200,
              },
              syncIds: ["sync-orders"],
              sourcePipelineIds: [],
              targetPipelineIds: [],
              projectionIds: [],
            },
          ],
        ],
        [
          getRunDayQueryKey({ query: { kind: "sync" } }),
          {
            from: at,
            to: at,
            definitions: [
              {
                definitionId: "sync-orders",
                total: 2,
                failed: 2,
                failing: { since: at, inARow: 2 },
                latest: { status: "failed", startedAt: at, finishedAt: at },
                marks: [],
              },
            ],
          },
        ],
        [getRunDayQueryKey({ query: { kind: "pipeline" } }), { from: at, to: at, definitions: [] }],
      ],
    })

    expect(view.getByTitle("raw.orders").textContent).toBe("Failingraw.orders11,200")
    expect(view.getByRole("tab", { name: "Storage" })).toBeDefined()
    expect(view.queryByRole("tab", { name: /Failing/ })).toBeNull()
  })
})

describe("Datasets storage", () => {
  const cleanup: GetLakeHealthResponse["cleanup"] = {
    state: "ok",
    lastRequestedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    lastRunAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    keepVersionsFor: "7d",
    deleteFilesAfter: "3d",
    cleanupEvery: "1h",
  }

  function stored(
    datasetId: string,
    storage: Partial<GetLakeHealthResponse["datasets"][number]> = {}
  ): GetLakeHealthResponse["datasets"][number] {
    return {
      datasetId,
      materialized: true,
      rowCount: 0,
      dataFiles: 0,
      smallDataFiles: 0,
      dataBytes: 0,
      deleteFiles: 0,
      inlinedRows: 0,
      retainedSnapshots: 0,
      partitionBy: [],
      warnings: [],
      ingest: null,
      ...storage,
    }
  }

  function renderStorage(health: Partial<GetLakeHealthResponse>) {
    return renderPage(<ConsoleDatasetsPage />, {
      path: "/console/datasets?view=storage",
      data: [[getLakeHealthQueryKey(), { available: true, cleanup, datasets: [], ...health }]],
    }).view
  }

  test("lists what each dataset takes, largest first, and sorts by any column", () => {
    const view = renderStorage({
      datasets: [
        stored("raw.drafts", { materialized: false }),
        stored("raw.people", { rowCount: 9_000, dataFiles: 1, dataBytes: 2_048 }),
        stored("raw.events", {
          rowCount: 1_200,
          dataFiles: 12,
          dataBytes: 5 * 1024 * 1024,
          retainedSnapshots: 31,
          warnings: [
            { code: "partitioned-small-dataset", message: "Partitioned below a million rows." },
          ],
        }),
      ],
    })
    const names = () =>
      view.getAllByRole("link", { name: /^raw\./ }).map((link) => link.textContent)
    const size = view.getByRole("columnheader", { name: "Size" })

    expect(names()).toEqual(["raw.events", "raw.people", "raw.drafts"])
    expect(size.getAttribute("aria-sort")).toBe("descending")
    expect(view.getByText("5 MB")).toBeDefined()
    expect(view.getByText("Partitioned below a million rows.")).toBeDefined()
    expect(view.getByText("Not written yet")).toBeDefined()
    expect(view.getByRole("link", { name: "raw.events" }).getAttribute("href")).toBe(
      "/console/datasets/raw.events"
    )

    fireEvent.click(view.getByRole("button", { name: "Rows" }))
    expect(names()).toEqual(["raw.people", "raw.events", "raw.drafts"])
    fireEvent.click(view.getByRole("button", { name: "Dataset" }))
    expect(names()).toEqual(["raw.drafts", "raw.events", "raw.people"])
  })

  test("says what cleanup does and when it last ran", () => {
    const view = renderStorage({})

    for (const fact of [
      "Cleaned up 4 minutes ago",
      "Interval: 1 hour",
      "Replaced versions kept 7 days",
      "Unread files deleted after 3 days",
    ]) {
      expect(view.getByText(fact)).toBeDefined()
    }
    expect(view.queryByRole("status")).toBeNull()
  })

  // Reproduce: return null for every state in CleanupProblem. The page then says cleanup is on while
  // the lake grows.
  test("names what is missing instead of claiming that cleanup runs", () => {
    const expected = [
      ["not-requested", "Cleanup is not running", "the orchestrator is not running"],
      ["no-worker", "Cleanup is waiting for a lake worker", "no lake worker has run it"],
      ["failing", "Cleanup is failing", "The last attempt failed"],
    ] as const

    for (const [state, title, note] of expected) {
      const view = renderStorage({ cleanup: { ...cleanup, state, lastRunAt: null } })

      expect(view.getByText(title)).toBeDefined()
      expect(view.getByText(new RegExp(note))).toBeDefined()
      expect(view.getByText("Last requested 5 minutes ago")).toBeDefined()
      expect(view.getByText("Never cleaned up")).toBeDefined()

      view.unmount()
    }
  })

  test("says when cleanup is off, without the settings it does not follow", () => {
    const view = renderStorage({ cleanup: { ...cleanup, state: "off" } })

    expect(view.getByText(/^Cleanup is off\./)).toBeDefined()
    expect(view.queryByText("Interval: 1 hour")).toBeNull()
  })

  test("says so when the lake storage has no maintenance", () => {
    const view = renderStorage({ available: false })

    expect(view.getByText("This lake storage has no maintenance")).toBeDefined()
    expect(view.queryByText("Interval: 1 hour")).toBeNull()
  })

  // Reproduce: drop `IngestWaiting` from DatasetNotes in storage.tsx.
  test("shows the ingested changes that wait for a flush, and the deliveries refused", () => {
    const view = renderStorage({
      datasets: [
        stored("raw.crm.people", {
          materialized: false,
          ingest: {
            pendingDeliveries: 12,
            pendingChanges: 1_250,
            oldestReceivedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
            rejectedDeliveries: 0,
          },
        }),
        stored("raw.crm.deals", {
          ingest: {
            pendingDeliveries: 0,
            pendingChanges: 0,
            oldestReceivedAt: null,
            rejectedDeliveries: 2,
          },
        }),
      ],
    })

    expect(view.getByText("1,250 ingested changes waiting")).toBeDefined()
    expect(view.getByText("oldest received 3 minutes ago")).toBeDefined()
    expect(
      view.getByText("2 deliveries refused, kept for a week: sixb lake rejected")
    ).toBeDefined()
  })

  test("shows a dataset's own storage in its details, leaving out what is at zero", () => {
    const { view } = renderPage(<DatasetStorageFacts datasetId="raw.events" />, {
      path: "/",
      data: [
        [
          getLakeHealthQueryKey(),
          {
            available: true,
            cleanup,
            datasets: [
              stored("raw.events", {
                dataFiles: 12,
                smallDataFiles: 9,
                deleteFiles: 2,
                retainedSnapshots: 31,
                partitionBy: ["region"],
              }),
            ],
          },
        ],
      ],
    })

    const row = (label: string) => view.getByText(label).parentElement?.textContent
    expect(row("Files")).toBe("Files12 files (9 small)")
    expect(row("Delete files")).toBe("Delete files2")
    expect(row("Partitioned by")).toBe("Partitioned byregion")
    expect(view.queryByText("Inlined rows")).toBeNull()
  })

  test("opens from the address of the Lake health page it replaces", () => {
    const { view } = renderPage(<LakeHealthAddress />, {
      path: "/console/lake-health",
      data: [[getLakeHealthQueryKey(), { available: true, cleanup, datasets: [] }]],
    })

    expect(view.getByText("/console/datasets?view=storage")).toBeDefined()
  })
})

function LakeHealthAddress() {
  const { pathname, search } = useLocation()
  if (pathname === "/console/lake-health") return <ConsoleLakeHealthRedirect />
  return <output>{`${pathname}${search}`}</output>
}
