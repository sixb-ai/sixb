import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { LocaleProvider } from "@sixb/ui/lib/i18n"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MessageView } from "../src/agent/components/message-view"
import type { AgentConversationMessage } from "../src/agent/conversation"
import { installDom } from "./helpers/dom"

installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

let previousResizeObserver: PropertyDescriptor | undefined
let previousClipboard: PropertyDescriptor | undefined
let previousScrollHeight: PropertyDescriptor | undefined
let htmlElementProto: object | undefined

let currentScrollHeight = 0
const resizeCallbacks = new Set<ResizeObserverCallback>()
const copiedText: string[] = []

class FakeResizeObserver {
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
  }

  observe(): void {
    resizeCallbacks.add(this.callback)
  }

  unobserve(): void {}

  disconnect(): void {
    resizeCallbacks.delete(this.callback)
  }
}

function triggerResize(): void {
  for (const callback of resizeCallbacks) {
    callback([], {} as ResizeObserver)
  }
}

beforeAll(() => {
  htmlElementProto = HTMLElement.prototype
  previousResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
  previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  previousScrollHeight = Object.getOwnPropertyDescriptor(htmlElementProto, "scrollHeight")

  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: FakeResizeObserver,
  })
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedText.push(text)
      },
    },
  })
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() {
      if ((this as HTMLElement).hasAttribute?.("data-user-message-text")) {
        return currentScrollHeight
      }
      return 0
    },
  })
})

afterEach(() => {
  cleanup()
  resizeCallbacks.clear()
  copiedText.length = 0
  currentScrollHeight = 0
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  if (previousResizeObserver) {
    Object.defineProperty(globalThis, "ResizeObserver", previousResizeObserver)
  } else {
    Reflect.deleteProperty(globalThis, "ResizeObserver")
  }
  if (previousClipboard && typeof navigator !== "undefined") {
    Object.defineProperty(navigator, "clipboard", previousClipboard)
  }
  if (htmlElementProto) {
    if (previousScrollHeight) {
      Object.defineProperty(htmlElementProto, "scrollHeight", previousScrollHeight)
    } else {
      Reflect.deleteProperty(htmlElementProto, "scrollHeight")
    }
  }
})

function userMessage(
  text: string,
  context: AgentConversationMessage["context"] = []
): AgentConversationMessage {
  return {
    key: "msg_user_1",
    id: "msg_user_1",
    runId: null,
    role: "user",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    status: "complete",
    parts: [{ type: "text", text, streaming: false }],
    context,
    diagnostics: [],
    artifacts: [],
  }
}

