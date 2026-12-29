import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { cleanup, render } from "@testing-library/react"
import { ViewerLoading, ViewerLoadingProvider } from "../src/artifacts/renderers/loading"
import { installDom } from "./helpers/dom"

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLIFrameElement",
  "Event",
  "EventTarget",
  "MutationObserver",
  "getComputedStyle",
])

const now = spyOn(performance, "now")
afterEach(() => {
  cleanup()
  now.mockRestore()
})

/** An artifact opening in steps, each a component of its own; null once it is open. */
function Opening({ step, kind }: { readonly step: string | null; readonly kind?: "page" }) {
  return (
    <ViewerLoadingProvider kind={kind}>
      {step ? <ViewerLoading key={step} /> : null}
    </ViewerLoadingProvider>
  )
}

describe("an artifact loading", () => {
  // Proven by having `ViewerLoading` always start at `mounted`: the second step then waits anew.
  test("goes on from one step to the next, and starts afresh the next time", () => {
    const delay = () => view.getByRole("status").style.getPropertyValue("--sixb-loading-delay")

    now.mockReturnValue(1000)
    const view = render(<Opening step="artifact" />)
    expect(delay()).toBe("300ms")

    now.mockReturnValue(1400)
    view.rerender(<Opening step="page" kind="page" />)
    expect(delay()).toBe("-100ms")

    view.rerender(<Opening step={null} kind="page" />)
    now.mockReturnValue(9000)
    view.rerender(<Opening step="page" kind="page" />)
    expect(delay()).toBe("300ms")
  })

  test("shows the kind's icon once it is known, and says it is loading only to a screen reader", () => {
    const view = render(<Opening step="artifact" />)
    const status = view.getByRole("status", { name: "Loading…" })
    expect(status.querySelector("svg") === null).toBe(true)

    view.rerender(<Opening step="artifact" kind="page" />)
    expect(status.querySelector("svg") === null).toBe(false)
    expect(status.textContent).toBe("")
  })
})
