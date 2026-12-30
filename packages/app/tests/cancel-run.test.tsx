import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test"
import { client } from "@sixb/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { type CancellableKind, CancelRunButton } from "../src/pages/console/definitions/cancel-run"
import { PageFrame } from "../src/pages/section-page"
import { installDom } from "./helpers/dom"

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
  "PointerEvent",
  "MutationObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

// Radix picks its layout effect when it loads, a no-op without a `document`: dialogs then never
// open. It gets React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

const originalConfig = client.getConfig()
beforeAll(() => {
  client.setConfig({ baseUrl: "https://api.sixb.test" })
})
afterEach(() => {
  cleanup()
  client.setConfig({ fetch: originalConfig.fetch })
})
afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

/** The button of a run, and what it asks of the API, which answers with `status`. */
function renderButton(kind: CancellableKind, status = 200) {
  const requests: string[] = []
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(`${request.method} ${new URL(request.url).pathname}`)
    return Response.json(status === 200 ? { id: "run_1" } : { error: "No." }, { status })
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
  const queryClient = new QueryClient()
  // What the page shows of runs under way, so that a test can see it read again.
  queryClient.setQueryData([{ _id: "listActiveRuns" }], { runs: [], total: 0 })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <PageFrame title="Overview">
          <CancelRunButton compact kind={kind} runId="run_1" name="invoices" />
        </PageFrame>
      </MemoryRouter>
    </QueryClientProvider>
  )
  const isStale = () =>
    queryClient.getQueryState([{ _id: "listActiveRuns" }])?.isInvalidated === true
  return { view, requests, isStale }
}

for (const [kind, path, keeps] of [
  ["sync", "/api/sync-runs/run_1/cancel", /dataset stays as it is/],
  ["pipeline", "/api/pipeline-runs/run_1/cancel", /Steps that are done keep what they wrote/],
  ["projection", "/api/projection-runs/run_1/cancel", /already updated keep their new values/],
  ["workflow", "/api/workflow-runs/run_1/cancel", /Steps that are done stay done/],
] as const) {
  test(`a ${kind} run is cancelled once its dialog has said what stays`, async () => {
    const { view, requests, isStale } = renderButton(kind)

    fireEvent.click(view.getByRole("button", { name: "Cancel the run of invoices" }))
    expect((await view.findByRole("alertdialog")).textContent).toMatch(keeps)
    expect(requests).toEqual([])

    fireEvent.click(await view.findByRole("button", { name: "Cancel run" }))
    await waitFor(() => expect(requests).toEqual([`POST ${path}`]))
    await waitFor(() => expect(view.queryByRole("alertdialog") === null).toBe(true))
    await waitFor(() => expect(isStale()).toBe(true))
  })
}

test("a dismissed dialog cancels nothing", async () => {
  const { view, requests } = renderButton("sync")
  const open = () => fireEvent.click(view.getByRole("button", { name: /^Cancel the run/ }))

  open()
  fireEvent.click(await view.findByRole("button", { name: "Keep running" }))
  await waitFor(() => expect(view.queryByRole("alertdialog") === null).toBe(true))

  // The one request is that of the second time, which went through with it.
  open()
  fireEvent.click(await view.findByRole("button", { name: "Cancel run" }))
  await waitFor(() => expect(view.queryByRole("alertdialog") === null).toBe(true))
  expect(requests).toHaveLength(1)
})

for (const [status, says] of [
  [409, "The run is saving its rows, so it can no longer be cancelled."],
  [400, "The run has already ended."],
] as const) {
  test(`says why a run could not be cancelled when the API answers ${status}`, async () => {
    const { view, isStale } = renderButton("sync", status)
    fireEvent.click(view.getByRole("button", { name: /^Cancel the run/ }))
    fireEvent.click(await view.findByRole("button", { name: "Cancel run" }))
    await waitFor(() => view.getByText(says))
    // The page showed the run as one that could still be cancelled.
    await waitFor(() => expect(isStale()).toBe(true))
  })
}
