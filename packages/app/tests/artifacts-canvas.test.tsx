import { afterAll, afterEach, describe, expect, jest, test } from "bun:test"
import type { GetArtifactVersionResponse } from "@sixb/client"
import { getArtifactVersionQueryKey } from "@sixb/client/hooks"
import {
  BOARD_PREVIEW_WAIT_MS,
  type Canvas,
  type CanvasArrow,
  type CanvasBoard,
  FRAME_PROTOCOL,
  parseCanvas,
} from "@sixb/core/artifacts"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, renderHook } from "@testing-library/react"
import { ReactFlowProvider } from "@xyflow/react"
import { AppWindow } from "lucide-react"
import { useState } from "react"
import { EditSessionProvider } from "../src/artifacts/edit-session"
import { frameLinkKey } from "../src/artifacts/frame"
import { type CanvasAddress, useCanvasAddress } from "../src/artifacts/renderers/canvas/address"
import {
  ItemTile,
  LiveBoard,
  liveBoards,
  LiveBoardsProvider,
  MAX_LIVE_BOARDS,
} from "../src/artifacts/renderers/canvas/board"
import { BoardFocus, followedArrow } from "../src/artifacts/renderers/canvas/focus"
import { type BoardGestures, glideView } from "../src/artifacts/renderers/canvas/gestures"
import { FAR_BELOW_ZOOM, zoomMarks, zoomOf } from "../src/artifacts/renderers/canvas/items"
import { approximateBox, canvasExtent, canvasGraph } from "../src/artifacts/renderers/canvas/layout"
import type { PageSize } from "../src/artifacts/renderers/canvas/page-size"
import {
  boardPreviewSize,
  boardPreviewsQuery,
  boardPreviewUrl,
  nextPreviewCheck,
} from "../src/artifacts/renderers/canvas/previews"
import { useShownSize } from "../src/artifacts/renderers/canvas/shown-size"
import { CanvasThumbnail } from "../src/artifacts/renderers/canvas/thumbnail"
import { installDom } from "./helpers/dom"

// React Flow measures its view and its items by their offset size, which happy-dom leaves at 0:
// here the view is 1600 by 1000, and an item the size its style sets.
const VIEW = { width: 1600, height: 1000 }

function sizeOf(element: Element): { width: number; height: number } {
  if (element.classList.contains("react-flow__renderer")) return VIEW
  const style = (element as HTMLElement).style
  return {
    width: Number.parseFloat(style.width) || 0,
    height: Number.parseFloat(style.height) || 0,
  }
}

interface ResizeEntry {
  readonly target: Element
  readonly contentRect: { readonly width: number; readonly height: number }
}

/**
 * Reports the elements it observes once, together, as a browser does after a layout: React Flow
 * measures the items then, and fits the view to them.
 */
class ReportingResizeObserver {
  readonly #report: (entries: ResizeEntry[]) => void
  #pending: Element[] = []

  constructor(report: (entries: ResizeEntry[]) => void) {
    this.#report = report
  }

  observe(target: Element) {
    this.#pending.push(target)
    if (this.#pending.length > 1) return

    queueMicrotask(() => {
      const targets = this.#pending
      this.#pending = []
      this.#report(targets.map((element) => ({ target: element, contentRect: sizeOf(element) })))
    })
  }

  unobserve() {}

  disconnect() {}
}

const browser = installDom(
  [
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "Event",
    "MessageEvent",
    "MouseEvent",
    "PointerEvent",
    "EventTarget",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "matchMedia",
    "DOMMatrixReadOnly",
  ],
  { values: { ResizeObserver: ReportingResizeObserver } }
)

for (const [axis, side] of [
  ["offsetWidth", "width"],
  ["offsetHeight", "height"],
] as const) {
  Object.defineProperty(browser.HTMLElement.prototype, axis, {
    configurable: true,
    get(this: HTMLElement) {
      return sizeOf(this)[side]
    },
  })
}

// An opened board fits the room it is given, which happy-dom lays out at nothing: 1200 by 700.
const ROOM = { width: 1200, height: 700 }
for (const [axis, side] of [
  ["clientWidth", "width"],
  ["clientHeight", "height"],
] as const) {
  Object.defineProperty(browser.HTMLElement.prototype, axis, {
    configurable: true,
    get() {
      return ROOM[side]
    },
  })
}

function canvasOf(value: unknown): Canvas {
  const parsed = parseCanvas(JSON.stringify(value))
  if (!("canvas" in parsed)) throw new Error(parsed.error)
  return parsed.canvas
}

const board = (id: string, x = 0) => ({
  id,
  type: "board",
  file: `boards/${id}.html`,
  x,
  y: 0,
  w: 390,
  h: 400,
})

const CANVAS = canvasOf({
  items: [
    { id: "flow", type: "section", x: -40, y: -80, w: 1000, h: 600, title: "Flow" },
    {
      id: "home",
      type: "board",
      file: "boards/home.html",
      x: 0,
      y: 0,
      w: 390,
      h: 400,
      title: "Home",
    },
    { id: "pay", type: "board", file: "boards/pay.html", x: 520, y: 0, w: 390, h: 400 },
    { id: "next", type: "arrow", from: "home", to: "pay", label: "Continue" },
    { id: "ask", type: "note", x: 0, y: 560, w: 260, text: "Annual first?" },
    { id: "title", type: "text", x: 0, y: -200, text: "Checkout", size: "xl" },
    { id: "paid", type: "shape", shape: "diamond", x: 1100, y: 100, w: 160, h: 120, text: "Paid?" },
    {
      id: "chart",
      type: "embed",
      src: "artifact:art_k3m9q2x7tp#chart=revenue",
      x: 1100,
      y: 300,
      w: 320,
      h: 200,
    },
    { id: "hint", type: "arrow", from: { x: 1180, y: 600 }, to: "paid", dashed: true },
  ],
})

describe("a canvas's layout", () => {
  test("puts each item at its place and size, sections behind, arrows between what they join", () => {
    const { nodes, edges } = canvasGraph(CANVAS)
    const node = (id: string) => nodes.find((entry) => entry.id === id)
    expect(node("home")).toMatchObject({
      type: "board",
      position: { x: 0, y: 0 },
      width: 390,
      height: 400,
      focusable: true,
    })
    // Sections draw behind everything; the rest in the order the canvas lists them.
    expect(node("flow")?.zIndex).toBe(-1)
    expect(node("pay")?.zIndex).toBeLessThan(node("ask")?.zIndex ?? 0)
    // A note without a height, and a text, are measured once drawn.
    expect(node("ask")).not.toHaveProperty("height")
    expect(node("title")).not.toHaveProperty("width")
    expect(node("ask")?.focusable).toBe(false)
    expect(edges).toEqual([
      expect.objectContaining({
        id: "next",
        source: "home",
        target: "pay",
        data: { label: "Continue", dashed: false },
      }),
      expect.objectContaining({
        id: "hint",
        source: "hint:from",
        target: "paid",
        data: { dashed: true },
      }),
    ])
    // An arrow's end at a bare point is an invisible node there.
    expect(node("hint:from")).toMatchObject({ type: "point", position: { x: 1180, y: 600 } })
    // Arrows draw over every item, so one to a point on a board shows on it. Reproduce by
    // dropping the edges' zIndex: React Flow draws them under the nodes.
    const top = Math.max(...nodes.map((entry) => entry.zIndex ?? 0))
    for (const edge of edges) expect(edge.zIndex ?? 0).toBeGreaterThan(top)
  })

  test("measures everything it holds", () => {
    expect(canvasExtent(CANVAS)).toMatchObject({ x: -40, y: expect.any(Number), width: 1460 })
  })

  // Regression proof: count a note as square again and the first note runs 160 pixels into the
  // one under it, as a card drew a plan's rows of notes on top of each other.
  test("counts a note as tall as its words, for a picture drawn before anything is measured", () => {
    const note = (text: string) =>
      approximateBox({ id: "n", type: "note", x: 0, y: 0, w: 300, text })?.height ?? 0

    expect(note("Walk the halls")).toBe(112)
    expect(note("Owen wants a call, not a text, for any alarm after 22:00")).toBeLessThan(140)
    expect(note("One\nTwo\nThree\nFour\nFive")).toBeGreaterThan(note("One"))
  })
})

describe("a canvas's card", () => {
  test("draws its items small, sections as their headings, with the arrows between them", () => {
    const view = render(<CanvasThumbnail canvas={CANVAS} />)
    const svg = view.container.querySelector("svg")
    const extent = canvasExtent(CANVAS)
    const margin = Math.max(extent.width, extent.height) / 20
    expect(svg?.getAttribute("viewBox")).toBe(
      `${extent.x - margin} ${extent.y - margin} ${extent.width + margin * 2} ${extent.height + margin * 2}`
    )
    // Section, two boards, note, text, shape, embed: seven shapes; then two arrows as lines.
    expect(svg?.querySelectorAll("rect")).toHaveLength(7)
    expect(svg?.querySelectorAll("line")).toHaveLength(2)
    // The section is its heading, a line at its top left, not the 1000-pixel region it names.
    const heading = svg?.querySelector("rect")
    expect(heading?.getAttribute("x")).toBe("-40")
    expect(Number(heading?.getAttribute("width"))).toBeLessThan(100)
    view.unmount()
  })
})

describe("a canvas's card, with its boards' pictures", () => {
  // Guard proof: draw every board as its shape in thumbnail.tsx; the card shows Home as an empty
  // box though its picture is ready.
  test("draws each board whose picture is ready as its small picture, the others as their shapes", async () => {
    const { CardPreview } = await import("../src/artifacts/card-preview")
    const { artifactFileSource } = await import("../src/artifacts/file-source")
    const file = {
      blobId: "blob_canvas",
      digest: `sha256:${"0".repeat(64)}` as const,
      sizeBytes: 10,
      mediaType: "application/json",
    }
    const version = {
      artifactId: "art_c4nv4s0000",
      version: 2,
      title: "Checkout",
      entry: "canvas.json",
      files: [{ path: "canvas.json", file }],
      outline: { kind: "canvas", items: [] },
      references: [],
      author: { type: "user", id: "user-1" },
      createdAt: "2026-10-18T12:00:00.000Z",
      boardPreviews: { home: "ready", pay: "pending" },
    } as never

    const queries = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } },
    })
    const source = artifactFileSource({
      artifactId: "art_c4nv4s0000",
      version: 2,
      path: "canvas.json",
      fileRef: file,
    })
    queries.setQueryData([...source.queryKey, "text"], JSON.stringify(CANVAS))

