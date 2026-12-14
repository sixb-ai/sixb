import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import "./helpers/dom-globals"

const { render } = await import("@testing-library/react")
const { TouchViewport } = await import("../src/components/touch/touch-viewport")

// An iPhone, as far as the keyboard's handling can tell: the page is 600 tall, a keyboard is not
// yet known and is expected at 47% of an 800 screen, and time moves only with `frame`.
const PAGE = 600
const KEYBOARD = 376

let now = 1000
let frames: FrameRequestCallback[] = []
const viewport = Object.assign(new EventTarget(), { height: PAGE, scale: 1 })
const page = window as unknown as Record<string, unknown>
const rect = (top: number, bottom: number) => ({ top, bottom, height: bottom - top }) as DOMRect

/** Runs the frames asked for, and those they ask for, until nothing moves. */
function settle() {
  for (let count = 0; frames.length > 0 && count < 20; count += 1) {
    const due = frames
    frames = []
    now += 500
    for (const frame of due) frame(now)
  }
}

const clock = spyOn(performance, "now").mockImplementation(() => now)
afterAll(() => clock.mockRestore())

const stubbed: (() => void)[] = []
function stub(target: object, key: string, value: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, ...value })
  stubbed.push(() => {
    if (previous) Object.defineProperty(target, key, previous)
    else Reflect.deleteProperty(target, key)
  })
}

beforeEach(() => {
  now += 10_000
  frames = []
  for (const target of [globalThis, page]) {
    stub(target, "requestAnimationFrame", {
      value: (frame: FrameRequestCallback) => frames.push(frame),
    })
    stub(target, "cancelAnimationFrame", {
      value: (id: number) => {
        frames[id - 1] = () => {}
      },
    })
  }
  stub(page, "matchMedia", {
    value: (query: string) => ({ matches: query === "(pointer: coarse)" }),
  })
  stub(page, "visualViewport", { value: viewport })
  stub(page, "screen", { value: { width: 393, height: 800 } })
  stub(navigator, "userAgent", { value: "iPhone" })
  // The probe that measures the app's height.
  stub(HTMLElement.prototype, "offsetHeight", { value: PAGE })
})
afterEach(() => {
  for (const restore of stubbed.splice(0).reverse()) restore()
})

/** A document of 5,000 typed into, in a page that scrolls it, its caret low on the screen. */
function openDocument() {
  const ui = render(
    <>
      <TouchViewport />
      <div data-testid="scroller" style={{ overflowY: "auto" }}>
        <div
          data-testid="editor"
          role="textbox"
          tabIndex={0}
          contentEditable
          suppressContentEditableWarning
        >
          Words
        </div>
      </div>
    </>
  )
  const scroller = ui.getByTestId("scroller")
  const editor = ui.getByTestId("editor")
  stub(scroller, "scrollHeight", { value: 5000 })
  stub(scroller, "clientHeight", { value: PAGE })
  stub(scroller, "getBoundingClientRect", { value: () => rect(0, PAGE) })
  stub(editor, "getBoundingClientRect", { value: () => rect(-100, 4900) })

  const touch = (type: string, y: number) => {
    const point = { clientX: 100, clientY: y }
    const event = new Event(type, { bubbles: true })
    Object.assign(event, {
      touches: type === "touchstart" ? [point] : [],
      changedTouches: [point],
    })
    editor.dispatchEvent(event)
  }
  return { ui, scroller, editor, touch }
}

/** Focuses it as a key press does, which asks for the keyboard at once. */
function focusByKey(editor: HTMLElement) {
  editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
  editor.focus()
  settle()
}

const keyboardUp = () => document.documentElement.hasAttribute("data-keyboard")

describe("TouchViewport over a document taller than the screen", () => {
  // Reproduce by revealing the field itself in `revealFocusedField`: a tap in a document scrolls
  // it to its last line, and what the reader tapped is gone.
  test("brings the caret clear of the keyboard, never the document's end", () => {
    const { ui, scroller, editor } = openDocument()
    const text = editor.firstChild as Text
    stub(document, "getSelection", {
      value: () => ({ focusNode: text, focusOffset: 0, isCollapsed: true }),
    })
    stub(document, "createRange", {
      value: () => ({ setStart: () => {}, getClientRects: () => [rect(300, 320)] }),
    })

    focusByKey(editor)

    expect(keyboardUp()).toBe(true)
    // The caret's foot, 16 above the keyboard.
    expect(Math.round(scroller.scrollTop)).toBe(320 - (PAGE - KEYBOARD - 16))
    ui.unmount()
  })

  // Reproduce by dropping the `tapped` check in TouchViewport's `onTouchEnd`: each swipe over a
  // document that kept focus makes room for a keyboard that never comes, moving the page.
  test("expects the keyboard back for a tap on the focused document, and not for a swipe", () => {
    const { ui, editor, touch } = openDocument()
    focusByKey(editor)
    expect(keyboardUp()).toBe(true)

    // Done on the keyboard puts it away and leaves the focus.
    now += 2000
    viewport.dispatchEvent(new Event("resize"))
    expect(keyboardUp()).toBe(false)
    expect(document.activeElement === editor).toBe(true)

    touch("touchstart", 400)
    touch("touchend", 100)
    editor.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    settle()
    expect(keyboardUp()).toBe(false)

    touch("touchstart", 400)
    touch("touchend", 400)
    editor.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    settle()
    expect(keyboardUp()).toBe(true)
    ui.unmount()
  })
})
