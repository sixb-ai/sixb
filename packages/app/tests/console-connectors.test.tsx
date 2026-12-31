import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { ConsoleConnectorsPage, SectionsProvider } from "../src/pages"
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

const connector = (id: string, syncIds: readonly string[], webhooks: readonly string[] = []) => ({
  id,
  type: id,
  connection: null,
  syncIds,
  webhooks: webhooks.map((webhook) => ({ id: webhook })),
})
const sync = (id: string, connectorId: string, status: string, needsReconnecting?: number) => ({
  id,
  mode: "snapshot",
  connector: { id: connectorId, type: connectorId },
  triggers: [],
  latestRun: { id: `run-${id}`, status, startedAt: ago(20) },
  ...(needsReconnecting === undefined
    ? {}
    : { accounts: { total: 3, running: 0, failing: 0, synced: 2, needsReconnecting } }),
})
const day = (definitionId: string, minutes: number, status = "succeeded") => ({
  definitionId,
  total: 1,
  failed: status === "failed" ? 1 : 0,
  ...(status === "failed" ? { failing: { since: ago(minutes), inARow: 1 } } : {}),
  latest: { status, startedAt: ago(minutes), finishedAt: ago(minutes) },
  marks: [],
})
const delivery = (webhookId: string, status: string) => ({
  id: `delivery-${webhookId}`,
  webhookId,
  status,
  startedAt: ago(5),
  finishedAt: ago(5),
})

const answers: Record<string, unknown> = {
  "/api/connectors": [
    connector("crm", ["sync-deals", "sync-people"], ["changes", "imports"]),
    connector("erp", ["sync-invoices", "sync-orders"]),
    connector("forms", ["sync-answers"], ["submitted"]),
    connector("mail", ["sync-messages", "sync-calendar"]),
    connector("sms", []),
  ],
  "/api/syncs": [
    sync("sync-deals", "crm", "succeeded"),
    sync("sync-people", "crm", "succeeded"),
    sync("sync-invoices", "erp", "failed"),
    sync("sync-orders", "erp", "succeeded"),
    sync("sync-answers", "forms", "succeeded"),
    // Both run on the account that signed out.
    sync("sync-messages", "mail", "failed", 1),
    sync("sync-calendar", "mail", "failed", 1),
  ],
  "/api/runs/day?kind=sync": [day("sync-deals", 20), day("sync-messages", 20, "failed")],
  "/api/runs/day?kind=webhook": [
    day("crm/changes", 5),
    day("crm/imports", 90),
    day("forms/submitted", 5, "failed"),
  ],
  "/api/webhook-runs": {
    runs: [delivery("changes", "succeeded"), delivery("imports", "failed")],
    hasMore: false,
    total: 2,
  },
}

function renderConnectors(open?: string) {
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(new Request(input, init).url)
    if (pathname !== "/api/runs/day") return Response.json(answers[pathname] ?? {})
    const definitions = answers[`${pathname}?kind=${searchParams.get("kind")}`] ?? []
    return Response.json({ from: ago(24 * 60), to: ago(0), definitions })
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  queryClient.setQueryDefaults(getAuthSessionQueryKey(), { staleTime: Number.POSITIVE_INFINITY })
  return render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[`/console/connectors${open ? `?open=${open}` : ""}`]}>
          <ConsoleConnectorsPage />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
}

test("a connector says what fails, or how many syncs it has and when it last ran", async () => {
  const view = renderConnectors()
  const row = (id: string) => view.getByTitle(id).textContent

  // Its webhook ran after its syncs did.
  await waitFor(() => expect(row("crm")).toBe("crm25m"))
  await waitFor(() => expect(row("forms")).toBe("forms1 webhook failing"))
  expect(row("erp")).toBe("erp1 sync failing")
  expect(row("mail")).toBe("mail1 needs reconnecting")
  expect(row("sms")).toBe("smsNo syncs")
})

const listed = (panel: HTMLElement) =>
  within(panel)
    .getAllByRole("listitem")
    .map((item) => item.textContent)

test("its panel says which of its syncs fail, and that an account signed out", async () => {
  const view = renderConnectors("mail")
  const panel = await waitFor(() => view.getByRole("complementary", { name: "Mail" }))

  expect(within(panel).getByText("Accounts").nextElementSibling?.textContent).toBe(
    "31 needs reconnecting"
  )
  expect(listed(panel)).toEqual([
    "sync-messages1 needs reconnecting",
    "sync-calendar1 needs reconnecting",
  ])
  expect(within(panel).getByTitle("sync-messages").getAttribute("href")).toBe(
    "/console/syncs/sync-messages"
  )
  expect(within(panel).getByRole("link", { name: "Open connector" }).getAttribute("href")).toBe(
    "/console/connectors/mail"
  )
  expect(within(panel).queryByText("Webhooks") === null).toBe(true)
})

test("its panel lists the latest deliveries, each with its webhook's name", async () => {
  const view = renderConnectors("crm")
  const panel = await waitFor(() => view.getByRole("complementary", { name: "Crm" }))
  await waitFor(() => within(panel).getByText("Failed"))

  const rows = listed(panel)
  expect(rows.slice(0, 4)).toEqual(["sync-deals", "sync-people", "changes", "imports"])
  expect(rows[4]).toMatch(/changesSucceeded/)
  expect(rows[5]).toMatch(/importsFailed/)
})