    const view = render(
      <QueryClientProvider client={queries}>
        <CardPreview version={version} kind="canvas" loading={false} />
      </QueryClientProvider>
    )

    const images = [...view.container.querySelectorAll("svg image")]
    expect(images.map((image) => image.getAttribute("href"))).toEqual([
      expect.stringContaining(
        "/api/artifacts/art_c4nv4s0000/versions/2/boards/home/preview?theme=light&size=small"
      ),
    ])
    view.unmount()
  })

  test("draws what the boards lie on in the app's colors, and only the boards in the canvas's theme", async () => {
    // Reproduce by putting the canvas's theme on the whole card, as for a document: a canvas that
    // pins dark previews on a dark card in a light app, and opens on the app's light canvas.
    const { CardPreview } = await import("../src/artifacts/card-preview")
    const { artifactFileSource } = await import("../src/artifacts/file-source")
    const fileOf = (blobId: string) => ({
      blobId,
      digest: `sha256:${"0".repeat(64)}` as const,
      sizeBytes: 10,
      mediaType: "application/json",
    })
    const files = [
      { path: "canvas.json", file: fileOf("blob_canvas") },
      { path: "theme.json", file: fileOf("blob_theme") },
    ]
    const version = {
      artifactId: "art_c4nv4s0000",
      version: 2,
      title: "Checkout",
      entry: "canvas.json",
      files,
      outline: { kind: "canvas", items: [] },
      references: [],
      author: { type: "user", id: "user-1" },
      createdAt: "2026-10-18T12:00:00.000Z",
      boardPreviews: { home: "ready", pay: "pending" },
    } as never

    const queries = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } },
    })
    const texts = { "canvas.json": JSON.stringify(CANVAS), "theme.json": '{ "mode": "dark" }' }
    for (const { path, file } of files) {
      const source = artifactFileSource({
        artifactId: "art_c4nv4s0000",
        version: 2,
        path,
        fileRef: file,
      })
      queries.setQueryData([...source.queryKey, "text"], texts[path as keyof typeof texts])
    }

    const view = render(
      <QueryClientProvider client={queries}>
        <CardPreview version={version} kind="canvas" loading={false} />
      </QueryClientProvider>
    )

    // Home, pictured, then Pay and the embed, their shapes, are all the theme reaches: nothing
    // around them.
    const themed = [...view.container.querySelectorAll(".dark")]
    expect(themed.map((element) => element.tagName.toLowerCase())).toEqual(["g", "rect", "rect"])
    expect(themed[0]?.querySelector("image")?.getAttribute("href")).toContain("theme=dark")
    view.unmount()
  })

  // Guard proof: picture every board whatever their number; a card of a hundred boards fetches a
  // hundred pictures for a box 124 pixels tall.
  test("draws a canvas of many boards as their shapes: each is a few pixels on a card", () => {
    const many: Canvas = {
      items: Array.from({ length: 25 }, (_, index) => ({
        id: `b${index}`,
        type: "board" as const,
        file: `boards/b${index}.html`,
        x: index * 400,
        y: 0,
        w: 390,
        h: 844,
      })),
    }
    const pictures = new Map(many.items.map((item) => [item.id, `${item.id}.webp`]))

    const view = render(<CanvasThumbnail canvas={many} pictures={pictures} />)
    expect(view.container.querySelectorAll("svg image")).toHaveLength(0)
    view.rerender(<CanvasThumbnail canvas={{ items: many.items.slice(1) }} pictures={pictures} />)
    expect(view.container.querySelectorAll("svg image")).toHaveLength(24)
    view.unmount()
  })
})

describe("a canvas's board", () => {
  async function mount(
    mode: "light" | "dark",
    canvas: Canvas = CANVAS,
    seed: (cache: QueryClient) => void = () => {}
  ) {
    // Imported here, as the viewer loads it: the board's module brings React Flow.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    seed(cache)
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(
        <QueryClientProvider client={cache}>
          <CanvasBoard canvas={canvas} title="Checkout" mode={mode} />
        </QueryClientProvider>
      )
    })
    if (!view) throw new Error("The board did not render.")
    return view
  }

  test("draws each item as what it is", async () => {
    const view = await mount("light")
    const node = (id: string) => view.container.querySelector(`.react-flow__node[data-id="${id}"]`)
    expect(node("flow")?.textContent).toBe("Flow")
    expect(node("home")?.textContent).toContain("Home")
    // A board without a title is named by its id; until its page runs, it is a bare outline.
    expect(node("pay")?.textContent).toBe("pay")
    expect(node("ask")?.textContent).toBe("Annual first?")
    expect(node("title")?.textContent).toBe("Checkout")
    expect(node("paid")?.querySelector("polygon")).not.toBeNull()
    // The chart it embeds can't be read here: the item says so in place.
    expect(node("chart")?.textContent).toContain("Unavailable")
    // A board takes focus from the keyboard; a note is read where it lies.
    expect(node("home")?.getAttribute("tabindex")).toBe("0")
    expect(node("ask")?.getAttribute("tabindex")).toBeNull()
    expect(view.getByRole("region").getAttribute("aria-label")).toBe("Canvas Checkout")
    view.unmount()
  })

  test("draws a change of the canvas, read, once", async () => {
    // Reproduce by bringing the drawn nodes up to date in an effect in useBoardEditing: each
    // change of the canvas draws the board twice, the second time for nodes nobody edits.
    const { useBoardEditing } = await import("../src/artifacts/renderers/canvas/edit-mode")
    let draws = 0
    const view = renderHook(
      ({ canvas }: { readonly canvas: Canvas }) => {
        draws += 1
        return useBoardEditing(canvas, undefined, undefined)
      },
      { initialProps: { canvas: CANVAS }, wrapper: ReactFlowProvider }
    )
    const moved = {
      items: CANVAS.items.map((entry) => (entry.id === "ask" ? { ...entry, x: 640 } : entry)),
    }
    draws = 0
    await act(async () => {
      view.rerender({ canvas: moved })
    })
    expect(draws).toBe(1)
    expect(view.result.current.nodes.find((node) => node.id === "ask")?.position.x).toBe(640)
    view.unmount()
  })

  test("hands React Flow, read, only what a change of the canvas changed", async () => {
    // Reproduce by returning the graph's lists as they are from useReadGraph: each change of the
    // canvas hands React Flow new arrows, which it takes in again, and a moved note without the
    // size React Flow measured, which it measures again in a commit that redraws every arrow.
    const { useBoardEditing } = await import("../src/artifacts/renderers/canvas/edit-mode")
    const { useStoreApi } = await import("@xyflow/react")
    const view = renderHook(
      ({ canvas }: { readonly canvas: Canvas }) => ({
        board: useBoardEditing(canvas, undefined, undefined),
        store: useStoreApi(),
      }),
      { initialProps: { canvas: CANVAS }, wrapper: ReactFlowProvider }
    )
    const before = view.result.current.board
    const ask = before.nodes.find((node) => node.id === "ask")
    if (!ask) throw new Error("Expected the note's node.")
    // What React Flow measured of the note as it drew it.
    view.result.current.store.getState().nodeLookup.set("ask", {
      ...ask,
      measured: { width: 260, height: 88 },
      internals: { positionAbsolute: ask.position, z: 0, userNode: ask },
    })

    await act(async () => {
      view.rerender({
        canvas: {
          items: CANVAS.items.map((entry) => (entry.id === "ask" ? { ...entry, x: 640 } : entry)),
        },
      })
    })
    const after = view.result.current.board
    expect(after.edges).toBe(before.edges)
    expect(after.nodes.find((node) => node.id === "home")).toBe(
      before.nodes.find((node) => node.id === "home")
    )
    expect(after.nodes.find((node) => node.id === "ask")).toMatchObject({
      position: { x: 640 },
      measured: { width: 260, height: 88 },
    })
    view.unmount()
  })

  test("draws an xxl title at 120 pixels, bold, over full-size boards", async () => {
    // Reproduce by drawing xxl at xl's 44 pixels: a canvas of seven 1280-wide boards opens near
    // 15%, where its title is 6 pixels tall.
    const titled = canvasOf({
      items: [
        { id: "storyboard", type: "text", x: 0, y: -240, text: "Launch film", size: "xxl" },
        { id: "shot", type: "board", file: "boards/shot.html", x: 0, y: 0, w: 1280, h: 720 },
      ],
    })
    const view = await mount("light", titled)
    const title = view.container.querySelector<HTMLElement>(
      '.react-flow__node[data-id="storyboard"] > div'
    )

    expect(title?.style.fontSize).toBe("120px")
    expect(title?.className).toContain("font-bold")
    view.unmount()
  })

  test("shows another artifact at the item's size, and says so where the reader can't open it", async () => {
    const plan = "art_p4gep4n000"
    const canvas = canvasOf({
      items: [
        {
          id: "plan",
          type: "embed",
          src: `artifact:${plan}`,
          x: 0,
          y: 0,
          w: 480,
          h: 300,
          title: "Plan",
        },
        {
          id: "gone",
          type: "embed",
          src: "artifact:art_g0neg0ne00#chart=x",
          x: 600,
          y: 0,
          w: 480,
          h: 300,
        },
      ],
    })
    const view = await mount("light", canvas, (cache) =>
      cache.setQueryData(
        getArtifactVersionQueryKey({ path: { artifactId: plan, version: "latest" } }),
        {
          artifactId: plan,
          version: 2,
          title: "Q4 crew capacity planner",
          entry: "index.html",
          files: [],
          outline: { kind: "page", title: "Q4 crew capacity planner" },
          references: [],
          author: { type: "user", id: "user-1" },
          createdAt: "2026-10-18T12:00:00.000Z",
        }
      )
    )
    const node = (id: string) =>
      view.container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)
    // Reproduce by drawing embeds as tiles: neither shows the artifact or the notice. A page
    // runs live, filling the item.
    expect(node("plan")?.querySelector("[data-sixb-page-embed]")).not.toBeNull()
    expect(node("plan")?.style.width).toBe("480px")
    expect(node("gone")?.textContent).toContain("It may have been deleted.")
    view.unmount()
  })

  test("shows another artifact once the view shows it large enough, as a board runs", async () => {
    // Fitted to a shape far away, the embed is under half its size: it is its tile. Reproduce by
    // drawing every embed live, or by working out what runs before the view is fitted: either
    // way the page runs at under a quarter of its size, the second because it ran at 100% first.
    const canvas = canvasOf({
      items: [
        { id: "plan", type: "embed", src: "artifact:art_p4gep4n000", x: 0, y: 0, w: 480, h: 300 },
        { id: "far", type: "shape", shape: "rect", x: 6000, y: 0, w: 240, h: 120 },
      ],
    })
    const view = await mount("light", canvas)
    const plan = view.container.querySelector(`.react-flow__node[data-id="plan"]`)
    expect(plan?.querySelector(".lucide-link2")).not.toBeNull()
    expect(plan?.textContent).not.toContain("Unavailable")
    view.unmount()
  })

  test("draws in the mode it is given, not React Flow's light default", async () => {
    // The app's light tokens answer to `.light`: a board left at React Flow's default draws
    // light in dark mode. Reproduce by dropping colorMode from the board.
    const view = await mount("dark")
    const flow = view.container.querySelector(".react-flow")
    expect(flow?.classList.contains("dark")).toBe(true)
    expect(flow?.classList.contains("light")).toBe(false)
    view.unmount()
  })

  test("pans wherever it is pressed with the hand, picked by its button or H, and selects with V", async () => {
    // Reproduce by dropping data-hand from the board's root: the pages running on it go on taking
    // the presses the hand pans with.
    const view = await mount("light")
    const canvas = view.getByRole("region")
    const button = (name: string) => view.getByRole("button", { name })
    expect(button("Select").getAttribute("aria-pressed")).toBe("true")
    expect(canvas.hasAttribute("data-hand")).toBe(false)
    // A reader adds nothing: only Select and Hand.
    expect(view.queryByRole("button", { name: "Add a note" })).toBeNull()

    await act(async () => {
      fireEvent.click(button("Hand"))
    })
    expect(button("Hand").getAttribute("aria-pressed")).toBe("true")
    expect(canvas.hasAttribute("data-hand")).toBe(true)

    await act(async () => {
      fireEvent.pointerEnter(canvas)
      fireEvent.keyDown(document.body, { key: "v" })
    })
    expect(button("Select").getAttribute("aria-pressed")).toBe("true")
    expect(canvas.hasAttribute("data-hand")).toBe(false)

    await act(async () => {
      fireEvent.keyDown(document.body, { key: "h" })
    })
    expect(canvas.hasAttribute("data-hand")).toBe(true)
    view.unmount()
  })
})

