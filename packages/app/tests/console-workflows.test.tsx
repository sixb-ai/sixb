import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { client, type ListWorkflowRunsResponse } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { SectionsProvider } from "../src/pages"
import { ConsoleWorkflowsPage } from "../src/pages/console/ontology/workflows"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Event",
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
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })
let sockets: ReturnType<typeof stubWebSockets> | undefined

beforeAll(() => {
  sockets = stubWebSockets()
})

afterEach(() => {
  client.setConfig({ fetch: originalConfig.fetch })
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
})
