import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { client } from "@sixb/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, waitFor } from "@testing-library/react"
import { type ReactNode, useState } from "react"
import { GroupField } from "../src/pages/console/ontology/components/group-picker"
import { installDom } from "./helpers/dom"

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Event",
  "EventTarget",
  "MutationObserver",
  "getComputedStyle",
])

const originalConfig = client.getConfig()
client.setConfig({ baseUrl: "https://api.sixb.test" })

afterEach(() => {
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
})

function serveGroups(respond: () => Response) {
  requests = 0
  client.setConfig({
    fetch: (async () => {
      requests += 1
      return respond()
    }) as unknown as typeof fetch,
  })
}

/** What the last served requests were for. */
let requests = 0

const groups = () =>
  Response.json({ groups: [{ id: "field" }, { id: "support", label: "Customer support" }] })
const denied = () =>
  Response.json({ error: "[Sixb] Principal 'usr_1' is not allowed." }, { status: 403 })

/** A field that keeps its own value, as the forms do, and shows it. */
function renderField(many: boolean, initial: string) {
  function Field() {
    const [value, setValue] = useState(initial)
    return (
      <>
        <GroupField many={many} id="team" aria-label="team" value={value} onChange={setValue} />
        <button type="button" onClick={() => setValue("")}>
          Reset
        </button>
        <output>{value}</output>
      </>
    )
  }
  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
  )
  const view = render(<Field />, { wrapper })
  return { view, value: () => view.container.querySelector("output")?.textContent }
}

function type(input: HTMLInputElement, text: string) {
  // React reads typing from focus and key events around the input.
  fireEvent.focusIn(input)
  fireEvent.input(input, { target: { value: text } })
  fireEvent.keyUp(input, { key: text.at(-1) ?? "Backspace" })
}

describe("the group field", () => {
  test("labels the chosen group", async () => {
    serveGroups(groups)
    const { view } = renderField(false, "support")

    await waitFor(() => expect(view.getByRole("combobox").textContent).toBe("Customer support"))
  })

  test("toggles several groups, keeping a removed one until it is taken out", async () => {
    serveGroups(groups)
    const { view, value } = renderField(true, '["retired"]')

    // A `<label>` cannot name a group of buttons: the field names itself.
    expect(view.getByRole("group", { name: "team" })).toBeDefined()

    fireEvent.click(await view.findByRole("button", { name: /Customer support/ }))
    fireEvent.click(view.getByRole("button", { name: /Field/i }))
    expect(value()).toBe('["retired","support","field"]')

    fireEvent.click(view.getByRole("button", { name: /retired/ }))
    fireEvent.click(view.getByRole("button", { name: /Field/i }))
    expect(value()).toBe('["support"]')

    // Emptied on purpose, which is not the same as left alone.
    fireEvent.click(view.getByRole("button", { name: /Customer support/ }))
    expect(value()).toBe("[]")
  })

  test("takes typed ids without access to the project's groups", async () => {
    serveGroups(denied)
    const { view, value } = renderField(true, "")

    const input = await waitFor(
      () => view.getByPlaceholderText("Group IDs, separated by commas") as HTMLInputElement
    )
    type(input, "support, ")
    expect(input.value).toBe("support, ")
    expect(value()).toBe('["support"]')

    type(input, "support, field")
    expect(value()).toBe('["support","field"]')
    type(input, "")
    expect(value()).toBe("")

    // Reset by its form, as when it is set to null: it never shows ids it would not send.
    type(input, "support")
    fireEvent.click(view.getByRole("button", { name: "Reset" }))
    expect(input.value).toBe("")
  })

  test("asks once, a refusal included, however many fields mount", async () => {
    for (const respond of [groups, denied]) {
      serveGroups(respond)
      const queryClient = new QueryClient()
      const field = () =>
        render(
          <QueryClientProvider client={queryClient}>
            <GroupField many={false} id="team" aria-label="team" value="x" onChange={() => {}} />
          </QueryClientProvider>
        )
      const first = field()
      await waitFor(() =>
        expect(queryClient.getQueryState(["project-groups"])?.status).toBe("success")
      )
      first.unmount()
      field().unmount()
      expect(requests).toBe(1)
    }
  })
})
