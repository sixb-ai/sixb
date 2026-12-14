import { describe, expect, test } from "bun:test"
import { act, render, waitFor } from "@testing-library/react"
import { Awareness } from "y-protocols/awareness"
import * as Y from "yjs"
import { fragmentMarkdown, markdownFragment } from "../../core/src/artifacts/live/blocks"
import { blockTypes } from "../src/artifacts/editor/blocks"
import { insertContentAt } from "../src/artifacts/editor/core/commands"
import { type Editor, editorOf } from "../src/artifacts/editor/core/editor"
import { GapCursor } from "../src/artifacts/editor/core/gapcursor"
import { isMac } from "../src/artifacts/editor/core/keymap"
import { TextSelection } from "../src/artifacts/editor/core/state"
import { DocumentEditor } from "../src/artifacts/editor/document-editor"
import { findBlockTypes } from "../src/artifacts/editor/find-blocks"
import { isAllowedUri } from "../src/artifacts/editor/schema"
import { en } from "../src/artifacts/messages"
import { installDom } from "./helpers/dom"

// The document editor, typing into a live document as the server holds it: what is typed reaches
// the Markdown the server writes back, and nothing else in it changes.

installDom([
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
  "ClipboardEvent",
  "InputEvent",
  "CompositionEvent",
  "Event",
])

const MARKDOWN = `# Pilot plan

Three weeks in North.

## Steps

- Install the app
- Load the jobs
`

function live(markdown = MARKDOWN) {
  const doc = new Y.Doc()
  doc.getMap("files").set("document.md", markdownFragment(markdown))
  const fragment = doc.getMap("files").get("document.md") as Y.XmlFragment
  return { doc, fragment, awareness: new Awareness(doc) }
}

async function open(
  options: {
    readonly markdown?: string
    readonly editable?: boolean
    readonly uploadImage?: (file: File) => Promise<{ src: string; alt: string }>
  } = {}
) {
  const document = live(options.markdown)
  const view = render(
    <DocumentEditor
      fragment={document.fragment}
      awareness={document.awareness}
      editable={options.editable ?? true}
      imageSource={() => null}
      messages={en.editor}
      {...(options.uploadImage ? { uploadImage: options.uploadImage } : {})}
    />
  )
  const element = await waitFor(() => {
    const found = view.container.querySelector<HTMLElement>(".sixb-editor")
    if (!found || !editorOf(found)) throw new Error("The editor is not ready.")
    return found
  })
  return { ...document, view, editor: editorOf(element) as Editor, element }
}

/** The position just inside the end of the block that holds `text`. */
function endOf(editor: Editor, text: string): number {
  let at = -1
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent.includes(text)) at = pos + node.nodeSize - 1
  })
  if (at < 0) throw new Error(`No block holds '${text}'.`)
  return at
}

/** Puts the caret at `pos`. */
function caret(editor: Editor, pos: number): void {
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
}

/** Types `text` over the selection. */
function type(editor: Editor, text: string): void {
  const { from, to } = editor.state.selection
  editor.run(insertContentAt({ from, to }, text))
}

/** A key, as the editor takes it from the keyboard. */
function press(editor: Editor, key: string, init: KeyboardEventInit = {}): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
  )
}

/** ⌘ on a Mac, Ctrl elsewhere. */
const MOD: KeyboardEventInit = isMac ? { metaKey: true } : { ctrlKey: true }

/**
 * An input method composing at the caret, as the browser does it: it announces each step, draws it
 * itself, in the text the caret is in, and reports it after. `step` replaces what was composed so
 * far.
 */
function composition(editor: Editor) {
  const dom = editor.view.dom
  let text: Text | null = null
  let offset = 0
  let composed = ""
  dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
  return {
    step(next: string) {
      dom.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertCompositionText",
          data: next,
          bubbles: true,
          cancelable: true,
        })
      )
      // The text at the caret, or a new one where there is none yet, as in an empty block.
      if (!text) {
        const at = editor.view.domFromPos(editor.state.selection.head, -1)
        const before = at.node.childNodes[at.offset - 1]
        text = at.node instanceof Text ? at.node : before instanceof Text ? before : new Text("")
        offset = at.node instanceof Text ? at.offset : text.length
        if (!text.parentNode) at.node.insertBefore(text, at.node.childNodes[at.offset] ?? null)
      }
      const value = text.data
      text.data = value.slice(0, offset) + next + value.slice(offset + composed.length)
      composed = next
      document.getSelection()?.collapse(text, offset + next.length)
      dom.dispatchEvent(
        new InputEvent("input", { inputType: "insertCompositionText", data: next, bubbles: true })
      )
    },
    end() {
      dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: composed }))
    },
  }
}