describe("live boards", () => {
  const row = Array.from({ length: 8 }, (_, index) => ({
    id: `b${index}`,
    x: index * 500,
    y: 0,
    w: 390,
    h: 844,
  }))
  const view = (panX: number, zoom: number) => ({
    transform: [panX, 0, zoom] as const,
    width: 1600,
    height: 1000,
  })

  test("start a board with a picture only once it shows at half its size", () => {
    // Its picture shows as much as its page smaller than that: a laptop's board, 1280 wide, waits
    // for 50% when it has one, and starts at 30%, 384 wide, when it has none. Reproduce by
    // dropping `pictured` from liveBoards' rule: the pictured board runs at 30%.
    const laptop = { id: "laptop", x: 0, y: 0, w: 1280, h: 800 }
    const pictured = { ...laptop, pictured: true }
    expect(liveBoards([laptop], view(0, 0.3)).size).toBe(1)
    expect(liveBoards([pictured], view(0, 0.3)).size).toBe(0)
    expect(liveBoards([pictured], view(0, 0.5)).size).toBe(1)
  })

  test("start a board once it shows at half its size, or 360 pixels wide", () => {
    // A phone screen, 390 wide, starts at 50%; a laptop's, 1280 wide, once it is 360 pixels
    // wide, at 28%. Smaller, a page's text can't be read, and its tile shows as much. Reproduce
    // by starting boards at a fixed width, as 48 pixels once did: both run at 20%.
    const phone = { id: "phone", x: 0, y: 0, w: 390, h: 844 }
    const laptop = { id: "laptop", x: 0, y: 0, w: 1280, h: 800 }
    expect(liveBoards([phone], view(0, 0.5)).size).toBe(1)
    expect(liveBoards([phone], view(0, 0.45)).size).toBe(0)
    expect(liveBoards([laptop], view(0, 0.3)).size).toBe(1)
    expect(liveBoards([laptop], view(0, 0.2)).size).toBe(0)
  })

  test("run the boards on screen, and keep running those that are as the view zooms out", () => {
    // At 100% from the origin, boards 0 to 3 are on screen; board 4 starts past the right edge.
    const near = liveBoards(row, view(0, 1))
    expect([...near].sort()).toEqual(["b0", "b1", "b2", "b3"])
    // Panned along, the ones that left the screen stop and the ones that came on start.
    expect([...liveBoards(row, view(-2000, 1))].sort()).toEqual(["b4", "b5", "b6", "b7"])
    // At 10%, a board is 39 pixels wide on screen: none starts there, but those running keep
    // running, so zooming out never reloads a page. Reproduce by dropping the running set.
    expect(liveBoards(row, view(0, 0.1)).size).toBe(0)
    expect([...liveBoards(row, view(0, 0.1), near)].sort()).toEqual(["b0", "b1", "b2", "b3"])
  })

  test("run at most eight, those nearest the middle of the view", () => {
    // Twenty boards in four rows of five, all on screen at 50%: eight run, the corners don't.
    const grid = Array.from({ length: 20 }, (_, index) => ({
      id: `g${index}`,
      x: (index % 5) * 420,
      y: Math.floor(index / 5) * 560,
      w: 390,
      h: 520,
    }))
    const view = { transform: [40, 20, 0.5] as const, width: 1000, height: 1000 }
    const live = liveBoards(grid, view)
    expect(live.size).toBe(MAX_LIVE_BOARDS)
    expect(MAX_LIVE_BOARDS).toBe(8)
    for (const corner of ["g0", "g4", "g15", "g19"]) expect(live.has(corner)).toBe(false)
    expect(live.has("g7")).toBe(true)
    // A corner already running keeps its place over a board nearer the middle.
    expect(liveBoards(grid, view, new Set(["g0"]))).toContain("g0")
  })
})

