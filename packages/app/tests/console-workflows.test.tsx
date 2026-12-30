import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test"
import { client, type GetWorkflowRunResponse, type ListWorkflowRunsResponse } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { type FitViewOptions, ReactFlowProvider, useStoreApi } from "@xyflow/react"
import { MemoryRouter } from "react-router-dom"
import { SectionsProvider } from "../src/pages"
import { WorkflowCanvas } from "../src/pages/console/ontology/workflow"
import { ConsoleWorkflowsPage } from "../src/pages/console/ontology/workflows"
import {
  en as workflowEn,
  fr as workflowFr,
} from "../src/pages/console/ontology/workflows/messages"
import type { WorkflowDetail } from "../src/pages/console/ontology/workflows/utils"
import { ChildRuns } from "../src/pages/console/workflow-run-children"
import { en as sectionUiEn, fr as sectionUiFr } from "../src/pages/section-ui"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

class SilentResizeObserver {
  observe() {}

  unobserve() {}

  disconnect() {}
}

installDom(
  [
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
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
    "DOMMatrixReadOnly",
  ],
  { values: { ResizeObserver: SilentResizeObserver } }
)
const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })
let sockets: ReturnType<typeof stubWebSockets> | undefined

beforeAll(() => {
  sockets = stubWebSockets()
})

afterEach(() => {
  client.setConfig({ fetch: originalConfig.fetch })
  jest.useRealTimers()
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
})

type Run = ListWorkflowRunsResponse["runs"][number]

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    projectId: "proj",
    workflowId: "triage-ticket",
    status: "running",
    startedAt: "2026-12-01T09:00:00.000Z",
    requestedBy: { type: "system", id: "scheduler" },
    ...overrides,
  }
}

describe("Console › Workflows", () => {
  // Removal proof: render RemovedWorkflowRuns only beside the workflows again, and a deploy that
  // removed the last workflow leaves its runs with no way to reach them.
  test("lists the runs of removed workflows when no workflow is left", async () => {
    const api = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url)
      if (url.pathname === "/api/workflow-runs" && url.searchParams.get("removedWorkflows")) {
        return Response.json({
          runs: [run("wfr_1", { subject: { objectTypeId: "Ticket", primaryId: "t-417" } })],
          hasMore: false,
          total: 1,
        })
      }
      if (url.pathname === "/api/runs/day") {
        const to = new Date().toISOString()
        return Response.json({ from: to, to, definitions: [] })
      }
      return Response.json([])
    }
    client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <SectionsProvider>
          <MemoryRouter initialEntries={["/console/workflows"]}>
            <ConsoleWorkflowsPage />
          </MemoryRouter>
        </SectionsProvider>
      </QueryClientProvider>
    )

    expect(await view.findByText("No workflows yet")).toBeDefined()
    const removed = await view.findByText("Triage ticket · t-417")
    expect(removed.closest("a")?.getAttribute("href")).toBe("/console/workflows/runs/wfr_1")
    view.unmount()
    queryClient.clear()
  })

  // Removal proof: write the French sentences "Ignorée : …" again, and a skipped row reads "Ignoré"
  // on its pill beside "Ignorée : status ≠ new".
  test("says a node was skipped in the word of the status pill beside it", () => {
    // "Ignoré : status ≠ new" opens with "Ignoré".
    const opening = (sentence: string) => sentence.split(/\s?:/)[0]

    for (const [ui, { run }] of [
      [sectionUiEn, workflowEn],
      [sectionUiFr, workflowFr],
    ] as const) {
      const pill = ui.status.skipped

      expect(opening(run.skipped("status ≠ new"))).toBe(pill)
      expect(opening(run.skippedEnded)).toBe(pill)
    }
  })
})

