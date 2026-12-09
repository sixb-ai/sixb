import { describe, expect, test } from "bun:test"
import type { GetWorkflowRunResponse, ListWorkflowRunsResponse } from "@sixb/client"
import { listWorkflowRunsOptions } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { childEventKeys } from "../src/pages/console/live-updates"
import { useRunNowSentence } from "../src/pages/console/ontology/workflows/run-actions"
import { ChildRuns } from "../src/pages/console/workflow-run-children"

// A nightly pass classifies 100 threads in a `.forEach()`; threads 3, 50 and 99 fail.

type Detail = GetWorkflowRunResponse
type Child = ListWorkflowRunsResponse["runs"][number]

const startedAt = "2026-12-08T02:00:00.000Z"

const run: Detail["run"] = {
  id: "history",
  projectId: "mailroom",
  workflowId: "classify-history",
  status: "failed",
  startedAt,
  finishedAt: "2026-12-08T02:05:00.000Z",
  requestedBy: { type: "system", id: "system" },
  input: { count: 100 },
}

const node: Detail["nodes"][number] = {
  id: "history:node:1",
  projectId: "mailroom",
  workflowRunId: "history",
  workflowId: "classify-history",
  nodeIndex: 1,
  nodeType: "forEach",
  nodeId: "classify-thread",
  nodeKey: "classifyThread",
  status: "failed",
  input: { items: 100 },
  startedAt,
  finishedAt: "2026-12-08T02:05:00.000Z",
  error: {
    code: "workflow.child_failed",
    message: "3 of 100 child runs failed.",
    retryable: false,
    at: "2026-12-08T02:05:00.000Z",
  },
  attempt: 1,
  children: {
    total: 100,
    queued: 0,
    running: 0,
    waiting: 0,
    succeeded: 97,
    failed: 3,
    cancelled: 0,
  },
}

function failedChild(itemIndex: number): Child {
  return {
    id: `history:workflow:1:${itemIndex}`,
    projectId: "mailroom",
    workflowId: "classify-thread",
    status: "failed",
    startedAt,
    finishedAt: startedAt,
    error: {
      code: "workflow.node_failed",
      message: "The step failed.",
      retryable: false,
      at: startedAt,
      details: { reason: `Thread t${itemIndex} cannot be classified.` },
    },
    requestedBy: { type: "system", id: "system" },
    parentRunId: "history",
    itemIndex,
  }
}

/** The failed children as the API lists them: the status filter leaves items 3, 50 and 99. */
function withFailedChildren(query: Record<string, string>): QueryClient {
  const queryClient = new QueryClient()
  const runs = [3, 50, 99].map(failedChild)

  queryClient.setQueryData(listWorkflowRunsOptions({ query }).queryKey, {
    runs: query.limit === "1" ? runs.slice(0, 1) : runs,
    hasMore: false,
    total: query.limit === "1" ? 3 : runs.length,
  })
  return queryClient
}

function NowSentence({ detail }: { readonly detail: Detail }) {
  return <p>{useRunNowSentence(detail)}</p>
}

// Removal proof: name a `.forEach()` child by `offset + index + 1` in ChildRuns, or by `child.id`
// in useRunNowSentence; the filtered children read "Item 1, 2, 3", the sentence the raw run id.
describe("a .forEach()'s children", () => {
  test("are named by their item, whatever the status filter leaves of the page", () => {
    const queryClient = withFailedChildren({
      parentRunId: "history",
      parentNodeRunId: "history:node:1",
      status: "failed",
      limit: "20",
      offset: "0",
      order: "asc",
    })

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChildRuns run={run} node={node} />
        </MemoryRouter>
      </QueryClientProvider>
    )

    expect(html).toContain("Item 4")
    expect(html).toContain("Item 51")
    expect(html).toContain("Item 100")
    expect(html).not.toContain("Item 1<")
  })

  test("the run's sentence names the first that failed by its item", () => {
    const queryClient = withFailedChildren({
      parentRunId: "history",
      parentNodeRunId: "history:node:1",
      status: "failed",
      limit: "1",
      order: "asc",
    })

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <NowSentence detail={{ run, nodes: [node] }} />
      </QueryClientProvider>
    )

    expect(html).toContain("Item 4: thread t3 cannot be classified.")
    expect(html).not.toContain("history:workflow:1:3")
  })
})

// Removal proof: match only `workflow.run.started` and `workflow.run.finished` in childEventKeys;
// a child's wait leaves its parent's page as it was.
describe("a parent's live updates", () => {
  test("refresh on whatever a child emits as a run, its waits included", () => {
    const waiting = {
      type: "workflow.run.waiting",
      payload: {
        workflowId: "classify-thread",
        runId: "history:workflow:1:3",
        waitingAt: startedAt,
        parentRunId: "history",
      },
    }

    expect(childEventKeys(waiting, "history")).toEqual([
      [{ _id: "getWorkflowRun", path: { runId: "history" } }],
      [{ _id: "listWorkflowRuns" }],
    ])
    expect(childEventKeys(waiting, "another")).toEqual([])
    expect(childEventKeys({ payload: { runId: "history" } }, "history")).toEqual([])
  })
})