describe("board previews", () => {
  /** An `Image` whose pictures decode when the test says, which happy-dom has none of. */
  function decodedImages() {
    const decoding: { src: string; done: () => void; fail: () => void }[] = []
    const Image = class {
      src = ""
      decode() {
        return new Promise<void>((resolve, reject) => {
          decoding.push({ src: this.src, done: resolve, fail: reject })
        })
      }
    }
    const previous = Object.getOwnPropertyDescriptor(globalThis, "Image")
    Object.defineProperty(globalThis, "Image", { configurable: true, value: Image })

    const restore = () => {
      if (previous) Object.defineProperty(globalThis, "Image", previous)
      else Reflect.deleteProperty(globalThis, "Image")
    }
    return { decoding, restore }
  }

  const version = (boardPreviews?: Record<string, "ready" | "pending" | "none">) =>
    ({
      artifactId: "art_0nb0ard1ng",
      version: 3,
      revision: 8,
      frozen: false,
      title: "Onboarding",
      entry: "canvas.json",
      files: [],
      outline: { kind: "canvas", items: [] },
      references: [],
      author: { type: "user", id: "user-1" },
      createdAt: "2026-10-18T12:00:00.000Z",
      updatedAt: "2026-10-18T12:00:00.000Z",
      ...(boardPreviews ? { boardPreviews } : {}),
    }) as unknown as GetArtifactVersionResponse

  async function mount(previewed: GetArtifactVersionResponse, mode: "light" | "dark") {
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(
        <QueryClientProvider client={cache}>
          <CanvasBoard canvas={CANVAS} version={previewed} title="Checkout" mode={mode} />
        </QueryClientProvider>
      )
    })
    if (!view) throw new Error("The board did not render.")
    return view
  }

  test("show a board's picture in the reader's mode once it is ready, its outline until then", async () => {
    // Reproduce by drawing every tile as its outline: no picture shows.
    const view = await mount(version({ home: "ready", pay: "pending" }), "dark")
    const node = (id: string) =>
      view.container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)

    // Drawn 370 pixels wide, it shows the small picture. Reproduce by asking for the full one
    // whatever the board's size: a canvas fitted to a hundred boards decodes a hundred screens.
    const picture = node("home")?.querySelector("img")
    expect(picture?.getAttribute("src")).toEndWith(
      "/api/artifacts/art_0nb0ard1ng/versions/3/boards/home/preview?theme=dark&size=small&revision=8"
    )
    // At its width from its top. Reproduce with object-cover: a board taller than its picture,
    // which stops 4000 pixels down, shows it zoomed in and cut at its sides.
    expect(picture?.className).toContain("object-contain")
    expect(picture?.className).toContain("object-top")
    // While it is rendered, the outline says it is on its way.
    expect(node("pay")?.querySelector("img")).toBeNull()
    expect(node("pay")?.querySelector('[aria-busy="true"]')).not.toBeNull()
    view.unmount()

    // A version without previews, or past their wait, shows outlines at rest.
    const bare = await mount(version({ home: "none", pay: "none" }), "light")
    expect(bare.container.querySelector(".react-flow__node img")).toBeNull()
    expect(bare.container.querySelector('[aria-busy="true"]')).toBeNull()
    bare.unmount()
  })

  test("keep a changed board's last picture while its new one is rendered", async () => {
    // Reproduce by dropping the shown picture when the next one is not ready: the board turns
    // into its outline as soon as it changes, and stays blank until the worker renders it.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    const board = (previewed: GetArtifactVersionResponse) => (
      <QueryClientProvider client={cache}>
        <CanvasBoard canvas={CANVAS} version={previewed} title="Checkout" mode="light" />
      </QueryClientProvider>
    )
    const { restore } = decodedImages()
    try {
      let view: ReturnType<typeof render> | undefined
      await act(async () => {
        view = render(board(version({ home: "ready", pay: "ready" })))
      })
      if (!view) throw new Error("The board did not render.")
      const home = () =>
        view?.container.querySelector<HTMLElement>('.react-flow__node[data-id="home"] img')

      // Version 4 changed Home: its picture is on its way, and the last one stays, breathing.
      await act(async () => {
        view?.rerender(board({ ...version({ home: "pending", pay: "ready" }), version: 4 }))
      })
      expect(home()?.getAttribute("src")).toContain("/versions/3/boards/home/preview")
      expect(home()?.getAttribute("aria-busy")).toBe("true")

      // Version 5 changed it again, and no picture will come: the outline, at rest.
      await act(async () => {
        view?.rerender(board({ ...version({ home: "none", pay: "ready" }), version: 5 }))
      })
      expect(home()).toBeNull()
      view.unmount()
    } finally {
      restore()
    }
  })

  test("keep the picture under a board's frame as it starts, so it never flashes blank", async () => {
    // The frame fades in over the picture once its page is ready. Reproduce by giving the frame
    // the tile as its fallback again: the picture is drawn anew as the board starts.
    const previewed = version({ home: "ready" })
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    cache.setQueryData(frameLinkKey(previewed), {
      path: "/api/artifact-frames/token/",
      expiresAt: "2026-10-18T13:00:00.000Z",
    })
    let running = false
    const listeners = new Set<() => void>()
    const live = {
      has: () => running,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const picture = <img src="home.png" alt="" />
    const view = render(
      <QueryClientProvider client={cache}>
        <LiveBoardsProvider value={{ version: previewed, live, previews: {}, mode: "light" }}>
          <LiveBoard id="home" file="boards/home.html" title="Home" tile={picture} />
        </LiveBoardsProvider>
      </QueryClientProvider>
    )
    const before = view.container.querySelector("img")
    expect(view.container.querySelector("iframe")).toBeNull()

    await act(async () => {
      running = true
      for (const listener of listeners) listener()
    })
    expect(view.container.querySelector("iframe")).not.toBeNull()
    expect(view.container.querySelector("img")).toBe(before)
    view.unmount()
  })

  test("ask for a board's picture by its render key, so a canvas changing around it keeps it", () => {
    // Reproduce by naming the picture by revision alone: each write of a canvas edited live
    // loads every board's picture again.
    const keyed = {
      ...version(),
      outline: {
        kind: "canvas",
        items: [
          {
            id: "home",
            type: "board",
            file: "boards/home.html",
            w: 390,
            h: 400,
            renderKey: "rk_home",
          },
        ],
      },
    } as unknown as GetArtifactVersionResponse
    expect(boardPreviewUrl(keyed, "home", "light")).toEndWith(
      "/boards/home/preview?theme=light&key=rk_home"
    )
    expect(boardPreviewUrl({ ...keyed, revision: 9 }, "home", "light")).toBe(
      boardPreviewUrl(keyed, "home", "light")
    )
    expect(boardPreviewUrl(keyed, "pay", "light")).toEndWith("&revision=8")
  })

  test("keep a running board's page while only the canvas around it changes", async () => {
    // A canvas edited live is written every few seconds. Reproduce by giving the frame the
    // version as it is: each write loads every running board's page again.
    const file = (seed: string) => ({
      blobId: `blob_${seed}`,
      digest: `sha256:${seed.repeat(64).slice(0, 64)}`,
      sizeBytes: 10,
      mediaType: "text/html",
    })
    const at = (revision: number, canvas: string, page: string) =>
      ({
        ...version({ home: "ready" }),
        revision,
        files: [
          { path: "canvas.json", file: file(canvas) },
          { path: "boards/home.html", file: file(page) },
        ],
      }) as unknown as GetArtifactVersionResponse
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    for (const [revision, token] of [
      [8, "first"],
      [9, "moved"],
      [10, "changed"],
    ] as const) {
      cache.setQueryData(frameLinkKey(at(revision, "a", "a")), {
        path: `/api/artifact-frames/${token}/`,
        expiresAt: "2026-10-18T13:00:00.000Z",
      })
    }
    const live = { has: () => true, subscribe: () => () => {} }
    const board = (shown: GetArtifactVersionResponse) => (
      <QueryClientProvider client={cache}>
        <LiveBoardsProvider value={{ version: shown, live, previews: {}, mode: "light" }}>
          <LiveBoard id="home" file="boards/home.html" title="Home" tile={null} />
        </LiveBoardsProvider>
      </QueryClientProvider>
    )
    const view = render(board(at(8, "a", "a")))
    const source = () => view.container.querySelector("iframe")?.getAttribute("src")
    expect(source()).toContain("/first/")

    view.rerender(board(at(9, "b", "a")))
    expect(source()).toContain("/first/")

    view.rerender(board(at(10, "b", "c")))
    expect(source()).toContain("/changed/")
    view.unmount()
  })

  test("show the small picture while it covers the board pixel for pixel, the full one past it", () => {
    expect(boardPreviewSize(390 * 0.5, 2)).toBe("small")
    expect(boardPreviewSize(480, 1)).toBe("small")
    expect(boardPreviewSize(390, 2)).toBe("full")
    expect(boardPreviewSize(1280 * 0.4, 1)).toBe("full")
  })

  test("keep the picture shown until the next has decoded, and fall back when one fails", async () => {
    // A sharper picture, or one in the other mode, takes the shown one's place once it can be
    // drawn. Reproduce by showing each new source at once: the tile shows the one still loading.
    const { decoding, restore } = decodedImages()
    try {
      const view = render(<ItemTile icon={AppWindow} preview="small.png" fallback="full.png" />)
      const shown = () => view.container.querySelector("img")?.getAttribute("src")
      expect(shown()).toBe("small.png")

      view.rerender(<ItemTile icon={AppWindow} preview="full.png" />)
      expect(shown()).toBe("small.png")
      await act(async () => decoding.at(-1)?.done())
      expect(shown()).toBe("full.png")

      // A picture that can't be had gives way to its fallback, then to the outline, and each one
      // says so: a picture of a revision the version moved past is how the canvas learns it.
      // Reproduce by dropping onFail from usePicture: the canvas never reads the version again.
      let failures = 0
      const onFail = () => {
        failures += 1
      }
      view.rerender(
        <ItemTile icon={AppWindow} preview="missing.png" fallback="full.png" onFail={onFail} />
      )
      await act(async () => decoding.at(-1)?.fail())
      expect(shown()).toBe("full.png")
      const image = view.container.querySelector("img")
      if (!image) throw new Error("Expected the picture.")
      fireEvent.error(image)
      expect(view.container.querySelector("img")).toBeNull()
      expect(failures).toBe(2)
      view.unmount()
    } finally {
      restore()
    }
  })

  test("paint a picture shown before in the frame a board mounts again", () => {
    // React Flow mounts only the boards in view, so a zoom out mounts again those a zoom in let
    // go: one whose picture is held paints it decoded with the page, never blank first.
    // Reproduce by dropping holdPicture from the image's load: the board mounted again decodes
    // its picture apart from the page, and paints blank until it has.
    const { restore } = decodedImages()
    try {
      const first = render(<ItemTile icon={AppWindow} preview="held.png" />)
      const image = first.container.querySelector("img")
      if (!image) throw new Error("Expected the picture.")
      expect(image.getAttribute("decoding")).toBe("async")
      // Lazy, it would wait for the page to lay it out before it even loads.
      expect(image.hasAttribute("loading")).toBe(false)
      fireEvent.load(image)
      first.unmount()

      const again = render(<ItemTile icon={AppWindow} preview="held.png" />)
      expect(again.container.querySelector("img")?.getAttribute("decoding")).toBe("sync")
      again.unmount()
    } finally {
      restore()
    }
  })

  test("are asked for when the version does not say, and read from it when it does", async () => {
    // Reproduce by starting from no pictures whatever the version holds: a version seeded from a
    // save's answer, which held none, never asks, and every board stays an outline.
    const answered = version({ home: "ready" })
    const asked = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let fetched = 0
    const query = (previewed: GetArtifactVersionResponse) => ({
      ...boardPreviewsQuery(previewed),
      queryFn: async () => {
        fetched += 1
        return { home: "pending" as const }
      },
    })

    expect(await asked.ensureQueryData(query(answered))).toEqual({ home: "ready" })
    expect(fetched).toBe(0)
    expect(await asked.ensureQueryData(query({ ...answered, version: 4 }))).toEqual({
      home: "ready",
    })
    const seeded = { ...answered, version: 5 }
    delete (seeded as { boardPreviews?: unknown }).boardPreviews
    expect(await asked.ensureQueryData(query(seeded))).toEqual({ home: "pending" })
    expect(fetched).toBe(1)
  })

  test("ask the version again while pictures are rendered, less often each time, and no longer than the server waits", () => {
    // An open version waits from its last write. Reproduce by counting from when it was opened:
    // a version opened long ago and written a minute ago asks no more.
    const published = {
      createdAt: "2026-10-01T12:00:00.000Z",
      updatedAt: "2026-10-18T12:00:00.000Z",
    }
    const at = (minutes: number) => Date.parse(published.updatedAt) + minutes * 60_000

    expect(nextPreviewCheck({ home: "pending" }, published, 0, at(1))).toBe(2_000)
    expect(nextPreviewCheck({ home: "pending" }, published, 2, at(1))).toBe(4_500)
    expect(nextPreviewCheck({ home: "pending" }, published, 20, at(1))).toBe(30_000)
    // Reproduce by dropping either stop: it asks for good.
    expect(nextPreviewCheck({ home: "ready", pay: "none" }, published, 0, at(1))).toBe(false)
    const waited = BOARD_PREVIEW_WAIT_MS / 60_000
    expect(nextPreviewCheck({ home: "pending" }, published, 3, at(waited - 1))).toBe(6_750)
    expect(nextPreviewCheck({ home: "pending" }, published, 3, at(waited))).toBe(false)
  })
})