/** An input event a keyboard sends with no key before it, as Android's do. */
function input(editor: Editor, inputType: string): void {
  editor.view.dom.dispatchEvent(
    new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true })
  )
}

/** A paste of `data` into the editor, as the browser hands it over. */
function paste(
  editor: Editor,
  data: { readonly text?: string; readonly html?: string; readonly files?: readonly File[] }
): void {
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", {
    value: {
      files: data.files ?? [],
      getData: (kind: string) =>
        kind === "text/plain" ? (data.text ?? "") : kind === "text/html" ? (data.html ?? "") : "",
    },
  })
  editor.view.dom.dispatchEvent(event)
}

/** What copying the selection puts on the clipboard as text. */
function copied(editor: Editor): string {
  const written = new Map<string, string>()
  const event = new Event("copy", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", {
    value: {
      clearData: () => written.clear(),
      setData: (kind: string, value: string) => written.set(kind, value),
    },
  })
  editor.view.dom.dispatchEvent(event)
  return written.get("text/plain") ?? ""
}

describe("the document editor", () => {
  // Reproduce by skipping the binding's write in the editor's dispatch: what is typed stays in the
  // page, and the live document, which the server writes back, never changes.
  test("types into the live document, which the server writes back as the same Markdown, changed only there", async () => {
    const { editor, fragment } = await open()

    act(() => {
      caret(editor, endOf(editor, "Three weeks in North."))
      type(editor, " Then Harbor.")
      caret(editor, endOf(editor, "Load the jobs"))
      press(editor, "Enter")
      type(editor, "Run the first job")
    })

    expect(fragmentMarkdown(fragment)).toBe(`# Pilot plan

Three weeks in North. Then Harbor.

## Steps

- Install the app
- Load the jobs
- Run the first job
`)
  })

  // Reproduce by leaving softBreaks out of the editor's plugins: the paragraph's line break is
  // drawn as one, cutting its sentence where the page reads it whole.
  test("reads a paragraph written on several lines as one, as the page does, and writes its lines back", async () => {
    const markdown = `# Q3 operations review

Fill rate held at 91%, up from 88%,
while parts costs rose.

\`\`\`sh
make
make test
\`\`\`
`
    const { editor, element, fragment } = await open({ markdown })

    const paragraph = element.querySelector("p") as HTMLElement
    expect(paragraph.textContent).toBe(
      "Fill rate held at 91%, up from 88%,\nwhile parts costs rose."
    )
    const breaks = [...paragraph.querySelectorAll(".sixb-soft-break")]
    expect(breaks.map((each) => each.textContent)).toEqual(["\n"])
    expect(element.querySelector("pre .sixb-soft-break")).toBeNull()

    act(() => {
      caret(editor, endOf(editor, "Q3 operations review"))
      type(editor, ", North")
    })
    expect(fragmentMarkdown(fragment)).toBe(markdown.replace("review", "review, North"))
  })

  // Reproduce by dropping the `editable` prop from the editor: a reader who only watches can type
  // into the document, and their words reach no one.
  test("lets a reader who may not change it read it, but not type into it", async () => {
    const { editor, element } = await open({ editable: false })
    expect(editor.isEditable).toBe(false)
    expect(element.getAttribute("contenteditable")).toBe("false")
  })

  // Reproduce by drawing a figure's caption as its field whatever `editable` says in FigureView:
  // a caption longer than a phone is wide is cut off for a reader.
  test("shows a figure's caption as words to a reader, and as a field once they may type", async () => {
    const document = live(`# Plan\n\n![Chart](images/chart.png "Restorations by region")\n`)
    const editor = (editable: boolean) => (
      <DocumentEditor
        fragment={document.fragment}
        awareness={document.awareness}
        editable={editable}
        imageSource={() => null}
        messages={en.editor}
      />
    )
    const view = render(editor(false))
    await waitFor(() => {
      expect(view.container.querySelector("figcaption")?.textContent).toBe("Restorations by region")
    })
    expect(view.container.querySelector(".sixb-editor-caption textarea") === null).toBe(true)

    view.rerender(editor(true))
    expect(
      view.container.querySelector<HTMLTextAreaElement>(".sixb-editor-caption textarea")?.value
    ).toBe("Restorations by region")
    view.unmount()
  })

  // Reproduce by leaving Enter out of the `/` menu's keys: Enter splits the line, and the chosen
  // block is never made.
  test("opens the / menu on a typed slash, and makes the block chosen in its place", async () => {
    const { editor, fragment } = await open()
    act(() => {
      editor.focus()
      caret(editor, endOf(editor, "Three weeks in North."))
      press(editor, "Enter")
      type(editor, "/")
    })
    const menu = await waitFor(() => {
      const found = document.querySelector('[role="listbox"]')
      if (!found?.querySelector('[role="option"]')) throw new Error("No / menu yet.")
      return found
    })
    act(() => {
      type(editor, "head")
    })
    await waitFor(() => {
      const first = menu.ownerDocument.querySelector('[role="option"][aria-selected="true"]')
      if (!first?.textContent?.startsWith("Heading 1")) throw new Error("Not filtered yet.")
    })
    act(() => {
      press(editor, "ArrowDown")
    })
    act(() => {
      press(editor, "Enter")
      type(editor, "Why North")
    })

    expect(fragmentMarkdown(fragment)).toContain(
      "Three weeks in North.\n\n## Why North\n\n## Steps"
    )
  })
})