describe("a workflow's canvas", () => {
  const step = (key: string) => ({ type: "step", id: key, key, input: {}, output: {} }) as const

  function flowOf(keys: readonly string[], latestRun: Run | null = null): WorkflowDetail {
    return {
      id: "triage-ticket",
      input: {},
      triggers: [],
      nodes: keys.map(step),
      flow: { nodes: keys.map((key) => ({ type: "step", id: key, key })) },
      latestRun,
    }
  }

  // Removal proof: key `fitted` in WorkflowCanvas on `built` again, and each run that starts or
  // ends fits the view anew, pulling it from under someone panning.
  test("fits the view again when the flow changes, not when a run does", async () => {
    jest.useFakeTimers()
    let store: ReturnType<typeof useStoreApi> | undefined
    function Store() {
      store = useStoreApi()
      return null
    }
    const header = { current: null }
    const canvas = (shown: WorkflowDetail) => (
      <ReactFlowProvider>
        <Store />
        <WorkflowCanvas
          workflow={shown}
          selectedNodeId={null}
          runStatusByFlowId={null}
          onSelect={() => {}}
          panelOpen={false}
          header={header}
        />
      </ReactFlowProvider>
    )
    const view = render(canvas(flowOf(["classify", "archive"])))
    // Each fit queues its options, which nothing measured here resolves. The canvas's own options,
    // re-read from its props at each render, are the ones without a duration.
    let fits = 0
    const unsubscribe = store?.subscribe((state, previous) => {
      const options = state.fitViewOptions
      if (options !== previous.fitViewOptions && options?.duration !== undefined) fits += 1
    })
    const settle = () =>
      act(async () => {
        jest.advanceTimersByTime(1_000)
      })
    await settle()
    fits = 0

    view.rerender(canvas(flowOf(["classify", "archive"], run("wfr_2"))))
    await settle()
    view.rerender(canvas(flowOf(["classify", "archive"], run("wfr_2", { status: "succeeded" }))))
    await settle()
    expect(fits).toBe(0)

    view.rerender(canvas(flowOf(["classify", "archive", "notify"])))
    await settle()
    expect(fits).toBe(1)
    unsubscribe?.()
    view.unmount()
  })

  // Removal proof: pad the fit's top by a fixed 140px again, drop the rows past what shows at the
  // smallest zoom, or leave the controls without `fitViewOptions`, and the start lands under the
  // header: React Flow centres a flow it cannot fit, and its own button fits everything at 10%.
  test("fits the start below the header, from its first fit and from its fit button", async () => {
    jest.useFakeTimers()
    let store: ReturnType<typeof useStoreApi> | undefined
    function Store() {
      store = useStoreApi()
      return null
    }

    // Its facts wrapped onto more lines: 166px from the canvas's top edge.
    const header = document.createElement("div")
    Object.defineProperty(header, "offsetTop", { value: 16 })
    Object.defineProperty(header, "offsetHeight", { value: 150 })

    const view = render(
      <ReactFlowProvider>
        <Store />
        <WorkflowCanvas
          workflow={flowOf(["load", "classify", "route", "enrich", "notify", "archive"])}
          selectedNodeId={null}
          runStatusByFlowId={null}
          onSelect={() => {}}
          panelOpen={false}
          header={{ current: header }}
        />
      </ReactFlowProvider>
    )

    // Each fit queues its options, and each render of the canvas sets its own again.
    const queued: (FitViewOptions | undefined)[] = []
    const unsubscribe = store?.subscribe((state, previous) => {
      if (state.fitViewOptions !== previous.fitViewOptions) queued.push(state.fitViewOptions)
    })

    // 500px tall: 286px under the header at half size holds 3 rows of 132, the start's included.
    await act(async () => {
      store?.setState({ height: 500 })
      jest.advanceTimersByTime(1_000)
    })
    const fitted: FitViewOptions = {
      padding: { top: "198px", bottom: "48px", x: "48px" },
      maxZoom: 1.1,
      nodes: [{ id: "start" }, { id: "node:load" }, { id: "node:classify" }],
    }
    const fits = queued.filter((options) => options?.duration !== undefined)
    expect(fits).toEqual([{ duration: 320, ...fitted }])

    const button = view.container.querySelector(".react-flow__controls-fitview")
    if (!(button instanceof HTMLElement)) throw new Error("The canvas has no fit button.")
    // Read as the button queues its fit, before a render queues the canvas's own options again.
    let clicked: FitViewOptions | undefined
    act(() => {
      button.click()
      clicked = store?.getState().fitViewOptions
    })
    expect(clicked).toEqual(fitted)
    unsubscribe?.()
    view.unmount()
  })
})