describe("a board opened over its canvas", () => {
  const version = {
    artifactId: "art_0nb0ard1ng",
    version: 1,
    title: "Onboarding",
    entry: "canvas.json",
    files: [],
    outline: { kind: "canvas", items: [] },
    references: [],
    author: { type: "user", id: "user-1" },
    createdAt: "2026-10-18T12:00:00.000Z",
  } as unknown as GetArtifactVersionResponse
  const boards = CANVAS.items.filter((item) => item.type === "board")
  const arrows = CANVAS.items.filter((item) => item.type === "arrow")
  const client = () =>
    new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })

  test("opens a board at its own size, scaled to fit, over its picture until its page is ready", async () => {
    // As the canvas and its picture show it: a page laid out at 390 by 400, here 1.63 times as
    // large to fit the 652 pixels of height a 700 pixels high view leaves inside its margin.
    // Reproduce by laying the page out at the viewer's height again: the board opens as a page as
    // tall as the viewer, blank until it is ready.
    const view = render(
      <QueryClientProvider client={client()}>
        <BoardFocus
          version={version}
          boards={boards}
          arrows={arrows}
          id="home"
          pictureOf={(id) => `/previews/${id}.png`}
          onOpen={() => {}}
          onClose={() => {}}
        />
      </QueryClientProvider>
    )
    await act(async () => {})

    const page = view.container.querySelector<HTMLElement>('[style*="scale("]')
    expect(page?.style.width).toBe("390px")
    expect(page?.style.height).toBe("400px")
    expect(page?.style.transform).toBe("scale(1.63)")
    const box = page?.closest<HTMLElement>(".sixb-canvas-surface")
    expect(box?.style.width).toBe("635.7px")
    expect(box?.style.height).toBe("652px")
    expect(page?.querySelector("img")?.getAttribute("src")).toBe("/previews/home.png")
    view.unmount()
  })

  test("steps through the boards with ← and →, and goes back with Esc", async () => {
    const opened: string[] = []
    let closed = 0
    const view = render(
      <QueryClientProvider client={client()}>
        <BoardFocus
          version={version}
          boards={boards}
          arrows={arrows}
          id="home"
          onOpen={(id) => opened.push(id)}
          onClose={() => {
            closed += 1
          }}
        />
      </QueryClientProvider>
    )
    expect(view.getByRole("dialog").getAttribute("aria-label")).toBe("Home, opened from the canvas")
    expect(view.getByText("1 of 2")).toBeTruthy()
    // The first board has nothing before it.
    fireEvent.keyDown(window, { key: "ArrowLeft" })
    fireEvent.keyDown(window, { key: "ArrowRight" })
    fireEvent.keyDown(window, { key: "Escape" })
    expect(opened).toEqual(["pay"])
    expect(closed).toBe(1)
    view.unmount()
  })

  test("goes where the arrow points whose label the reader pressed in the board", async () => {
    // "Continue" leads from home to pay. Reproduce by dropping BoardFocus's onEvent: the press
    // opens nothing.
    const cache = client()
    cache.setQueryData(frameLinkKey(version), {
      path: "/api/artifact-frames/token/",
      expiresAt: "2026-10-18T13:00:00.000Z",
    })
    const opened: string[] = []
    const view = render(
      <QueryClientProvider client={cache}>
        <BoardFocus
          version={version}
          boards={boards}
          arrows={arrows}
          id="home"
          onOpen={(id) => opened.push(id)}
          onClose={() => {}}
        />
      </QueryClientProvider>
    )
    const frame = view.container.querySelector("iframe")?.contentWindow
    if (!frame) throw new Error("Expected the board's frame.")
    const press = async (text: string) => {
      await act(async () => {
        browser.dispatchEvent(
          new browser.MessageEvent("message", {
            data: { protocol: FRAME_PROTOCOL, event: "press", params: { text } },
            source: frame as never,
          })
        )
      })
    }

    await press("Save draft")
    expect(opened).toEqual([])
    await press("continue")
    expect(opened).toEqual(["pay"])
    view.unmount()
  })

  test("follows an arrow by its label, case and spaces aside, only from the board and to one", () => {
    const flow = canvasOf({
      items: [
        board("home"),
        board("pay", 520),
        board("done", 1040),
        { id: "paid", type: "shape", shape: "diamond", x: 0, y: 900, w: 160, h: 120 },
        { id: "go", type: "arrow", from: "home", to: "pay", label: "Get  started" },
        { id: "check", type: "arrow", from: "home", to: "paid", label: "Check" },
        { id: "back", type: "arrow", from: "pay", to: "home", label: "Back" },
        { id: "aside", type: "arrow", from: "home", to: { x: 0, y: 2000 }, label: "Aside" },
        { id: "again", type: "arrow", from: "home", to: "done", label: "get started" },
      ],
    })
    const arrows = flow.items.filter((item): item is CanvasArrow => item.type === "arrow")
    const boards = flow.items.filter((item): item is CanvasBoard => item.type === "board")
    const follow = (from: string, text: string) => followedArrow(arrows, boards, from, text)

    // The first the canvas lists wins.
    expect(follow("home", " GET STARTED ")).toBe("pay")
    expect(follow("pay", "back")).toBe("home")
    // An arrow from another board, to a shape, or to a point leads nowhere.
    expect(follow("pay", "Get started")).toBeNull()
    expect(follow("home", "Check")).toBeNull()
    expect(follow("home", "Aside")).toBeNull()
  })

  test("opens a board the reader double-clicks", async () => {
    // React Flow lets an item it can't select or drag take no pointer, so in a browser the
    // double-click went to the pane, which zoomed. Reproduce by dropping the board's pointer
    // style from canvasGraph: the board takes no pointer, as a note doesn't.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(
        <QueryClientProvider client={client()}>
          <CanvasBoard canvas={CANVAS} version={version} title="Checkout" mode="light" />
        </QueryClientProvider>
      )
    })
    const node = (id: string) =>
      view?.container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)
    expect(node("home")?.style.pointerEvents).toBe("all")
    // The rest are read where they lie: a press on them reaches the pane, which pans.
    expect(node("ask")?.style.pointerEvents).toBe("none")
    expect(node("home")?.classList.contains("selectable")).toBe(false)

    const home = node("home")
    if (!home) throw new Error("Expected the board.")
    await act(async () => {
      fireEvent.doubleClick(home)
    })
    expect(view?.getByRole("dialog").getAttribute("aria-label")).toBe(
      "Home, opened from the canvas"
    )
    view?.unmount()
  })

  const EDITOR = { apply() {}, undo() {}, redo() {} }

  /** A canvas under an address that follows it, as the artifact's page keeps one. */
  const addressed = async (address: CanvasAddress) => {
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const asked: CanvasAddress[] = []
    let go: (next: CanvasAddress) => void = () => {}
    let edits: (editing: boolean) => void = () => {}
    function Page() {
      const [at, setAt] = useState(address)
      const [editing, setEditing] = useState(false)
      go = setAt
      edits = setEditing
      return (
        <CanvasBoard
          canvas={CANVAS}
          version={version}
          title="Checkout"
          mode="light"
          {...(at.part ? { focus: at.part } : {})}
          openFocus={at.open}
          onShown={(shown) => {
            asked.push(shown)
            setAt(shown)
          }}
          {...(editing ? { edit: EDITOR } : {})}
        />
      )
    }
    const view = render(
      <QueryClientProvider client={client()}>
        <Page />
      </QueryClientProvider>
    )
    await act(async () => {})
    return {
      view,
      asked,
      go: (next: CanvasAddress) => act(async () => go(next)),
      edit: () => act(async () => edits(true)),
      press: (selector: string) =>
        act(async () => {
          const element = view.container.querySelector(selector)
          if (!element) throw new Error(`Expected ${selector}.`)
          fireEvent.click(element)
        }),
      zoomed: () =>
        view.container.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform,
      selected: () =>
        [...view.container.querySelectorAll("[data-selected-frame]")].map((frame) =>
          frame.getAttribute("data-selected-frame")
        ),
      over: () => view.queryByRole("dialog")?.getAttribute("aria-label"),
    }
  }
  const node = (id: string) => `.react-flow__node[data-id="${id}"]`

  test("opens zoomed to the item an address names, selected", async () => {
    // Reproduce by dropping `openFocus` from `opened` in canvas.tsx: the board opens over the
    // canvas. Drop `framed` from the fit options: the view is the whole canvas's.
    // An id the canvas no longer has opens the whole of it, its address left as it is.
    const whole = await addressed({ part: "gone", open: false })
    expect(whole.selected()).toEqual([])
    expect(whole.over()).toBeUndefined()
    expect(whole.asked).toEqual([])
    whole.view.unmount()

    const board = await addressed({ part: "pay", open: false })
    expect(board.over()).toBeUndefined()
    expect(board.selected()).toEqual(["pay"])
    expect(board.zoomed()).not.toBe(whole.zoomed())
    board.view.unmount()

    const section = await addressed({ part: "flow", open: false })
    expect(section.over()).toBeUndefined()
    expect(section.selected()).toEqual(["flow"])
    section.view.unmount()

    // Asked to, the board opens over the canvas; a section has no page to.
    const full = await addressed({ part: "pay", open: true })
    expect(full.over()).toBe("pay, opened from the canvas")
    full.view.unmount()

    const sectionFull = await addressed({ part: "flow", open: true })
    expect(sectionFull.over()).toBeUndefined()
    sectionFull.view.unmount()
  })

  test("names in the address what the reader selects and opens, and lets go beside it", async () => {
    // Reproduce by dropping `onClick` from the canvas's `reading`: nothing is selected. Drop
    // `onPaneClick`: nothing lets go of it. Drop `select([id])` from `close`: back on the canvas,
    // Home is no longer selected.
    const canvas = await addressed({ open: false })
    await canvas.press(node("home"))
    expect(canvas.selected()).toEqual(["home"])
    await canvas.press(node("pay"))
    expect(canvas.selected()).toEqual(["pay"])
    await canvas.press(".react-flow__pane")
    expect(canvas.selected()).toEqual([])

    await canvas.press('button[aria-label="Open Home"]')
    await canvas.press('[role="dialog"] button')
    expect(canvas.over()).toBeUndefined()
    expect(canvas.selected()).toEqual(["home"])
    await act(async () => {
      fireEvent.keyDown(canvas.view.getByRole("region"), { key: "Escape" })
    })

    expect(canvas.asked).toEqual([
      { part: "home", open: false },
      { part: "pay", open: false },
      { open: false },
      { part: "home", open: true },
      { part: "home", open: false },
      { open: false },
    ])
    canvas.view.unmount()
  })

  test("keeps the address's item selected as editing starts, as a press selects it", async () => {
    // A live canvas is edited a moment after it opens. Reproduce by clearing the selection while
    // the canvas is read, in useBoardEditing: Pay has no frame to resize it by.
    const canvas = await addressed({ part: "pay", open: false })
    await canvas.edit()
    const chosen = () =>
      [...canvas.view.container.querySelectorAll(".react-flow__node.selected")].map((each) =>
        each.getAttribute("data-id")
      )
    expect(chosen()).toEqual(["pay"])
    // Its own frame resizes it, in place of the one a reader sees.
    expect(canvas.selected()).toEqual([])
    expect(canvas.view.getByRole("toolbar", { name: "Selection" })).toBeTruthy()

    await canvas.press(node("home"))
    expect(chosen()).toEqual(["home"])
    await canvas.press(".react-flow__pane")
    expect(chosen()).toEqual([])
    expect(canvas.asked).toEqual([{ part: "home", open: false }, { open: false }])
    canvas.view.unmount()
  })

  test("lets go of a board as the reader presses into another's page", async () => {
    // A page takes its own presses: the window loses the focus to its frame, and hears nothing as
    // the focus goes on to another's. Reproduce by dropping the interval from canvas.tsx: Home
    // stays selected.
    const canvas = await addressed({ part: "home", open: false })
    const pageOf = (id: string) => {
      const frame = document.createElement("iframe")
      canvas.view.container.querySelector(node(id))?.append(frame)
      return frame
    }
    const pages = { home: pageOf("home"), pay: pageOf("pay") }
    let focused = pages.home
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => focused })
    jest.useFakeTimers()
    try {
      await act(async () => {
        window.dispatchEvent(new Event("blur"))
        jest.advanceTimersByTime(1_000)
      })
      expect(canvas.selected()).toEqual(["home"])

      focused = pages.pay
      await act(async () => {
        jest.advanceTimersByTime(1_000)
      })
      expect(canvas.selected()).toEqual([])
    } finally {
      jest.useRealTimers()
      Reflect.deleteProperty(document, "activeElement")
      pages.home.remove()
      pages.pay.remove()
      canvas.view.unmount()
    }
  })

  test("moves to an address given while it shows, never back to one it asked for", async () => {
    // Reproduce by dropping `asked` from useCanvasAddress: Home's address, late, takes the reader
    // back from Pay.
    const canvas = await addressed({ open: false })
    const whole = canvas.zoomed()
    await canvas.go({ part: "pay", open: false })
    expect(canvas.selected()).toEqual(["pay"])
    expect(canvas.asked).toEqual([])
    await canvas.go({ part: "home", open: true })
    expect(canvas.over()).toBe("Home, opened from the canvas")
    await canvas.go({ open: false })
    expect(canvas.over()).toBeUndefined()
    expect(canvas.selected()).toEqual([])
    canvas.view.unmount()
    expect(whole).toBeTruthy()

    const taken: (string | undefined)[] = []
    const shown: (string | undefined)[] = []
    const Follows = (props: { readonly address?: string; readonly shown?: string }) => {
      useCanvasAddress({
        address: { ...(props.address ? { part: props.address } : {}), open: false },
        shown: { ...(props.shown ? { part: props.shown } : {}), open: false },
        onShown: ({ part }) => shown.push(part),
        onAddress: ({ part }) => taken.push(part),
      })
      return null
    }
    const late = render(<Follows />)
    late.rerender(<Follows shown="home" />)
    late.rerender(<Follows shown="pay" />)
    late.rerender(<Follows shown="pay" address="home" />)
    late.rerender(<Follows shown="pay" address="pay" />)
    expect(shown).toEqual(["home", "pay"])
    expect(taken).toEqual([])
    late.rerender(<Follows shown="pay" address="home" />)
    expect(taken).toEqual(["home"])
    late.unmount()
  })

  test("opens on a tall board with its name clear of the zoom menu", async () => {
    // The menu ends 48 pixels down, and the name takes 30 above its board. Reproduce by framing
    // the board with CANVAS_FIT_PADDING: its top is then higher, and on a phone the menu covers
    // the buttons by its name.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const tall = canvasOf({ items: [{ ...board("home"), h: 2000 }, board("pay", 520)] })
    const view = render(
      <QueryClientProvider client={client()}>
        <CanvasBoard canvas={tall} version={version} title="Checkout" mode="light" focus="home" />
      </QueryClientProvider>
    )
    await act(async () => {})

    // The board lies at 0, so its top on screen is how far the view is moved down.
    const moved =
      view.container.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform
    const top = Number(/translate\([^,]+,\s*([\d.-]+)px\)/.exec(moved ?? "")?.[1])
    expect(top).toBeGreaterThanOrEqual(84)
    view.unmount()
  })

  /** The opened board's box on screen, and the size its page is laid out at. */
  const shown = (view: ReturnType<typeof render>) => {
    const page = view.container.querySelector<HTMLElement>('[style*="scale("]')
    const box = page?.closest<HTMLElement>(".sixb-canvas-surface")
    return {
      width: Number.parseFloat(box?.style.width ?? ""),
      page: `${page?.style.width} × ${page?.style.height}`,
    }
  }

  const focus = (props: Partial<Parameters<typeof BoardFocus>[0]> = {}) =>
    render(
      <QueryClientProvider client={client()}>
        <BoardFocus
          version={version}
          boards={boards}
          arrows={arrows}
          id="home"
          onOpen={() => {}}
          onClose={() => {}}
          {...props}
        />
      </QueryClientProvider>
    )

  test("zooms with ⌘ +, − and 0, the zoom bar, and a double-click beside the page, never the browser", async () => {
    // Fitted, the 390 pixels wide page is 635.7 on screen. Reproduce by dropping the key
    // handler's `preventDefault`: the browser zooms the whole app as well.
    const view = focus()
    await act(async () => {})
    expect(shown(view).width).toBeCloseTo(635.7)

    expect(fireEvent.keyDown(window, { key: "=", metaKey: true })).toBe(false)
    expect(shown(view).width).toBeCloseTo(635.7 * 1.2)
    expect(fireEvent.keyDown(window, { key: "-", ctrlKey: true })).toBe(false)
    expect(shown(view).width).toBeCloseTo(635.7)
    expect(fireEvent.keyDown(window, { key: "0", metaKey: true })).toBe(false)
    expect(shown(view).width).toBe(390)

    fireEvent.click(view.getByRole("button", { name: "Fit the whole page" }))
    expect(shown(view).width).toBeCloseTo(635.7)

    // A double-click beside the page shows it at its own size, and again, whole.
    const stage = view.container.querySelector("[data-board-stage]")
    if (!stage) throw new Error("Expected the stage.")
    fireEvent.doubleClick(stage)
    expect(shown(view).width).toBe(390)
    fireEvent.doubleClick(stage)
    expect(shown(view).width).toBeCloseTo(635.7)
    // The page itself is never resized by zooming.
    expect(shown(view).page).toBe("390px × 400px")
  })

  test("resizes the page for the reader alone, laid out again at that size, until they go back to the board's", async () => {
    // Reproduce by offering Keep this size whatever `onKeep` is: a reader of the canvas sees it.
    // Drop both the handle's `stopPropagation` and the focus's `[data-page-resizer]` check: the
    // arrows step to the next board as well.
    const opened: string[] = []
    const view = focus({ onOpen: (id) => opened.push(id) })
    await act(async () => {})

    const width = view.getByRole("separator", { name: "Page width" })
    fireEvent.keyDown(width, { key: "ArrowRight" })
    fireEvent.keyDown(width, { key: "ArrowRight", shiftKey: true })
    expect(shown(view).page).toBe("462px × 400px")
    expect(width.getAttribute("aria-valuetext")).toBe("462 × 400")
    // The arrows resized the page: they stepped to no other board.
    expect(opened).toEqual([])
    expect(view.queryByText("Keep this size")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Back to board size" }))
    expect(shown(view).page).toBe("390px × 400px")
    expect(view.queryByRole("button", { name: "Back to board size" })).toBeNull()
  })

  test("keeps the size shown as the board's, as resizing it on the canvas does, for whoever edits it", async () => {
    // Reproduce by dropping `onResizeBoard` from the canvas's BoardFocus: Keep this size is never
    // offered. Each change is the canvas's own `resizeItem`, made to the canvas as it is then.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const applied: ((canvas: Canvas) => Canvas)[] = []
    const edit = {
      apply: (change: (canvas: Canvas) => Canvas) => applied.push(change),
      undo() {},
      redo() {},
    }
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(
        <QueryClientProvider client={client()}>
          <CanvasBoard
            canvas={CANVAS}
            version={version}
            title="Checkout"
            mode="light"
            focus="home"
            openFocus
            edit={edit}
          />
        </QueryClientProvider>
      )
    })
    if (!view) throw new Error("Expected the canvas.")

    fireEvent.keyDown(view.getByRole("separator", { name: "Page height" }), {
      key: "ArrowDown",
      shiftKey: true,
    })
    fireEvent.click(view.getByRole("button", { name: "Keep this size" }))
    expect(applied).toHaveLength(1)

    const kept = applied[0]?.(CANVAS).items.find((item) => item.id === "home")
    expect(kept).toMatchObject({ x: 0, y: 0, w: 390, h: 464 })
    // The size shown is the board's again, said for a moment.
    expect(view.getByRole("status").textContent).toContain("Board is now 390 × 464")
    view.unmount()
  })

  test("offers Keep this size to whoever may change the canvas, and starts editing to make it", async () => {
    // As if they had resized the board in Edit: editing starts, then the canvas's own resize is
    // made, so the header's Undo takes it back. Reproduce by dropping the waiting resize's
    // effect: editing starts and the board keeps its size. Drop `if (!start) return null`: a
    // reader is offered Keep this size.
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const applied: ((canvas: Canvas) => Canvas)[] = []
    const edit = {
      apply: (change: (canvas: Canvas) => Canvas) => applied.push(change),
      undo() {},
      redo() {},
    }
    let started = 0
    function Viewer({ mayChange }: { readonly mayChange: boolean }) {
      const [editing, setEditing] = useState(false)
      const start =
        mayChange && !editing
          ? () => {
              started += 1
              setEditing(true)
            }
          : undefined
      return (
        <EditSessionProvider editing={editing} report={() => {}} start={start}>
          <QueryClientProvider client={client()}>
            <CanvasBoard
              canvas={CANVAS}
              version={version}
              title="Checkout"
              mode="light"
              focus="home"
              openFocus
              {...(editing ? { edit } : {})}
            />
          </QueryClientProvider>
        </EditSessionProvider>
      )
    }

    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(<Viewer mayChange={false} />)
    })
    if (!view) throw new Error("Expected the canvas.")
    fireEvent.keyDown(view.getByRole("separator", { name: "Page width" }), { key: "ArrowRight" })
    expect(view.queryByRole("button", { name: "Keep this size" })).toBeNull()
    view.unmount()

    await act(async () => {
      view = render(<Viewer mayChange />)
    })
    fireEvent.keyDown(view.getByRole("separator", { name: "Page width" }), { key: "ArrowRight" })
    await act(async () => {
      fireEvent.click(view?.getByRole("button", { name: "Keep this size" }) as HTMLElement)
    })
    expect(started).toBe(1)
    expect(applied).toHaveLength(1)
    const kept = applied[0]?.(CANVAS).items.find((item) => item.id === "home")
    expect(kept).toMatchObject({ x: 0, y: 0, w: 398, h: 400 })
    view.unmount()
  })
})

