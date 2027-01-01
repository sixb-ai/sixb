import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { getArtifactQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { ArtifactPanelRoot, useArtifactPanel } from "../src/agent/artifact-panel"
import {
  announceTab,
  closeTab,
  drawnTabs,
  hideTabs,
  NO_TABS,
  type PanelTabs,
  type PanelTarget,
  panelTargetKey,
  retargetTab,
  showTab,
} from "../src/agent/artifact-tabs-state"
import { ArtifactShownContext, useShownKeydown } from "../src/artifacts/view-context"
import { artifactVersion, seedVersion, textFiles } from "./helpers/artifacts"
import { installDom } from "./helpers/dom"

const browser = installDom([
  "localStorage",
  "sessionStorage",
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
  "FocusEvent",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "matchMedia",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

// Radix picks its layout effect when it loads, a no-op without a `document`, and the sheet then
// never mounts. This file or another of the run loads it before the window exists, so it is given
// React's own, and its own back after the file.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))
afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

beforeAll(() => {
  // happy-dom lays nothing out: give the sheet a viewport, so it draws its cells.
  for (const [property, value] of [
    ["clientWidth", 1200],
    ["clientHeight", 800],
  ] as const) {
    Object.defineProperty(browser.HTMLElement.prototype, property, { get: () => value })
  }
})
afterEach(() => {
  browser.happyDOM.setViewport({ width: 1280, height: 800 })
  browser.localStorage.clear()
})

const artifact = (artifactId: string, version?: number): PanelTarget => ({
  type: "artifact",
  artifactId,
  ...(version === undefined ? {} : { version }),
})
const A = artifact("art_a")
const B = artifact("art_b")
const C = artifact("art_c")
const NO_DRAFTS = new Set<string>()

const opened = (...targets: readonly PanelTarget[]): PanelTabs => targets.reduce(showTab, NO_TABS)
const keys = (targets: readonly PanelTarget[]) =>
  targets.map((target) => panelTargetKey(target).replace("artifact:art_", ""))
const shown = (state: PanelTabs) => state.shown?.replace("artifact:art_", "") ?? null

describe("the panel's tabs", () => {
  test("a new one opens beside the reader's, and one open already is shown where it is", () => {
    const three = showTab(showTab(opened(A, B), A), C)
    expect(keys(three.tabs)).toEqual(["a", "c", "b"])
    expect(shown(three)).toBe("c")

    const back = showTab(three, B)
    expect(keys(back.tabs)).toEqual(["a", "c", "b"])
    expect(shown(back)).toBe("b")
    // The same tab asked for again changes nothing, so nothing draws again.
    expect(showTab(back, B)).toBe(back)
  })

  test("an artifact has one tab, whichever version it shows", () => {
    const state = showTab(opened(A, B), artifact("art_a", 1))
    expect(state.tabs).toEqual([artifact("art_a", 1), B])
    // Another version, picked in a tab the reader has left, does not bring them back to it.
    const elsewhere = retargetTab(showTab(state, B), artifact("art_a", 2))
    expect(elsewhere.tabs[0]).toEqual(artifact("art_a", 2))
    expect(shown(elsewhere)).toBe("b")
  })

  test("closing the one on show goes to the next, then to the one before", () => {
    const middle = closeTab(showTab(opened(A, B, C), B), "artifact:art_b")
    expect(shown(middle)).toBe("c")
    expect(shown(closeTab(middle, "artifact:art_c"))).toBe("a")
    expect(closeTab(opened(A), "artifact:art_a")).toEqual(NO_TABS)
    // Another tab closed leaves the reader where they are.
    expect(shown(closeTab(opened(A, B), "artifact:art_a"))).toBe("b")
  })

  test("hiding keeps them, and the next one opens among them", () => {
    const hidden = hideTabs(showTab(opened(A, B, C), B))
    expect(hidden.shown).toBeNull()
    expect(keys(hidden.tabs)).toEqual(["a", "b", "c"])
    expect(keys(showTab(hidden, artifact("art_d")).tabs)).toEqual(["a", "b", "d", "c"])
  })

  test("what the Agent wrote waits at the row's end, unread until it is shown", () => {
    const written = announceTab(opened(A, B), C, true)
    expect(shown(written)).toBe("b")
    expect(keys(written.tabs)).toEqual(["a", "b", "c"])
    expect([...written.unread]).toEqual(["artifact:art_c"])
    expect(showTab(written, C).unread.size).toBe(0)
    // The one the reader is looking at is read as it changes.
    expect(announceTab(written, B, true)).toBe(written)
    // Hidden, the panel marks a tab it has, and gets none the reader did not open.
    const hidden = hideTabs(opened(A, B))
    expect(announceTab(hidden, C, true)).toBe(hidden)
    expect([...announceTab(hidden, A, true).unread]).toEqual(["artifact:art_a"])
  })

  test("the few last read stay drawn, with every one that holds a draft", () => {
    const all = ["a", "b", "c", "d", "e", "f", "g"].map((id) => artifact(`art_${id}`))
    const state = opened(...all)
    expect(keys(drawnTabs(state, NO_DRAFTS))).toEqual(["c", "d", "e", "f", "g"])
    expect(keys(drawnTabs(state, new Set(["artifact:art_a"])))).toEqual([
      "a",
      "c",
      "d",
      "e",
      "f",
      "g",
    ])
  })
})

const SHEET = "art_sh33t00001"
const REPORT = "art_rep0rt0002"
const AT = "2026-10-01T12:00:00.000Z"

/** A thread with a sheet its reader may edit, and a report. */
function seedArtifacts(): QueryClient {
  const cache = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } },
  })
  const listed = []
  for (const [artifactId, kind, title, texts] of [
    [
      SHEET,
      "sheet",
      "Regions",
      {
        "workbook.json": JSON.stringify({ sheets: [{ name: "Regions" }] }),
        "sheets/Regions.csv": "Region,Visits\nNorth,1284\nSouth,1107\n",
      },
    ],
    [REPORT, "document", "Q3 report", { "document.md": "# Q3 report\n\nVisits grew.\n" }],
  ] as const) {
    const author = { type: "user", id: "user-1" } as const
    const record = {
      id: artifactId,
      projectId: "project",
      kind,
      title,
      owner: author,
      latestVersion: 1,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
    }
    listed.push(record)
    cache.setQueryData(getArtifactQueryKey({ path: { artifactId } }), {
      artifact: record,
      versions: [
        {
          version: 1,
          title,
          author,
          createdAt: AT,
          updatedAt: AT,
          revision: 1,
          frozen: kind === "document",
        },
      ],
      access: kind === "sheet" ? "owner" : "view",
    })
    seedVersion(
      cache,
      artifactVersion({
        artifactId,
        title,
        entry: kind === "sheet" ? "workbook.json" : "document.md",
        files: textFiles(texts, artifactId),
        frozen: kind === "document",
        outline:
          kind === "sheet"
            ? { kind, sheets: [], charts: [] }
            : { kind, headings: [{ depth: 1, text: title, slug: "q3-report" }] },
      }),
      texts
    )
  }
  return cache
}

