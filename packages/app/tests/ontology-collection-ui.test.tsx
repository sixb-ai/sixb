import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import type { WorkflowSummary } from "../src/pages/console/ontology/workflows/utils"
import { WorkflowCard } from "../src/pages/console/ontology/workflows/workflow-card"

const workflow = {
  id: "service-response",
  input: { serviceCaseId: "string" },
  triggers: [{ type: "schedule", scheduleId: "hourly" }],
  nodes: [
    { type: "step", id: "one", key: "loadContext", input: {}, output: {} },
    { type: "intervention", id: "two", key: "reviewDispatch", input: {}, response: {} },
    { type: "action", id: "three", key: "dispatchWorkOrder", params: {} },
    { type: "agent", id: "four", key: "summarizeVisit", input: {}, output: {} },
    { type: "step", id: "five", key: "recordOutcome", input: {}, output: {} },
    { type: "step", id: "six", key: "notifyCustomer", input: {}, output: {} },
    // An end is not a step: the card still says six.
    { type: "end", id: "seven", key: "done" },
  ],
  flow: { nodes: [], concurrency: { limit: 1, join: false, keyed: true } },
  latestRun: null,
} satisfies WorkflowSummary

test("workflow cards keep the catalog summary compact", () => {
  const markup = renderToStaticMarkup(
    <MemoryRouter>
      <WorkflowCard workflow={workflow} />
    </MemoryRouter>
  )

  expect(markup).toContain("Service response")
  expect(markup).toContain('href="/console/workflows/service-response"')
  expect(markup).toContain("6 steps · 1 trigger · One run at a time per key")
  expect(markup).toContain("No runs yet")
  expect(markup).not.toContain("Structure")
  expect(markup).not.toContain("Run workflow")
})
