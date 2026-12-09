import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { client } from "@sixb/client"
import {
  type AgentContextEntryInput,
  MAX_AGENT_CONTEXT_LABEL_LENGTH,
} from "@sixb/core/agents/context"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import { Composer } from "../src/agent/components/composer"
import { readRecentContext } from "../src/agent/utils/recent-context"
import { useSignOut } from "../src/session"
import { installDom } from "./helpers/dom"

const browser = installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
])

const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })

afterEach(() => {
  cleanup()
  client.setConfig({ fetch: originalConfig.fetch })
  browser.localStorage.clear()
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
})

const PEOPLE = [
  { id: "t-1", name: "Dana Reyes", email: "dana@example.com" },
  { id: "t-2", name: "Dana Okafor", email: "okafor@example.com" },
]

/** A work order named by its whole scope: longer than a context label may be. */
const LONG_ORDER = { id: "wo-9", title: `Replace ${"the filter and ".repeat(20)}the pump` }

/** The searches the composer made, as `objectTypeId:q`. */
function api(searches: string[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url)
    if (url.pathname === "/api/object-types") {
      return Response.json([
        { id: "Technician", name: "Technician", search: { defaultText: ["name", "email"] } },
        { id: "WorkOrder", name: "Work order", search: { defaultText: ["title"] } },
        { id: "Reading", name: "Reading" },
      ])
    }
    if (url.pathname === "/api/objects/search") {
      const q = url.searchParams.get("q") ?? ""
      const typeId = url.searchParams.get("objectTypeId")
      searches.push(`${typeId ?? ""}:${q}`)
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
      const items =
        typeId === null || typeId === "Technician"
          ? PEOPLE.filter((person) =>
              terms.every((term) => person.name.toLowerCase().includes(term))
            ).map((person) => ({
              ref: { objectTypeId: "Technician", primaryId: person.id },
              label: `Technician: ${person.name} (${person.id})`,
              title: person.name,
              detail: person.email,
            }))
          : []
      if (
        terms.length > 0 &&
        terms.every((term) => LONG_ORDER.title.toLowerCase().includes(term))
      ) {
        items.push({
          ref: { objectTypeId: "WorkOrder", primaryId: LONG_ORDER.id },
          label: `Work order: ${LONG_ORDER.title} (${LONG_ORDER.id})`,
          title: LONG_ORDER.title,
          detail: "",
        })
      }
      return Response.json({ items })
    }
    return Response.json({ error: "Not found" }, { status: 404 })
  }
}

function renderComposer() {
  const searches: string[] = []
  const sent: { text: string; context: readonly AgentContextEntryInput[] }[] = []
  client.setConfig({ fetch: Object.assign(api(searches), { preconnect: fetch.preconnect }) })
  const view = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Composer onSend={(text, _attachments, context) => sent.push({ text, context })} />
    </QueryClientProvider>
  )
  const input = () => view.getByLabelText("Message") as HTMLTextAreaElement
  return { ...view, input, searches, sent }
}

/**
 * React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in the
 * field that has focus.
 */
function type(field: HTMLElement, value: string) {
  fireEvent.focusIn(field)
  fireEvent.input(field, { target: { value, selectionStart: value.length } })
  fireEvent.keyUp(field, { key: value.at(-1) })
}

function optionTexts(view: ReturnType<typeof render>): string[] {
  return view.queryAllByRole("option").map((option) => option.textContent ?? "")
}

/** The tokens drawn over the text. */
function mentioned(view: ReturnType<typeof render>): string[] {
  return [...view.container.querySelectorAll("[data-composer-mentions] span")].map(
    (token) => token.textContent ?? ""
  )
}

async function pick(view: ReturnType<typeof renderComposer>, typed: string, name: string) {
  type(view.input(), typed)
  await waitFor(() => expect(optionTexts(view)).toEqual([expect.stringContaining(name)]))
  fireEvent.keyDown(view.input(), { key: "Enter" })
}

function sentRefs(context: readonly AgentContextEntryInput[]) {
  return context.flatMap((entry) => (entry.context.kind === "object" ? [entry.context.ref] : []))
}

