import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import type { LogsBuilder, LogsTailOptions, SixbLogLine } from "@sixb/client/logs"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { MemoryRouter } from "react-router-dom"
import { LogList } from "../src/pages/console/run-logs/log-list"
import { createLogWindow, type LogWindowStore } from "../src/pages/console/run-logs/log-window"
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
  "MutationObserver",
  "getComputedStyle",
  "matchMedia",
])

const ROW = 30
const PAGE_HEIGHT = 700

/** Rows of one height, one under the other: what the list measures, which this DOM does not lay out. */
const layout: Record<string, (this: HTMLElement) => number> = {
  offsetTop() {
    return Array.from(this.parentElement?.children ?? []).indexOf(this) * ROW
  },
  offsetHeight: () => ROW,
  clientHeight: () => PAGE_HEIGHT,
  scrollHeight() {
    return this.querySelectorAll("li").length * ROW
  },
}
let restore = () => {}
beforeAll(() => {
  const { prototype } = HTMLElement
  const original = Object.keys(layout).map(
    (name) => [name, Object.getOwnPropertyDescriptor(prototype, name)] as const
  )
  for (const [name, get] of Object.entries(layout)) {
    Object.defineProperty(prototype, name, { configurable: true, get })
  }
  restore = () => {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor)
      else Reflect.deleteProperty(prototype, name)
    }
  }
})
afterAll(() => restore())
afterEach(cleanup)

const line = (place: number, repeats: number): SixbLogLine => ({
  level: "info",
  message: "Page fetched",
  at: new Date().toISOString(),
  context: { run: { kind: "sync", id: `run-${Math.floor(place / repeats)}` } },
  cursor: `l1.${place}`,
})

/** 20,000 lines of runs that each repeat one message, and how many times older ones were read. */
function repeatedLogs(repeats: number) {
  const stored = Array.from({ length: 20_000 }, (_, place) => line(place, repeats))
  let listener: ((line: SixbLogLine) => void) | undefined
  let reads = 0
  const builder: LogsBuilder = {
    ir: {},
    level: () => builder,
    levels: () => builder,
    search: () => builder,
    read: async () => ({ lines: [], hasMore: false }),
    subscribe: (handler) => {
      listener = handler
      return () => {
        listener = undefined
      }
    },
    tail: async ({ beforeCursor, limit = 200 }: LogsTailOptions = {}) => {
      reads += 1
      const end = beforeCursor ? Number(beforeCursor.split(".")[1]) : stored.length
      return { lines: stored.slice(Math.max(0, end - limit), end), hasMore: end > limit }
    },
  }
  return {
    builder,
    reads: () => reads,
    write() {
      const written = line(stored.length, repeats)
      stored.push(written)
      listener?.(written)
    },
  }
}

function List({ store }: { readonly store: LogWindowStore }) {
  const window = useSyncExternalStore(store.subscribe, store.get, store.get)
  return (
    <LogList
      window={window}
      store={store}
      query=""
      openId={undefined}
      openAt={undefined}
      rowProps={() => ({ to: "?" }) as never}
      nameRun={() => ({ name: "orders" }) as never}
      onView={() => {}}
    />
  )
}

async function openList(repeats: number) {
  const logs = repeatedLogs(repeats)
  const store = createLogWindow(logs.builder)
  const settle = () => act(() => Bun.sleep(5))
  const view = render(
    <MemoryRouter>
      <List store={store} />
    </MemoryRouter>
  )
  store.open()
  await settle()
  return { ...logs, store, view, settle }
}

// Red check: cut the lines at `KEPT` whatever the list needs. Each new line then loads the older
// ones again, 6 requests of them here.
test("a page of repeated messages fills once, and a new line loads nothing", async () => {
  const { store, reads, write, settle } = await openList(50)
  const filled = reads()
  expect(filled).toBeLessThanOrEqual(5)

  for (let count = 0; count < 100; count++) {
    act(write)
    if (count % 50 === 0) await settle()
  }
  await settle()
  expect(reads()).toBe(filled)

  const places = store.get().lines.map(({ cursor }) => Number(cursor.split(".")[1]))
  expect(places).toEqual(places.map((_, index) => 20_099 - index))
  expect(places.length).toBeLessThan(6_000)
})

test("runs that repeat a message hundreds of times are not all loaded: the reader asks", async () => {
  const { store, view, reads, write, settle } = await openList(1_000)
  const filled = reads()
  expect(filled).toBeLessThanOrEqual(11)
  expect(store.get().lines.length).toBeLessThan(11_000)

  act(write)
  await settle()
  expect(reads()).toBe(filled)

  fireEvent.click(view.getByRole("button", { name: "Load older lines" }))
  await settle()
  expect(reads()).toBe(filled + 1)
})