describe("an image a person adds", () => {
  // Reproduce by dropping handlePaste's files case: the pasted picture is lost, and the document
  // holds nothing of it.
  test("is uploaded when pasted, and becomes a figure the document's Markdown points to", async () => {
    const uploaded: string[] = []
    const { editor, fragment } = await open({
      uploadImage: async (file) => {
        uploaded.push(file.name)
        return { src: "images/depot-abcdef.png", alt: "Depot" }
      },
    })
    act(() => {
      caret(editor, endOf(editor, "Three weeks in North."))
    })
    const picture = new File([new Uint8Array([137, 80, 78, 71])], "depot.png", {
      type: "image/png",
    })
    await act(async () => {
      paste(editor, { files: [picture] })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(uploaded).toEqual(["depot.png"])
    expect(fragmentMarkdown(fragment)).toContain("![Depot](images/depot-abcdef.png)")
  })
})

describe("what is pasted and copied", () => {
  // Reproduce by inserting pasted Markdown as blocks whatever it holds: bold words pasted into a
  // sentence split it into three paragraphs.
  test("puts Markdown words pasted into a line in that line", async () => {
    const { editor, fragment } = await open()
    act(() => {
      caret(editor, endOf(editor, "Three weeks in North") - 1)
      paste(editor, { text: " with **bold** words" })
    })
    expect(fragmentMarkdown(fragment)).toContain("Three weeks in North with **bold** words.")
  })

  // Reproduce by dropping transformPasted from the editor's props: the web page's logo is kept,
  // and publishing refuses every save of the document from then on.
  test("keeps only the artifact's own pictures of a page pasted from elsewhere", async () => {
    const { editor, fragment, doc } = await open()
    doc.getMap("files").set("images/depot.png", { blobId: "blob_depot", sizeBytes: 4 })
    act(() => {
      caret(editor, endOf(editor, "Three weeks in North."))
      paste(editor, {
        html: '<p>Acme ships the parts.</p><img src="https://acme.com/logo.png" alt="Acme"><img src="images/depot.png" alt="Depot">',
      })
    })

    const markdown = fragmentMarkdown(fragment)
    expect(markdown).toContain("Acme ships the parts.")
    expect(markdown).toContain("![Depot](images/depot.png)")
    expect(markdown).not.toContain("acme.com")
  })

  // Reproduce by leaving withOwnImages out of handlePaste's Markdown case: the badge and the logo
  // a README shows are kept.
  test("keeps only the artifact's own pictures of Markdown pasted as text", async () => {
    const { editor, fragment } = await open()
    const readme = `## Acme

[![Build](https://ci.acme.com/badge.svg)](https://ci.acme.com)

Ships the parts.

![Logo](https://acme.com/logo.png)
`
    act(() => {
      caret(editor, endOf(editor, "Three weeks in North."))
      paste(editor, { text: readme })
    })

    const markdown = fragmentMarkdown(fragment)
    expect(markdown).toContain("Acme\n\nShips the parts.\n\n## Steps")
    expect(markdown).not.toContain("acme.com")
  })

  // Reproduce by dropping the code check from handlePaste: a pasted comment becomes a heading.
  test("pastes into code as it is", async () => {
    const { editor } = await open()
    act(() => {
      const code = editor.schema.nodeType("codeBlock").create({ language: "sh" })
      editor.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, code))
      caret(editor, 1)
      paste(editor, { text: "# a comment\n- not a list" })
    })
    const only = editor.state.doc.firstChild
    expect(editor.state.doc.childCount).toBe(1)
    expect(only?.type.name).toBe("codeBlock")
    expect(only?.textContent).toBe("# a comment\n- not a list")
  })

  // Reproduce by returning blocksToMarkdown's output alone from clipboardTextSerializer: copied
  // list items put nothing on the clipboard as text.
  test("copies list items as their words when they write no Markdown alone", async () => {
    const { editor } = await open()
    const from = endOf(editor, "Install the app") - "Install the app".length
    const to = endOf(editor, "Load the jobs")
    act(() => {
      editor.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to))
      )
    })
    const text = copied(editor)
    expect(text).toContain("Install the app")
    expect(text).toContain("Load the jobs")
  })
})