describe("@ mentions", () => {
  // Guard proof: end the mention at the first space in findAgentContextMention; the picker closes
  // at "Dana", and Enter cannot pick Dana Reyes out of the two.
  test("find a person by their whole name, and Enter writes them into the text", async () => {
    const view = renderComposer()

    type(view.input(), "Ask @Dana Re")
    // The words typed are marked in the name, which splits its text: options are read whole.
    await waitFor(() => expect(optionTexts(view)).toEqual([expect.stringContaining("Dana Reyes")]))
    fireEvent.keyDown(view.input(), { key: "Enter" })

    expect(view.input().value).toBe("Ask @Dana Reyes ")
    expect(mentioned(view)).toEqual(["@Dana Reyes"])
    // Written in the text, the person is no chip.
    expect(view.queryByRole("button", { name: /Remove .*context/ })).toBeNull()

    type(view.input(), "Ask @Dana Reyes about the filters")
    fireEvent.keyDown(view.input(), { key: "Enter" })
    expect(view.sent.map((message) => message.text)).toEqual(["Ask @Dana Reyes about the filters"])
    expect(sentRefs(view.sent[0]?.context ?? [])).toEqual([
      { objectTypeId: "Technician", primaryId: "t-1" },
    ])
  })

  // Guard proof: write `result.title` as the label in the composer's selectContextResult; the
  // label runs past what the API takes, which refuses the whole message.
  test("write a long name cut to what a context label holds", async () => {
    const view = renderComposer()
    await pick(view, "Check @replace the filter", "Replace the filter")
    fireEvent.keyDown(view.input(), { key: "Enter" })

    const [entry] = view.sent[0]?.context ?? []
    const label = entry?.context.kind === "object" ? entry.context.label : undefined
    expect(label?.endsWith("…")).toBe(true)
    expect(label?.length).toBeLessThanOrEqual(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    // The text names it by the same label, so the message shows it as a mention.
    expect(view.sent[0]?.text).toBe(`Check @${label}`)
  })

  // Guard proof: drop the Backspace branch from the composer's handleKeyDown; Backspace takes one
  // letter, and the broken token takes Dana out, leaving "@Dana Reye" behind.
  test("leave whole with their object on Backspace", async () => {
    const view = renderComposer()
    await pick(view, "Ask @Dana Re", "Dana Reyes")
    type(view.input(), "Ask @Dana Reyes")

    fireEvent.keyDown(view.input(), { key: "Backspace" })

    expect(view.input().value).toBe("Ask ")
    expect(mentioned(view)).toEqual([])
    type(view.input(), "Ask anyway")
    fireEvent.keyDown(view.input(), { key: "Enter" })
    expect(sentRefs(view.sent[0]?.context ?? [])).toEqual([])
  })

  // Guard proof: set the value without `entriesAfterEdit` in the composer's changeValue; the
  // edited token's object is still sent.
  test("leave with their object when an edit breaks the name", async () => {
    const view = renderComposer()
    await pick(view, "Ask @Dana Re", "Dana Reyes")

    type(view.input(), "Ask Dana Reyes about it")
    fireEvent.keyDown(view.input(), { key: "Enter" })

    expect(view.sent.map((message) => message.text)).toEqual(["Ask Dana Reyes about it"])
    expect(sentRefs(view.sent[0]?.context ?? [])).toEqual([])
  })

  // Guard proof: drop the Tab branch that moves through `mentionTypes` in the composer's
  // handleKeyDown; Tab picks the first result instead of keeping to Technician.
  test("keep to one object type with Tab, or a chip, and list it before anything is typed", async () => {
    const view = renderComposer()

    type(view.input(), "Ask @")
    const technician = await view.findByRole("button", { name: "Technician" })
    // Only types a search reads text from are offered.
    expect(view.queryByRole("button", { name: "Reading" })).toBeNull()

    fireEvent.keyDown(view.input(), { key: "Tab" })
    await waitFor(() => expect(technician.getAttribute("aria-pressed")).toBe("true"))
    await view.findByRole("option", { name: /Dana Okafor/ })
    expect(view.searches).toContain("Technician:")

    fireEvent.click(view.getByRole("button", { name: "Work order" }))
    await waitFor(() => expect(view.searches).toContain("WorkOrder:"))
    await waitFor(() => expect(view.queryByRole("option", { name: /Dana/ }) === null).toBe(true))
  })

  // Guard proof: open the picker whenever a mention is typed, as before; the picker stays and
  // Enter does nothing.
  test("give way to a sentence that names nothing, which Enter sends as typed", async () => {
    const view = renderComposer()

    type(view.input(), "Ping @dana about this")
    await waitFor(() => expect(view.searches).toContain(":dana about this"))
    await waitFor(() =>
      expect(
        view.getByRole("listbox", { hidden: true }).closest("[aria-hidden='true']") !== null
      ).toBe(true)
    )
    fireEvent.keyDown(view.input(), { key: "Enter" })

    expect(view.sent.map((message) => message.text)).toEqual(["Ping @dana about this"])
  })

  // Guard proof: drop the `written` check from `offered` in the composer's contextResults; Dana
  // Reyes is offered a second time.
  test("not offer an object the text already names", async () => {
    const view = renderComposer()
    await pick(view, "Ask @Dana Re", "Dana Reyes")

    type(view.input(), "Ask @Dana Reyes and @Dana")

    await waitFor(() => expect(optionTexts(view)).toEqual([expect.stringContaining("Dana Okafor")]))
  })

  test("offer what the reader picked lately before they type", async () => {
    const view = renderComposer()

    type(view.input(), "@Okafor")
    fireEvent.click(await view.findByRole("option", { name: /Dana Okafor/ }))
    type(view.input(), "Ask @")

    expect(await view.findByText("Recent")).toBeDefined()
    expect(view.getByRole("option", { name: /Dana Okafor/ })).toBeDefined()
  })

  // Guard proof: drop forgetRecentContext from useSignOut; whoever signs in next on this browser
  // is offered Dana, whom they may not be allowed to read.
  test("forget what the reader picked when they sign out", async () => {
    const view = renderComposer()
    await pick(view, "Ask @Dana Re", "Dana Reyes")
    expect(readRecentContext().map((recent) => recent.title)).toEqual(["Dana Reyes"])

    client.setConfig({
      fetch: Object.assign(async () => Response.json({}), { preconnect: fetch.preconnect }),
    })
    const reload = spyOn(window.location, "reload").mockImplementation(() => {})
    const { result } = renderHook(() => useSignOut())
    await result.current()
    reload.mockRestore()

    expect(readRecentContext()).toEqual([])
  })
})