describe("an opened board's size, from board to board", () => {
  const BOARDS: Readonly<Record<string, PageSize>> = {
    report: { w: 1200, h: 800 },
    dash: { w: 1440, h: 900 },
    end: { w: 1000, h: 700 },
  }
  const PHONE = { w: 390, h: 844 }
  const at = (size: PageSize) => `${size.w} × ${size.h}`

  /** The size shown as the reader steps through the boards, one at a time. */
  function walk() {
    const hook = renderHook(({ id }) => useShownSize(id, BOARDS[id] as PageSize), {
      initialProps: { id: "report" },
    })
    return {
      hook,
      shown: () => at(hook.result.current.shown),
      open: (id: string) => hook.rerender({ id }),
      act: (change: (size: ReturnType<typeof useShownSize>) => void) =>
        act(() => change(hook.result.current)),
    }
  }

  test("carries a screen's width to the boards stepped to, each at its own height, until back to board size", () => {
    // Reproduce by keeping a screen's width on the board it was chosen on, as a free resize is:
    // the next board opens at its own 1440 pixels. Make Back to board size clear this board's
    // alone: the first board still shows the phone's.
    const flow = walk()
    flow.act((size) => size.pick(PHONE, "phone"))
    expect(flow.shown()).toBe("390 × 844")
    flow.open("dash")
    expect(flow.shown()).toBe("390 × 900")

    // A free resize stays on its board.
    flow.act((size) => size.settle({ size: { w: 398, h: 900 }, w: null, h: null }))
    flow.open("end")
    expect(flow.shown()).toBe("390 × 700")
    flow.open("dash")
    expect(flow.shown()).toBe("398 × 900")

    // So does Back to board size, which puts every board back.
    flow.act((size) => size.reset())
    expect(flow.shown()).toBe("1440 × 900")
    flow.open("report")
    expect(flow.shown()).toBe("1200 × 800")
  })

  test("carries a width snapped to as a drag ends, and the full page once chosen, each board's own", () => {
    // Reproduce by dropping `full` from the carried screen: each board shows its board's height.
    const flow = walk()
    flow.act((size) =>
      size.settle({ size: { w: 768, h: 800 }, w: { name: "tablet", w: 768, h: 1024 }, h: null })
    )
    flow.act((size) => size.onContentHeight(2140))
    flow.act((size) => size.pick({ w: 768, h: 2140 }, "full"))
    expect(flow.shown()).toBe("768 × 2140")

    flow.open("dash")
    // Its page has not said its height yet: its board's until it does.
    expect(flow.shown()).toBe("768 × 900")
    flow.act((size) => size.onContentHeight(1640))
    expect(flow.shown()).toBe("768 × 1640")
  })

  test("lets go of a size kept as the board's once the board has it, so Undo shows the board as it is", () => {
    // Reproduce by never letting go: after Undo, the page still shows the size kept.
    const sizes: Record<string, PageSize> = { report: { w: 1200, h: 800 } }
    const hook = renderHook(({ own }) => useShownSize("report", own), {
      initialProps: { own: sizes.report as PageSize },
    })
    act(() => hook.result.current.resize({ w: 768, h: 800 }))
    act(() => hook.result.current.keep())
    hook.rerender({ own: { w: 768, h: 800 } })
    expect(at(hook.result.current.shown)).toBe("768 × 800")
    hook.rerender({ own: { w: 1200, h: 800 } })
    expect(at(hook.result.current.shown)).toBe("1200 × 800")
    expect(hook.result.current.resized).toBe(false)
  })
})

