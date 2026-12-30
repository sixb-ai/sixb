import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey, getProjectInfoQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom"
import { SectionsProvider } from "../src/pages"
import { SimulatedWritebackPill } from "../src/pages/console/action-run"
import { ConsoleActionsPage } from "../src/pages/console/ontology/actions"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

// On a branch, an action's writeback is simulated: the request form and the run say so. In
// production, neither says anything.

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "Text",
  "HTMLTextAreaElement",
  "DocumentFragment",
  "CustomEvent",
  "FocusEvent",
  "NodeFilter",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLSelectElement",
  "Event",
  "EventTarget",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "MutationObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "DOMRect",
])
const originalConfig = client.getConfig()
client.setConfig({ baseUrl: "https://api.sixb.test" })
let sockets: ReturnType<typeof stubWebSockets> | undefined

// Radix picks its layout effect when it loads, a no-op without a `document`: dialogs then never
// open. It gets React's own for this file, and its own back after.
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

afterEach(() => {
  cleanup()
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

function sendInvoice(phases: { readonly simulate: boolean }) {
  return {
    id: "sendInvoice",
    name: "sendInvoice",
    params: [],
    phases: {
      validate: false,
      writeback: true,
      simulate: phases.simulate,
      edits: true,
      effects: false,
    },
  }
}

const finishedRun = {
  id: "act_1",
  projectId: "p",
  actionId: "sendInvoice",
  subject: { kind: "none" },
  status: "succeeded",
  phase: "commit",
  startedAt: "2026-12-12T12:00:00.000Z",
  finishedAt: "2026-12-12T12:00:01.000Z",
  params: {},
}

function renderActions(options: { readonly branch?: string; readonly simulates?: boolean } = {}) {
  const sent: unknown[] = []
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (request.method === "POST" && url.pathname === "/api/actions/sendInvoice") {
      sent.push(await request.json())
      return Response.json(finishedRun)
    }
    if (url.pathname === "/api/actions") {
      return Response.json([sendInvoice({ simulate: options.simulates ?? true })])
    }
    if (url.pathname === "/api/action-runs")
      return Response.json({ runs: [], hasMore: false, total: 0 })
    if (url.pathname === "/api/runs/day") {
      const to = new Date().toISOString()
      return Response.json({ from: to, to, definitions: [] })
    }
    return Response.json([])
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  if (options.branch) {
    queryClient.setQueryData(getProjectInfoQueryKey(), {
      name: "Billing",
      branch: {
        name: options.branch,
        dataTakenAt: null,
        productionUrl: null,
        onThisComputer: false,
      },
    } as never)
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={["/", "/console/actions"]}>
          <ConsoleActionsPage />
          <Address />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
  return { view, sent }
}

function Address() {
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  return (
    <button type="button" data-testid="address" onClick={() => navigate(-1)}>
      {pathname + search}
    </button>
  )
}

async function openForm(view: ReturnType<typeof render>) {
  fireEvent.click(await view.findByTitle("sendInvoice"))
  fireEvent.click(await view.findByRole("button", { name: "Request" }))
  return within(await view.findByRole("dialog"))
}

describe("an action's writeback on a branch", () => {
  // Guard proof: drop `<WritebackNotice>` from the request form (`ontology/actions.tsx`): the
  // form no longer says the writeback is simulated.
  test("is said to be simulated, and the request sends no decision", async () => {
    const { view, sent } = renderActions({ branch: "feature/invoices" })
    const form = await openForm(view)

    expect(form.getByText("Simulated writeback")).toBeDefined()
    expect(form.getByText(/On branch feature\/invoices/)).toBeDefined()

    fireEvent.click(form.getByRole("button", { name: "Request action" }))
    await waitFor(() => expect(sent).toEqual([{ params: {} }]))
  })

  // A writeback that returns nothing needs no `.simulate()`: the branch answers with no reply.
  // Guard proof: require `action.phases.simulate` in `simulatesWriteback`: the notice is gone.
  test("without a simulation, is simulated too", async () => {
    const { view, sent } = renderActions({ branch: "feature/invoices", simulates: false })
    const form = await openForm(view)

    expect(form.getByText(/the branch answers in its place/)).toBeDefined()
    fireEvent.click(form.getByRole("button", { name: "Request action" }))
    await waitFor(() => expect(sent).toEqual([{ params: {} }]))
  })

  test("says nothing in production", async () => {
    const { view, sent } = renderActions()
    const form = await openForm(view)

    expect(form.queryByText("Simulated writeback")).toBeNull()
    fireEvent.click(form.getByRole("button", { name: "Request action" }))
    await waitFor(() => expect(sent).toEqual([{ params: {} }]))
  })
})

// Regression proof: close the form without its `state`, and Back stays on the list once more.
test("closing the form and then the panel leaves nothing to go back through", async () => {
  const { view } = renderActions()
  const form = await openForm(view)
  fireEvent.click(form.getByRole("button", { name: "Cancel" }))
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true))
  const address = view.getByTestId("address")
  expect(address.textContent).toBe("/console/actions?open=sendInvoice")

  fireEvent.keyDown(document.body, { key: "Escape" })
  await waitFor(() => expect(address.textContent).toBe("/console/actions"))
  fireEvent.click(address)
  await waitFor(() => expect(address.textContent).toBe("/"))
})

describe("a run's simulated writeback", () => {
  const writeback = { completedAt: "2026-12-12T12:00:01.000Z", result: null }

  test.each([
    ["declared", "The branch answered in its place"],
    ["request", "The request gave the reply"],
  ] as const)("is named on a branch, with who answered (%p)", (source, hint) => {
    const run = { writeback: { ...writeback, status: "simulated", source } }
    const markup = renderToStaticMarkup(<SimulatedWritebackPill run={run as never} />)

    expect(markup).toContain("Simulated writeback")
    expect(markup).toContain(hint)
  })

  test("is not named in production, where the writeback ran", () => {
    const production = { writeback: { ...writeback, status: "succeeded" } }

    expect(renderToStaticMarkup(<SimulatedWritebackPill run={production as never} />)).toBe("")
  })
})
