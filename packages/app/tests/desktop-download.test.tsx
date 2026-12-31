import { afterEach, describe, expect, test } from "bun:test"
import { render } from "@testing-library/react"
import { desktopPlatformOf, useDesktopDownload } from "../src/shell/desktop-download"
import { installDom } from "./helpers/dom"

const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15"

installDom(["document", "Node", "Element", "HTMLElement", "MutationObserver"], {
  values: { navigator: { userAgent: MAC_SAFARI, maxTouchPoints: 0 } },
})

afterEach(() => {
  serve(undefined)
  delete (globalThis as { sixbDesktop?: unknown }).sixbDesktop
})

/** The systems the app's server wrote into the page as released. */
function serve(platforms: readonly string[] | undefined): void {
  Object.assign(window, { __SIXB_RUNTIME__: platforms ? { desktop: { platforms } } : {} })
}

function Offer() {
  const download = useDesktopDownload()
  return download ? (
    <a href={download.href} download={download.fileName}>
      {download.platform}
    </a>
  ) : null
}

describe("desktop download", () => {
  test("knows a Mac from its browser, and not an iPad asking for the Mac site", () => {
    expect(desktopPlatformOf({ userAgent: "", userAgentData: { platform: "macOS" } })).toBe(
      "darwin"
    )
    expect(desktopPlatformOf({ userAgent: MAC_SAFARI, maxTouchPoints: 0 })).toBe("darwin")
    expect(desktopPlatformOf({ userAgent: MAC_SAFARI, maxTouchPoints: 5 })).toBeNull()
    expect(desktopPlatformOf({ userAgent: "", userAgentData: { platform: "Windows" } })).toBeNull()
    expect(desktopPlatformOf({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBeNull()
  })

  test("offers the release for this Mac, named after the app", () => {
    serve(["darwin"])
    // As the build writes `metadata.title` into the page.
    document.head.innerHTML = '<meta name="application-name" content="Acme: Ops">'
    const view = render(<Offer />)

    const link = view.getByText("darwin")
    expect(link.getAttribute("href")).toBe("/__sixb/desktop/darwin/install.dmg")
    expect(link.getAttribute("download")).toBe("Acme- Ops.dmg")
  })

  test("offers nothing until a release is published", () => {
    expect(render(<Offer />).container.innerHTML).toBe("")
  })

  // Guard check: drop the `desktop` check, and the app offers itself.
  test("offers nothing inside the desktop app", () => {
    ;(globalThis as { sixbDesktop?: unknown }).sixbDesktop = { platform: "darwin" }
    serve(["darwin"])

    expect(render(<Offer />).container.innerHTML).toBe("")
  })
})