describe("a run's children", () => {
  type RunNode = GetWorkflowRunResponse["nodes"][number]
  type Counts = NonNullable<RunNode["children"]>
  type Status = Exclude<keyof Counts, "total">

  const parent = run("wfr_parent", { status: "waiting" }) as GetWorkflowRunResponse["run"]
  const none = { queued: 0, running: 0, waiting: 0, succeeded: 0, failed: 0, cancelled: 0 }

  function forEachNode(status: RunNode["status"], counts: Omit<Counts, "total">): RunNode {
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
    return {
      id: "nr_each",
      projectId: "proj",
      workflowRunId: parent.id,
      workflowId: parent.workflowId,
      nodeIndex: 0,
      nodeType: "forEach",
      nodeId: "each-ticket",
      nodeKey: "eachTicket",
      status,
      input: { items: total },
      startedAt: parent.startedAt,
      attempt: 1,
      children: { ...counts, total },
    }
  }

  /** The children the server lists, by the counts the page last showed, and what it was asked. */
  function serve(current: () => RunNode) {
    const requested: URLSearchParams[] = []
    const api = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url)
      requested.push(url.searchParams)
      const counts = current().children ?? { ...none, total: 0 }
      const status = url.searchParams.get("status") as Status | null
      const all = (Object.keys(none) as Status[]).flatMap((each) =>
        Array.from({ length: counts[each] }, (_, index) =>
          run(`wfr_${each}_${index + 1}`, {
            status: each,
            subject: { objectTypeId: "Ticket", primaryId: `${each} ticket ${index + 1}` },
          })
        )
      )
      const matching = status ? all.filter((child) => child.status === status) : all
      const offset = Number(url.searchParams.get("offset"))
      const runs = matching.slice(offset, offset + Number(url.searchParams.get("limit")))
      return Response.json({
        runs,
        hasMore: offset + runs.length < matching.length,
        total: matching.length,
      })
    }
    client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
    return requested
  }

  function renderChildren(node: RunNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const page = (shown: RunNode) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChildRuns run={parent} node={shown} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(page(node))
    return { view, update: (next: RunNode) => view.rerender(page(next)), queryClient }
  }

  // Removal proof: hand the query and the pills `requestedStatus` instead of `status` in
  // ChildRuns, and after the retry the list asks for failed runs, of which there are none.
  test("list them all once a retry leaves none of the failed ones they showed", async () => {
    let node = forEachNode("failed", { ...none, failed: 2, succeeded: 3 })
    const requested = serve(() => node)
    const { view, update, queryClient } = renderChildren(node)
    expect(await view.findByText("failed ticket 2")).toBeDefined()
    expect(view.queryByText("succeeded ticket 1") === null).toBe(true)

    // The retry runs the two failed items again, and both succeed.
    node = forEachNode("succeeded", { ...none, succeeded: 5 })
    update(node)

    expect(await view.findByText("succeeded ticket 5")).toBeDefined()
    expect(requested.at(-1)?.get("status")).toBeNull()
    expect(view.getByText("1–5 of 5")).toBeDefined()
    queryClient.clear()
  })

  // Removal proof: query `requestedOffset` instead of `offset` in ChildRuns, and the second page
  // of a filter that shrank to one page asks past its end and lists nothing.
  test("come back to the last page when the runs a filter shows shrink", async () => {
    let node = forEachNode("waiting", { ...none, running: 25 })
    const requested = serve(() => node)
    const { view, update, queryClient } = renderChildren(node)
    fireEvent.click(await view.findByRole("button", { name: "Show the 25 running" }))
    fireEvent.click(await view.findByRole("button", { name: "Next" }))
    expect(await view.findByText("running ticket 21")).toBeDefined()

    // Ten end while the second page is open: the fifteen still running fit on the first.
    node = forEachNode("waiting", { ...none, running: 15, succeeded: 10 })
    update(node)

    expect(await view.findByText("running ticket 15")).toBeDefined()
    await waitFor(() => expect(requested.at(-1)?.get("offset")).toBe("0"))
    expect(requested.at(-1)?.get("status")).toBe("running")
    queryClient.clear()
  })
})
