import { beforeEach, expect, test } from "bun:test"
import { render } from "@testing-library/react"
import type { ReactNode } from "react"
import { usePageTitle } from "../src"
import { installDom } from "./helpers/dom"

const browser = installDom(["document", "Node", "Element", "HTMLElement"])

beforeEach(() => {
  // As the build writes it into the page.
  browser.document.head.innerHTML =
    '<title>Northline</title><meta name="application-name" content="Northline" />'
})

function Titled({
  title,
  children,
}: {
  readonly title: string | null
  readonly children?: ReactNode
}) {
  usePageTitle(title)
  return <>{children}</>
}

test("the page names the tab, followed by the app's name", () => {
  const view = render(<Titled title="Fix RTU-2" />)
  expect(browser.document.title).toBe("Fix RTU-2 · Northline")

  view.unmount()
  expect(browser.document.title).toBe("Northline")
})

test("a title rendered inside another wins, and the outer one returns when it closes", () => {
  // They mount together, as a thread does with its artifact open in the address. Order taken
  // from effects instead of render runs the inner one's first and shows "Fix RTU-2" here.
  const view = render(
    <Titled title="Fix RTU-2">
      <Titled title="Q-881 proposal" />
    </Titled>
  )
  expect(browser.document.title).toBe("Q-881 proposal · Northline")

  view.rerender(<Titled title="Fix RTU-2" />)
  expect(browser.document.title).toBe("Fix RTU-2 · Northline")
})

test("a title still loading leaves the one beneath it", () => {
  const view = render(
    <Titled title="Fix RTU-2">
      <Titled title={null} />
    </Titled>
  )
  expect(browser.document.title).toBe("Fix RTU-2 · Northline")

  view.rerender(
    <Titled title="Fix RTU-2">
      <Titled title="Q-881 proposal" />
    </Titled>
  )
  expect(browser.document.title).toBe("Q-881 proposal · Northline")
})