describe("the / menu's blocks", () => {
  test("are found by their name first, then by what else they are called", () => {
    const types = blockTypes(en.editor.blocks)
    expect(findBlockTypes(types, "").map((type) => type.id)).toHaveLength(types.length)
    expect(findBlockTypes(types, "todo").map((type) => type.id)).toEqual(["taskList"])
    expect(findBlockTypes(types, "h")[0]?.id).toBe("heading1")
    expect(findBlockTypes(types, "list").map((type) => type.id)).toEqual([
      "bulletList",
      "orderedList",
      "taskList",
    ])
  })
})

describe("a list's keys", () => {
  // Reproduce by making liftToOuterList copy the list it splits with its items: "Two" and "Three"
  // are written twice, once under "One" and once after it.
  test("Shift-Tab lifts a nested item once, its siblings after it nested under it", async () => {
    const { editor, fragment } = await open({ markdown: "- One\n  - Two\n  - Three\n- Four\n" })
    act(() => {
      caret(editor, endOf(editor, "Two"))
      press(editor, "Tab", { shiftKey: true })
    })
    expect(fragmentMarkdown(fragment)).toBe("- One\n- Two\n  - Three\n- Four\n")
  })

  // Reproduce by taking only a ReplaceStep in joinTextblocksAround: "Four" leaves its list and
  // stands alone as a paragraph.
  test("Delete at the end of a nested item joins the next item's words to it", async () => {
    const { editor, fragment } = await open({ markdown: "- One\n  - Two\n- Four\n" })
    act(() => {
      caret(editor, endOf(editor, "Two"))
      press(editor, "Delete")
    })
    expect(fragmentMarkdown(fragment)).toBe("- One\n  - TwoFour\n")
  })

  // Reproduce by turning the task list's items alone in toggleList: the nested task list stays,
  // checkboxes under bullets.
  test("turning a task list into bullets turns the task lists nested in it too", async () => {
    const { editor, fragment } = await open({ markdown: "- [ ] One\n  - [x] Two\n- [ ] Three\n" })
    act(() => {
      caret(editor, endOf(editor, "One"))
      press(editor, "8", { ...MOD, shiftKey: true })
    })
    expect(fragmentMarkdown(fragment)).toBe("- One\n  - Two\n- Three\n")
  })

  // Reproduce by returning false from pressKey in onBeforeInput's delete case: Backspace on an
  // empty item, from a keyboard that sends no key, deletes the item's line instead of leaving
  // the list.
  test("a Backspace sent with no key, as Android's keyboard sends it, still leaves the list", async () => {
    const { editor, fragment } = await open({ markdown: "- One\n- \n" })
    act(() => {
      editor.focus()
      caret(editor, endOf(editor, "One") + 4)
      input(editor, "deleteContentBackward")
      type(editor, "Two")
    })
    expect(fragmentMarkdown(fragment)).toBe("- One\n\nTwo\n")
  })
})