describe("a canvas board's zoom", () => {
  /** A React Flow store, as far as the zoom reads it. */
  function flowStore(zoom: number) {
    let state = { transform: [0, 0, zoom] as [number, number, number], fitViewQueued: false }
    const listeners = new Set<() => void>()
    return {
      getState: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set(next: Partial<typeof state>) {
        state = { ...state, ...next }
        for (const listener of listeners) listener()
      },
    }
  }

  test("tells the items only as it changes, not for each node moved", () => {
    // Reproduce by reading the zoom with useStore in each item in items.tsx: a hundred boards'
    // selectors run again for every node someone moves.
    const store = flowStore(0.5)
    const zoom = zoomOf(store)
    let told = 0
    const stop = zoom.subscribe(() => {
      told += 1
    })

    store.set({ transform: [40, 0, 0.5] })
    store.set({ transform: [80, 20, 0.5] })
    expect(told).toBe(0)
    store.set({ transform: [80, 20, 0.25] })
    store.set({ fitViewQueued: true })
    expect(told).toBe(2)
    expect(zoom.get()).toEqual({ zoom: 0.25, fitViewQueued: true })
    expect(zoomOf(store)).toBe(zoom)
    stop()
  })

  test("marks the board far once its tiles are too small to breathe", () => {
    // Reproduce by never marking the board far in zoomMarks: a hundred tiles waiting for their
    // pictures repaint at every frame, and a remote drag at the fitted view drops frames.
    expect(zoomMarks(1)).toEqual({ nameScale: "1.000", far: false })
    expect(zoomMarks(FAR_BELOW_ZOOM).far).toBe(false)
    expect(zoomMarks(0.06)).toEqual({ nameScale: "2.000", far: true })
  })
})

