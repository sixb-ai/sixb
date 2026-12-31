import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { SixbDesktop } from "@sixb/client/hooks"
import { SidebarMenu, SidebarProvider } from "@sixb/ui/components"
import { act, fireEvent, render } from "@testing-library/react"
import { DesktopUpdateRow } from "../src/shell/desktop-update"
import { installDom } from "./helpers/dom"

installDom([
  "localStorage",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "getComputedStyle",
])

const scope = globalThis as { sixbDesktop?: SixbDesktop }

afterEach(() => {
  delete scope.sixbDesktop
})

/** The desktop app around the page, whose update is there once `download` is called. */
function inDesktopApp() {
  const downloaded = Promise.withResolvers<void>()
  const restarts: ReturnType<typeof Promise.withResolvers<void>>[] = []
  scope.sixbDesktop = {
    platform: "darwin",
    update: {
      ready: () => downloaded.promise,
      restart: () => {
        const restart = Promise.withResolvers<void>()
        restarts.push(restart)
        return restart.promise
      },
    },
  }
  return { restarts, download: () => act(async () => downloaded.resolve()) }
}

function renderRow() {
  return render(
    <SidebarProvider>
      <SidebarMenu>
        <DesktopUpdateRow />
      </SidebarMenu>
    </SidebarProvider>
  )
}

describe("desktop update", () => {
  // Guard check: render the row whenever there is a bridge, and it offers an update there isn't.
  test("is offered once the desktop app has downloaded one", async () => {
    const app = inDesktopApp()
    const view = renderRow()
    expect(view.queryByRole("button") === null).toBe(true)

    await app.download()

    expect(view.getByRole("button").textContent).toBe("Update readyRestart")
  })

  test("is never offered in a browser, or in a desktop app older than this", () => {
    expect(renderRow().queryByRole("button") === null).toBe(true)
    scope.sixbDesktop = { platform: "darwin" }
    expect(renderRow().queryByRole("button") === null).toBe(true)
  })

  // Guard check: leave the button disabled once clicked. Someone who lets the agent finish first
  // could then never restart from here.
  test("restarts once per click, and can be asked again when the app stays open", async () => {
    const app = inDesktopApp()
    const view = renderRow()
    await app.download()

    fireEvent.click(view.getByRole("button"))
    expect(view.getByRole("button").hasAttribute("disabled")).toBe(true)
    fireEvent.click(view.getByRole("button"))
    expect(app.restarts).toHaveLength(1)

    await act(async () => app.restarts[0]?.resolve())
    fireEvent.click(view.getByRole("button"))
    expect(app.restarts).toHaveLength(2)
  })

  test("says why in the console when restarting fails, and stays", async () => {
    const app = inDesktopApp()
    const view = renderRow()
    await app.download()
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      fireEvent.click(view.getByRole("button"))
      await act(async () => app.restarts[0]?.reject(new Error("no update")))
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
    expect(view.getByRole("button").hasAttribute("disabled")).toBe(false)
  })
})