function Conversation() {
  const panel = useArtifactPanel()
  return (
    <>
      <button
        type="button"
        onClick={() => panel?.open({ type: "artifact", artifactId: SHEET, version: 1 })}
      >
        Regions card
      </button>
      <button
        type="button"
        onClick={() => panel?.open({ type: "artifact", artifactId: REPORT, version: 1 })}
      >
        Report card
      </button>
      <button
        type="button"
        onClick={() => panel?.announce({ type: "artifact", artifactId: REPORT, version: 1 })}
      >
        Agent writes the report
      </button>
    </>
  )
}

function renderPanel() {
  return render(
    <QueryClientProvider client={seedArtifacts()}>
      <MemoryRouter>
        <ArtifactPanelRoot scopeKey="thread">
          <Conversation />
        </ArtifactPanelRoot>
      </MemoryRouter>
    </QueryClientProvider>
  )
}
type View = ReturnType<typeof renderPanel>

const press = (element: HTMLElement) => act(async () => void fireEvent.click(element))
const row = (view: View) => within(view.getByRole("tablist", { name: "Open artifacts" }))
const tabNames = (view: View) =>
  row(view)
    .getAllByRole("tab")
    .map((tab) => `${tab.textContent}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`)

/** Types 1300 into North's visits, unsaved. */
async function editNorth(view: View) {
  await press(view.getByRole("button", { name: "Edit" }))
  const cell = view.container.querySelector('[role="grid"] [data-row="1"][data-column="1"]')
  await act(async () => void fireEvent.doubleClick(cell as Element))
  const input = view.container.querySelector<HTMLInputElement>('[role="grid"] input')
  if (!input) throw new Error("Expected the cell's input.")
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      "1300"
    )
    fireEvent.keyUp(input, { key: "0" })
  })
  await act(async () => void fireEvent.keyDown(input, { key: "Enter" }))
}