describe("a running board, read in place", () => {
  /**
   * Ports that tell the test once they handled a message: one arrives a task later, and the test
   * waits for its own instead of for time to pass.
   */
  const handled: (() => void)[] = []
  const NativeChannel = globalThis.MessageChannel
  globalThis.MessageChannel = class extends NativeChannel {
    constructor() {
      super()
      const port = this.port1
      Object.defineProperty(port, "onmessage", {
        set(handler: (message: MessageEvent) => void) {
          port.addEventListener("message", (message) => {
            handler(message)
            handled.shift()?.()
          })
          port.start()
        },
      })
    }
  }
  afterAll(() => {
    globalThis.MessageChannel = NativeChannel
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  const version = {
    artifactId: "art_0nb0ard1ng",
    version: 1,
    revision: 1,
    title: "Onboarding",
    entry: "canvas.json",
    files: [],
    outline: { kind: "canvas", items: [] },
    references: [],
    author: { type: "user", id: "user-1" },
    createdAt: "2026-10-18T12:00:00.000Z",
  } as unknown as GetArtifactVersionResponse
  const linked = () => {
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    cache.setQueryData(frameLinkKey(version), {
      path: "/api/artifact-frames/token/",
      expiresAt: "2026-10-18T13:00:00.000Z",
    })
    return cache
  }

  /**
   * A board's frame as the app sees it: what the app asks of it, the port its `canvas` request
   * hands over, and what it says, through the window as anything in the page can, or through
   * the port as its runtime does.
   */
  function frameOf(iframe: HTMLIFrameElement | null | undefined) {
    const frame = iframe?.contentWindow
    if (!frame) throw new Error("Expected the board's frame.")
    const asked: { method: string; params: Record<string, unknown> }[] = []
    let port: MessagePort | null = null
    frame.postMessage = ((
      message: { method: string; params: Record<string, unknown> },
      _origin: string,
      transfer: readonly MessagePort[] = []
    ) => {
      asked.push(message)
      if (message.method === "canvas" && transfer[0]) port = transfer[0]
    }) as typeof frame.postMessage

    const say = async (event: string, params: Record<string, unknown>) => {
      await act(async () => {
        browser.dispatchEvent(
          new browser.MessageEvent("message", {
            data: { protocol: FRAME_PROTOCOL, event, params },
            source: frame as never,
          })
        )
      })
    }
    const send = async (event: string, params: Record<string, unknown>) => {
      await act(async () => {
        if (!port) throw new Error("Expected the frame's port.")
        const taken = new Promise<void>((done) => handled.push(done))
        port.postMessage({ protocol: FRAME_PROTOCOL, event, params })
        await taken
      })
    }
    return { asked, say, send, port: () => port }
  }

  /** What the canvas's side of the gestures is told, and how it says the canvas pans. */
  function recordedGestures() {
    const received: { board: string; event: string; params: unknown }[] = []
    const listeners = new Set<(moving: boolean) => void>()
    const gestures: BoardGestures = {
      moving: () => false,
      onMoving: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      receive: (board, event) => {
        received.push({ board, event: event.event, params: event.params })
      },
      glide: () => {},
    }
    const pan = (moving: boolean) => {
      for (const listener of listeners) listener(moving)
    }
    return { gestures, received, pan }
  }

  const running = { has: () => true, subscribe: () => () => {} }

  // Guard proof: drop `running &&` from LiveBoard's `usable`; the page takes clicks while it is
  // still hidden under its picture. Drop `interactive`; editing the canvas, a click lands in the
  // page instead of selecting the board. Set `inert` only when decorative again, in frame.tsx; the
  // page that started as a picture never takes the focus.
  test("takes the reader's clicks only once it runs, and only while the canvas is read", async () => {
    const { gestures } = recordedGestures()
    const board = (interactive: boolean) => (
      <QueryClientProvider client={cache}>
        <LiveBoardsProvider
          value={{ version, live: running, previews: {}, mode: "light", interactive, gestures }}
        >
          <LiveBoard id="home" file="boards/home.html" title="Home" tile={null} />
        </LiveBoardsProvider>
      </QueryClientProvider>
    )
    const cache = linked()
    const view = render(board(true))
    const iframe = view.container.querySelector("iframe")
    const usable = () =>
      iframe?.inert === false &&
      iframe.style.pointerEvents === "" &&
      view.container.querySelector("[data-interactive]") !== null
    expect(iframe?.inert).toBe(true)
    expect(usable()).toBe(false)

    await frameOf(iframe).say("ready", {})
    expect(usable()).toBe(true)

    // Edited, or a comment placed, the same page is a picture again, loaded as it was.
    view.rerender(board(false))
    expect(view.container.querySelector("iframe")).toBe(iframe)
    expect(iframe?.inert).toBe(true)
    expect(iframe?.style.pointerEvents).toBe("none")
    view.rerender(board(true))
    expect(usable()).toBe(true)
    view.unmount()
  })

  // Guard proof: take a press from the frame's window messages in LiveBoard too; the press a
  // page's script posts glides the canvas. Drop the `onMoving` subscription in useCanvasPort; a
  // page coming under the pointer as the canvas pans scrolls instead.
  test("hands its frame a port, and takes through it alone what moves the canvas", async () => {
    const { gestures, received, pan } = recordedGestures()
    const view = render(
      <QueryClientProvider client={linked()}>
        <LiveBoardsProvider
          value={{
            version,
            live: running,
            previews: {},
            mode: "light",
            interactive: true,
            gestures,
          }}
        >
          <LiveBoard id="home" file="boards/home.html" title="Home" tile={null} />
        </LiveBoardsProvider>
      </QueryClientProvider>
    )
    const frame = frameOf(view.container.querySelector("iframe"))
    await frame.say("ready", {})
    expect(frame.port()).not.toBeNull()
    expect(
      frame.asked.filter((asked) => asked.method === "canvas").map((asked) => asked.params)
    ).toEqual([{ moving: false }])

    await frame.say("press", { text: "Continue" })
    await frame.send("press", { text: "Continue" })
    await frame.send("pan", { x: 0, y: 40, by: "wheel" })
    expect(received).toEqual([
      { board: "home", event: "press", params: { text: "Continue" } },
      { board: "home", event: "pan", params: { x: 0, y: 40, by: "wheel" } },
    ])

    pan(true)
    pan(false)
    expect(
      frame.asked.filter((asked) => asked.method === "canvas").map((asked) => asked.params)
    ).toEqual([{ moving: false }, { moving: true }, { moving: false }])
    view.unmount()
  })

  /** A canvas of two boards, read or edited, with its boards running once they say so. */
  async function mountCanvas(options: { readonly edit?: boolean } = {}) {
    const { default: CanvasBoard } = await import("../src/artifacts/renderers/canvas/canvas")
    const edit = { apply: () => {}, undo: () => {}, redo: () => {} }
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(
        <QueryClientProvider client={linked()}>
          <CanvasBoard
            canvas={CANVAS}
            version={version}
            title="Checkout"
            mode="light"
            {...(options.edit ? { edit } : {})}
          />
        </QueryClientProvider>
      )
    })
    if (!view) throw new Error("The board did not render.")
    const shown = view
    const frame = async (id: string) => {
      const iframe = shown.container.querySelector<HTMLIFrameElement>(
        `.react-flow__node[data-id="${id}"] iframe`
      )
      const board = frameOf(iframe)
      await board.say("ready", {})
      return { iframe, ...board }
    }
    /** Where the view is: React Flow's pan and zoom, as it draws them. */
    const viewport = () => {
      const transform =
        shown.container.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? ""
      const [x = 0, y = 0, zoom = 1] = (transform.match(/-?[\d.]+(e-?\d+)?/g) ?? []).map(Number)
      return { x, y, zoom }
    }
    return { view: shown, frame, viewport }
  }

  // Guard proof: drop `follow.current` from the canvas's `onPress`; the press opens nothing and
  // the view stays.
  test("glides to the board an arrow leads to, when the reader presses its label", async () => {
    const reduced = browser.matchMedia
    browser.matchMedia = ((query: string) => ({
      ...reduced.call(browser, query),
      matches: query.includes("reduce"),
    })) as typeof browser.matchMedia
    try {
      const { view, frame, viewport } = await mountCanvas()
      const home = await frame("home")
      const before = viewport()

      await home.send("press", { text: "Save draft" })
      expect(viewport()).toEqual(before)

      // "Continue" leads from home to pay, 520 pixels to its right: the view keeps its zoom and
      // centers it.
      await home.send("press", { text: "continue" })
      const pay = CANVAS.items.find((item) => item.id === "pay") as CanvasBoard
      const glided = glideView(pay, VIEW, before.zoom, 0.12)
      expect(viewport().zoom).toBeCloseTo(before.zoom)
      expect(viewport().x).toBeCloseTo(glided.x)
      expect(viewport().y).toBeCloseTo(glided.y)
      view.unmount()
    } finally {
      browser.matchMedia = reduced
    }
  })

  // Guard proof: drop `wheeled()` from the canvas's pan; a page under a still pointer never hears
  // the canvas pans, and scrolls as it comes under it.
  test("pans and zooms the canvas by what the page hands it, and tells the pages it pans", async () => {
    const { view, frame, viewport } = await mountCanvas()
    const home = await frame("home")
    jest.useFakeTimers()
    const before = viewport()

    // A wheel's turn pans half as far, as React Flow pans by the wheel; a finger's drag as far.
    await home.send("pan", { x: 0, y: 100, by: "wheel" })
    expect(viewport().y).toBeCloseTo(before.y - 50)
    await home.send("pan", { x: 30, y: 0, by: "touch" })
    expect(viewport().x).toBeCloseTo(before.x - 30)
    expect(
      home.asked.filter((asked) => asked.method === "canvas").map((asked) => asked.params)
    ).toEqual([{ moving: false }, { moving: true }])
    act(() => {
      jest.advanceTimersByTime(150)
    })
    expect(home.asked.at(-1)?.params).toEqual({ moving: false })

    // Twice as close around a point of the page, which stays where it is on screen: happy-dom
    // lays everything out at the origin, so the page's point is its pixels at the zoom.
    const { x, y, zoom } = viewport()
    await home.send("zoom", { factor: 2, at: { x: 100, y: 50 } })
    const at = { x: 100 * zoom, y: 50 * zoom }
    expect(viewport().zoom).toBeCloseTo(zoom * 2)
    expect(viewport().x).toBeCloseTo(at.x - (at.x - x) * 2)
    expect(viewport().y).toBeCloseTo(at.y - (at.y - y) * 2)
    view.unmount()
  })

  test("keeps its boards' pages usable while the canvas is edited, pressed by their edge, out of reach with the hand", async () => {
    // Reproduce by keeping a running page out of reach while the canvas is edited: whoever may
    // change the canvas can no longer use its boards in place.
    const edited = await mountCanvas({ edit: true })
    expect((await edited.frame("home")).iframe?.inert).toBe(false)
    // A board is selected and moved by the band along its edges, and by its name.
    const home = edited.view.container.querySelector('.react-flow__node[data-id="home"]')
    expect(home?.querySelectorAll("[data-edge-band]").length).toBe(4)

    await act(async () => {
      fireEvent.click(edited.view.getByRole("button", { name: "Hand" }))
    })
    expect((await edited.frame("home")).iframe?.inert).toBe(true)
    edited.view.unmount()

    // Read, there is nothing to press a board by.
    const read = await mountCanvas()
    expect((await read.frame("home")).iframe?.inert).toBe(false)
    expect(read.view.container.querySelector("[data-edge-band]") === null).toBe(true)
    read.view.unmount()
  })

  test("glides to a board at the reader's zoom, further only to fit it, never past where it runs", () => {
    // Reproduce by fitting the board as React Flow's fitView does: a tall page lands at a fifth of
    // its size, a picture again, and the flow stops there.
    const view = { width: 1600, height: 1000 }
    const board = (h: number) => ({ x: 1000, y: 0, w: 400, h })

    // It fits at the reader's zoom: centered there.
    expect(glideView(board(400), view, 1, 0.12)).toEqual({ x: -400, y: 300, zoom: 1 })
    // It doesn't: as close as fits it.
    expect(glideView(board(1200), view, 1, 0.12).zoom).toBeCloseTo(1000 / (1200 * 1.12))
    // Fitting it would stop it running: at half its size, from the view's top.
    expect(glideView(board(4000), view, 1, 0.12)).toEqual({ x: 200, y: 32, zoom: 0.5 })
    // Unless the reader is further already.
    expect(glideView(board(4000), view, 0.2, 0.12).zoom).toBe(0.2)
  })
})