describe("a link", () => {
  // Reproduce by dropping `keepOnSplit: false` from the link mark: the words typed on the next line
  // link to the same address. Reproduce Shift-Enter's alone by carrying every mark on in
  // setHardBreak, as it did before keepMarks.
  test("ends at a line's end: Enter and Shift-Enter start the next line unlinked", async () => {
    for (const [shiftKey, line] of [
      [false, "\n\n"],
      [true, "\\\n"],
    ] as const) {
      const { editor, fragment, view } = await open({
        markdown: "See [the plan](https://example.com)\n",
      })
      act(() => {
        caret(editor, endOf(editor, "See the plan"))
        press(editor, "Enter", { shiftKey })
        type(editor, "Next")
      })
      expect(fragmentMarkdown(fragment)).toBe(`See [the plan](https://example.com)${line}Next\n`)
      view.unmount()
    }
  })

  // Reproduce by dropping the ArrowRight binding to exitMark: what is typed after it is linked.
  test("is left by ArrowRight at the end of its line", async () => {
    const { editor, fragment } = await open({ markdown: "See [the plan](https://example.com)\n" })
    act(() => {
      caret(editor, endOf(editor, "See the plan"))
      press(editor, "ArrowRight")
      type(editor, "now")
    })
    expect(fragmentMarkdown(fragment)).toBe("See [the plan](https://example.com) now\n")
  })

  // Reproduce by refusing only `javascript:`, `vbscript:` and `data:` in isAllowedUri: a file's
  // and an app's address pass.
  test("points only at the web, mail and the like, or at an address with no scheme", () => {
    for (const address of ["https://example.com", "mailto:a@b.c", "tel:+1", "images/a.png", "#x"])
      expect(isAllowedUri(address)).toBe(true)
    for (const address of [
      "javascript:alert(1)",
      " java\nscript:alert(1)",
      "file:///etc/passwd",
      "intent://scan#Intent;end",
      "data:image/svg+xml,<svg/>",
    ])
      expect(isAllowedUri(address)).toBe(false)
  })
})

describe("a table's keys", () => {
  // Reproduce by making addRowAfter copy the row the caret is in: Tab in a table of headers alone
  // adds a second row of headers, which Markdown cannot write.
  test("Tab in the last header of a table with no rows adds a row of cells", async () => {
    const { editor, fragment } = await open({ markdown: "| Region | Visits |\n| --- | --- |\n" })
    act(() => {
      caret(editor, endOf(editor, "Visits"))
      press(editor, "Tab")
      type(editor, "North")
    })
    expect(fragmentMarkdown(fragment)).toBe("| Region | Visits |\n| --- | --- |\n| North | |\n")
    const row = editor.state.doc.firstChild?.child(1)
    expect(row?.firstChild?.type.name).toBe("tableCell")
  })
})