const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: pasted alert content`).join(
  "\n"
)

describe("collapsible user messages", () => {
  // Removal proof: remove the hysteresis check in CollapsibleUserBubble so > 168px collapses;
  // the 220px borderline case below fails by rendering a toggle.
  test("leaves short and borderline messages uncollapsed", () => {
    currentScrollHeight = 48
    const shortView = render(<MessageView message={userMessage("Short question")} />)
    expect(shortView.container.querySelector("[data-user-message-toggle]")).toBeNull()
    expect(
      shortView.container.querySelector("[data-user-message-body]")?.hasAttribute("data-collapsed")
    ).toBe(false)
    shortView.unmount()

    // Within the 64px hysteresis buffer above the 168px cap (220 <= 232): stays uncollapsed.
    currentScrollHeight = 220
    const borderlineView = render(<MessageView message={userMessage("Eight lines of text")} />)
    expect(borderlineView.container.querySelector("[data-user-message-toggle]")).toBeNull()
    expect(
      borderlineView.container
        .querySelector("[data-user-message-body]")
        ?.hasAttribute("data-collapsed")
    ).toBe(false)
  })

  // Removal proof: remove CollapsibleUserBubble's height cap or toggle handler; long messages
  // either render uncapped without Show more or fail to expand/collapse on click.
  test("collapses long messages with a clean Show more / Show less toggle and keeps Copy intact", async () => {
    currentScrollHeight = 900
    const view = render(
      <div data-slot="message-scroller-viewport">
        <MessageView message={userMessage(LONG_TEXT)} />
      </div>
    )

    const body = view.container.querySelector<HTMLElement>("[data-user-message-body]")
    const toggle = view.container.querySelector<HTMLButtonElement>("[data-user-message-toggle]")
    if (!body || !toggle) throw new Error("Expected collapsible body and toggle button")

    expect(body.hasAttribute("data-collapsed")).toBe(true)
    expect(body.style.maxHeight).toBe("168px")
    expect(toggle.textContent).toBe("Show more")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(toggle.getAttribute("aria-controls")).toBe(body.id)

    // Copy still writes the complete message text while collapsed.
    const copyButton = view.getByRole("button", { name: "Copy message" })
    await act(async () => {
      fireEvent.click(copyButton)
    })
    expect(copiedText).toEqual([LONG_TEXT])

    // Expand reveals full text inline.
    await act(async () => {
      fireEvent.click(toggle)
    })
    expect(body.hasAttribute("data-collapsed")).toBe(false)
    expect(body.style.maxHeight).toBe("")
    expect(toggle.textContent).toBe("Show less")
    expect(toggle.getAttribute("aria-expanded")).toBe("true")

    // Collapse while the bubble's top has scrolled above the viewport restores it into view.
    const viewport = view.container.querySelector<HTMLElement>(
      "[data-slot='message-scroller-viewport']"
    )
    const bubble = view.container.querySelector<HTMLElement>("[data-slot='bubble']")
    if (!viewport || !bubble) throw new Error("Expected viewport and bubble")
    viewport.getBoundingClientRect = () => ({ top: 100 }) as DOMRect
    bubble.getBoundingClientRect = () => ({ top: -240 }) as DOMRect
    let scrolledIntoView = false
    bubble.scrollIntoView = () => {
      scrolledIntoView = true
    }

    await act(async () => {
      fireEvent.click(toggle)
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
    })
    expect(body.hasAttribute("data-collapsed")).toBe(true)
    expect(toggle.textContent).toBe("Show more")
    expect(scrolledIntoView).toBe(true)
  })

  // Removal proof: remove the ResizeObserver in CollapsibleUserBubble; narrowing or widening the
  // bubble never updates collapsible state.
  test("updates collapsible state on resize and resets expanded when no longer overflowing", async () => {
    currentScrollHeight = 160
    const view = render(<MessageView message={userMessage(LONG_TEXT)} />)
    expect(view.container.querySelector("[data-user-message-toggle]")).toBeNull()

    // Narrowing causes text to wrap taller than the threshold.
    currentScrollHeight = 420
    await act(async () => {
      triggerResize()
    })
    const toggle = view.container.querySelector<HTMLButtonElement>("[data-user-message-toggle]")
    expect(toggle?.textContent).toBe("Show more")

    // Expand, then widen back below threshold: toggle disappears and expanded resets.
    await act(async () => {
      if (toggle) fireEvent.click(toggle)
    })
    expect(toggle?.textContent).toBe("Show less")

    currentScrollHeight = 180
    await act(async () => {
      triggerResize()
    })
    expect(view.container.querySelector("[data-user-message-toggle]")).toBeNull()

    // Narrow again: starts collapsed cleanly (not stuck expanded).
    currentScrollHeight = 420
    await act(async () => {
      triggerResize()
    })
    expect(view.container.querySelector("[data-user-message-toggle]")?.textContent).toBe(
      "Show more"
    )
  })

  test("localizes toggle labels and preserves inline @mentions", async () => {
    currentScrollHeight = 500
    const text = `Check @Acme Corp details:\n${LONG_TEXT}`
    const context: AgentConversationMessage["context"] = [
      {
        origin: "explicit",
        context: {
          kind: "object",
          ref: { objectTypeId: "Organization", primaryId: "org_acme" },
          label: "Acme Corp",
        },
      },
    ]

    const view = render(
      <LocaleProvider locale="fr-FR">
        <MessageView message={userMessage(text, context)} />
      </LocaleProvider>
    )

    const toggle = view.container.querySelector<HTMLButtonElement>("[data-user-message-toggle]")
    expect(toggle?.textContent).toBe("Afficher plus")
    expect(view.container.textContent).toContain("@Acme Corp")

    await act(async () => {
      if (toggle) fireEvent.click(toggle)
    })
    expect(toggle?.textContent).toBe("Afficher moins")
  })
})