describe("the artifact panel", () => {
  test("keeps an unsaved edit while its reader is on another tab, and asks before closing it", async () => {
    // Removal proof: draw only the tab on show (`drawnTabs` returning just `state.shown`'s); back
    // on the sheet, North's 1300 is 1,284 again and Save is gone.
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await editNorth(view)

    await press(view.getByText("Report card"))
    expect(tabNames(view)).toEqual(["Regions, Unsaved changes", "Q3 report*"])
    await press(row(view).getByRole("tab", { name: /^Regions/ }))
    const cell = view.container.querySelector('[role="grid"] [data-row="1"][data-column="1"]')
    expect(cell?.textContent).toContain("1300")
    expect(view.getByRole("button", { name: "Save" })).toBeTruthy()

    // Closed from the other tab, it comes back to ask, over the edit itself.
    await press(row(view).getByRole("tab", { name: "Q3 report" }))
    await press(view.getByRole("button", { name: "Close Regions" }))
    const ask = view.getByRole("alertdialog")
    // The page behind the question is out of reach, its tabs too.
    const behind = view.container.querySelector('[data-tab][data-shown="true"]')
    expect(behind?.textContent).toBe("Regions, Unsaved changes")
    await press(within(ask).getByRole("button", { name: "Discard" }))
    await waitFor(() => expect(tabNames(view)).toEqual(["Q3 report*"]))
    view.unmount()
  })

  test("leaves its reader where they are when the Agent writes something else", async () => {
    // Removal proof: return `showTab(state, target)` from `announceTab`; the report then takes the
    // sheet's place.
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await press(view.getByText("Agent writes the report"))
    expect(tabNames(view)).toEqual(["Regions*", "Q3 report, Updated"])

    await press(row(view).getByRole("tab", { name: /^Q3 report/ }))
    expect(tabNames(view)).toEqual(["Regions", "Q3 report*"])
    view.unmount()
  })

  test("keeps several tabs once closed, and lets go of the last one", async () => {
    // Removal proof: have the header's Close call `hide`; the sheet, closed on its own, is back
    // beside the report.
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await press(view.getByText("Report card"))
    await press(view.getByRole("button", { name: "Close" }))
    await press(view.getByText("Regions card"))
    expect(tabNames(view)).toEqual(["Regions*", "Q3 report"])

    await press(view.getByRole("button", { name: "Close Q3 report" }))
    await press(view.getByRole("button", { name: "Close" }))
    await press(view.getByText("Report card"))
    expect(tabNames(view)).toEqual(["Q3 report*"])
    view.unmount()
  })

  test("asks before its close drops an unsaved edit with the last tab", async () => {
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await editNorth(view)
    await press(view.getByRole("button", { name: "Close" }))
    await press(within(view.getByRole("alertdialog")).getByRole("button", { name: "Discard" }))
    await waitFor(() => expect(view.queryByRole("tablist") === null).toBe(true))
    view.unmount()
  })

  test("moves between tabs with the arrows, and closes one with Delete", async () => {
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await press(view.getByText("Report card"))
    const key = (name: string) =>
      act(
        async () =>
          void fireEvent.keyDown(row(view).getByRole("tab", { selected: true }), { key: name })
      )
    await key("ArrowRight")
    expect(tabNames(view)).toEqual(["Regions*", "Q3 report"])
    await key("Delete")
    expect(tabNames(view)).toEqual(["Q3 report*"])
    view.unmount()
  })

  test("gives the keyboard back to what is in a tab clicked back to, or left on show by a close", async () => {
    // Removal proof: drop the effect in `PanelTabContent` that restores focus; it then stays on
    // the page, and a Delete meant for a cell reaches nothing, or the row of tabs when the click's
    // `letGoOfFocus` goes too. Have `drop` always focus the next tab and the close's half fails.
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    const grid = view.getByRole("grid")
    act(() => grid.focus())
    await press(view.getByText("Report card"))

    // A press focuses the tab before its click, as a browser does.
    const regions = row(view).getByRole("tab", { name: "Regions" })
    act(() => regions.focus())
    await act(async () => void fireEvent.click(regions, { detail: 1 }))
    expect(document.activeElement === grid).toBe(true)

    await press(row(view).getByRole("tab", { name: "Q3 report" }))
    const close = view.getByRole("button", { name: "Close Q3 report" })
    act(() => close.focus())
    await act(async () => {
      fireEvent.pointerDown(close)
      fireEvent.click(close, { detail: 1 })
    })
    expect(tabNames(view)).toEqual(["Regions*"])
    expect(document.activeElement === grid).toBe(true)
    view.unmount()
  })

  test("switches from its title on a phone, where there is no row of tabs", async () => {
    browser.happyDOM.setViewport({ width: 390, height: 844 })
    const view = renderPanel()
    await press(view.getByText("Regions card"))
    await press(view.getByText("Report card"))
    expect(view.queryByRole("tablist", { name: "Open artifacts" })).toBeNull()

    await press(view.getByRole("button", { name: /^Q3 report/ }))
    const sheet = view.getAllByRole("dialog").at(-1) as HTMLElement
    await press(within(sheet).getByRole("button", { name: "Regions" }))
    await waitFor(() => expect(view.getByRole("button", { name: /^Regions/ })).toBeTruthy())
    view.unmount()
  })

  test("fills a phone's screen, and goes back to the conversation from its arrow", async () => {
    // Removal proof: drop `data-fullscreen` from the panel's dialog; touch.css then draws it as a
    // sheet, inset from the screen's edges.
    browser.happyDOM.setViewport({ width: 390, height: 844 })
    const view = renderPanel()
    await press(view.getByText("Report card"))
    const dialog = view.getByRole("dialog")
    expect(dialog.hasAttribute("data-fullscreen")).toBe(true)
    // On the arrow, focus would open its tooltip over the artifact.
    expect(document.activeElement === dialog).toBe(true)
    expect(view.queryByRole("button", { name: "Close" }) === null).toBe(true)

    await press(view.getByRole("button", { name: "Back" }))
    await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true))
    expect(view.getByText("Report card")).toBeTruthy()
    view.unmount()
  })
})

test("a tab the reader left hears no keys pressed on the page", () => {
  // Removal proof: listen without `useArtifactShown()` in `useShownKeydown`; the hidden one hears
  // both presses.
  const heard: string[] = []
  function Keys() {
    useShownKeydown((event) => heard.push(event.key))
    return null
  }
  const ui = (shown: boolean) => (
    <ArtifactShownContext.Provider value={shown}>
      <Keys />
    </ArtifactShownContext.Provider>
  )
  const view = render(ui(false))
  fireEvent.keyDown(window, { key: "a" })
  view.rerender(ui(true))
  fireEvent.keyDown(window, { key: "b" })
  expect(heard).toEqual(["b"])
  view.unmount()
})
