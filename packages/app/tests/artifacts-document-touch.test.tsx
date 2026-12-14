import { beforeEach, describe, expect, spyOn, test } from "bun:test"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { Awareness } from "y-protocols/awareness"
import * as Y from "yjs"
import { fragmentMarkdown, markdownFragment } from "../../core/src/artifacts/live/blocks"
import { type Editor, editorOf } from "../src/artifacts/editor/core/editor"
import { DocumentEditor } from "../src/artifacts/editor/document-editor"
import { en } from "../src/artifacts/messages"
import { installDom } from "./helpers/dom"

// A Markdown document on a touch screen: it is typed into from a tap on its words, and no other
// touch makes it something that raises the keyboard.

let coarse = true

installDom(
  [
    "document",
    "navigator",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "MutationObserver",
    "Node",
    "Element",
    "HTMLElement",
    "DocumentFragment",
    "Text",
    "Range",
    "DOMRect",
    "KeyboardEvent",
    "MouseEvent",
    "Event",
  ],
  {
    values: {
      matchMedia: (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }),
    },
  }
)

beforeEach(() => {
  coarse = true
})

const MARKDOWN = `# Plan

Three weeks, then [steps](#steps).

![Chart](images/chart.png "By region")

- [ ] Call the site

## Steps
`

async function open(editable = true) {
  const doc = new Y.Doc()
  doc.getMap("files").set("document.md", markdownFragment(MARKDOWN))
  const fragment = doc.getMap("files").get("document.md") as Y.XmlFragment
  const { container } = render(
    <DocumentEditor
      fragment={fragment}
      awareness={new Awareness(doc)}
      editable={editable}
      imageSource={() => "https://app.sixb.test/chart.png"}
      messages={en.editor}
    />
  )
  const find = (selector: string) => {
    const found = container.querySelector<HTMLElement>(selector)
    if (!found) throw new Error(`Nothing is drawn as '${selector}'.`)
    return found
  }
  const element = await waitFor(() => {
    find("figcaption, textarea")
    return find(".sixb-editor")
  })
  const editor = editorOf(element) as Editor
  // Where the words are on the screen, which nothing is laid out on here: every tap lands in
  // "Three", after its first letter.
  const words = editor.state.doc.child(0).nodeSize + 2
  spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: words, inside: -1 })
  return { element, editor, fragment, find, words }
}

function tap(target: Element) {
  fireEvent.touchStart(target)
  fireEvent.click(target)
}

const typesInto = (element: HTMLElement) => element.getAttribute("contenteditable") === "true"

describe("a Markdown document on a touch screen", () => {
  // Reproduce by answering `editable` as `typing` in useTouchTyping: the document can be typed
  // into as it opens, so any touch focuses it and raises the keyboard.
  test("is typed into from a tap on its words, where it lands, until the focus leaves", async () => {
    const { element, editor, find, words } = await open()
    expect(typesInto(element)).toBe(false)

    tap(find("p"))
    expect(typesInto(element)).toBe(true)
    expect(document.activeElement === element).toBe(true)
    expect(editor.state.selection.head).toBe(words)

    act(() => element.blur())
    await waitFor(() => expect(typesInto(element)).toBe(false))
  })

  // Reproduce by dropping the `spent` check in useTouchTyping's `tap`: the tap that stops the page
  // raises the keyboard over what the reader stopped to read.
  test("is left to read by a tap that stops a scroll", async () => {
    const { element, find } = await open()

    fireEvent.scroll(find("[data-sixb-artifact]"))
    tap(find("p"))
    expect(typesInto(element)).toBe(false)
  })

  // Reproduce by emptying NOT_WORDS, by leaving links out of `onClick` in DocumentEditor, or by
  // passing `view.editable` as a to-do's `mayChange`.
  test("follows a link, shows a picture and checks a to-do without typing", async () => {
    const { element, fragment, find } = await open()
    const scrolled = spyOn(HTMLElement.prototype, "scrollIntoView")

    tap(find("a"))
    expect(scrolled.mock.contexts[0] === find("h2")).toBe(true)
    scrolled.mockRestore()
    tap(find("img"))
    tap(find("input[type=checkbox]"))

    expect(fragmentMarkdown(fragment)).toContain("- [x] Call the site")
    expect(typesInto(element)).toBe(false)
  })

  test("types into a caption tapped", async () => {
    const { find } = await open()
    tap(find("figcaption"))
    expect(document.activeElement === find("textarea")).toBe(true)
  })

  test("is never typed into by a reader who may not change it", async () => {
    const { element, find } = await open(false)
    tap(find("p"))
    expect(typesInto(element)).toBe(false)
  })

  test("is typed into as it opens with a mouse", async () => {
    coarse = false
    const { element } = await open()
    expect(typesInto(element)).toBe(true)
  })
})