describe("an input method", () => {
  // Reproduce by reading the caret with posFromDOM in readComposition: the DOM shows the composed
  // letters before the document holds them, so the caret lands a letter short, "Say:hell xo".
  test("leaves the caret after the word it composed", async () => {
    const { editor, fragment } = await open({ markdown: "Say:\n" })
    act(() => {
      editor.focus()
      caret(editor, endOf(editor, "Say:"))
      const ime = composition(editor)
      for (const step of ["h", "he", "hel", "hell", "hello"]) ime.step(step)
      ime.end()
      type(editor, " x")
    })
    expect(fragmentMarkdown(fragment)).toBe("Say:hello x\n")
  })

  // Reproduce by finding others' changes with textChange, one span, instead of textChanges: the
  // composed word lands at the paragraph's start. Reproduce the deletion by reading the block's
  // text whole into the document, as the first version did: the words another person added
  // meanwhile are deleted for everyone.
  test("keeps the words someone else types in the paragraph while it composes", async () => {
    const { editor, fragment, doc } = await open({ markdown: "hello world\n" })
    act(() => {
      editor.focus()
      caret(editor, 7)
      const ime = composition(editor)
      ime.step("か")
      const text = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText
      doc.transact(() => {
        text.insert(0, "Oh ")
        text.delete(text.length - 2, 2)
      }, "someone")
      ime.step("かな")
      ime.end()
      type(editor, "Z")
    })
    expect(fragmentMarkdown(fragment)).toBe("Oh hello かなZwor\n")
  })

  // Reproduce by reading where the composition starts at its first input event, not before it: the
  // browser has drawn the first letter by then, so it is read as there already and lost.
  test("composes between two blocks into the paragraph made for it, first letter included", async () => {
    const { editor, fragment } = await open({ markdown: "A\n\n---\n\n---\n\nB\n" })
    act(() => {
      editor.focus()
      const { doc } = editor.state
      const gap = doc.child(0).nodeSize + doc.child(1).nodeSize
      editor.dispatch(editor.state.tr.setSelection(new GapCursor(doc.resolve(gap))))
      const ime = composition(editor)
      ime.step("か")
      ime.step("かな")
      ime.end()
    })
    expect(fragmentMarkdown(fragment)).toBe("A\n\n---\n\nかな\n\n---\n\nB\n")
  })
})

describe("the editor's own menus and drops", () => {
  // Reproduce, off a Mac as CI runs, by sending metaKey alone from pressKey: Undo in the browser's
  // menu does nothing, as Ctrl-Z is what undoes there. On a Mac, swap the two to see it fail.
  test("undoes what was typed from the browser's Undo, which sends no key", async () => {
    const { editor, fragment } = await open()
    act(() => {
      editor.focus()
      caret(editor, endOf(editor, "Three weeks in North."))
      type(editor, " Then South.")
    })
    expect(fragmentMarkdown(fragment)).toContain("North. Then South.")
    act(() => {
      input(editor, "historyUndo")
    })
    expect(fragmentMarkdown(fragment)).toBe(MARKDOWN)
  })

  // Reproduce by inserting the dropped slice as read in onDrop, without transformPasted: the
  // web page's logo is dropped into the document.
  test("keeps only the artifact's own pictures of a page dropped from elsewhere", async () => {
    const { editor, fragment } = await open()
    const at = endOf(editor, "Three weeks in North.")
    editor.view.posAtCoords = () => ({ pos: at, inside: -1 })
    const html = '<p>Acme ships the parts.</p><img src="https://acme.com/logo.png" alt="Acme">'
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: { files: [], getData: (kind: string) => (kind === "text/html" ? html : "") },
    })
    act(() => {
      editor.view.dom.dispatchEvent(drop)
    })
    const markdown = fragmentMarkdown(fragment)
    expect(markdown).toContain("Acme ships the parts.")
    expect(markdown).not.toContain("acme.com")
  })

  // Reproduce by starting the `/` menu's highlight at its first item on every change: someone
  // else's typing moves it back to the first while this person picks.
  test("keeps the / menu's highlighted block while someone else types", async () => {
    const { editor, fragment, doc } = await open()
    act(() => {
      editor.focus()
      caret(editor, endOf(editor, "Three weeks in North."))
      press(editor, "Enter")
      type(editor, "/")
    })
    const highlighted = () =>
      document.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? ""
    await waitFor(() => {
      if (!highlighted()) throw new Error("No / menu yet.")
    })
    act(() => {
      press(editor, "ArrowDown")
    })
    const picked = highlighted()
    act(() => {
      const heading = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText
      doc.transact(() => heading.insert(0, "New "), "someone")
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(fragmentMarkdown(fragment)).toStartWith("# New Pilot plan")
    expect(highlighted()).toBe(picked)
  })
})
