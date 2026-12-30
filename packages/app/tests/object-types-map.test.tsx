import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { client, type ListObjectTypesResponse } from "@sixb/client"
import {
  getAuthSessionQueryKey,
  listObjectTypesQueryKey,
  objectCountQueryKey,
} from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { ConsoleGraphRedirect, ConsoleObjectTypesPage, SectionsProvider } from "../src/pages"
import { installDom } from "./helpers/dom"

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "matchMedia",
])
const originalConfig = client.getConfig()
client.setConfig({ baseUrl: "https://api.sixb.test" })

afterEach(cleanup)
afterAll(() => client.setConfig(originalConfig))

type ObjectType = ListObjectTypesResponse[number]

function type(id: string, folder: string, links: Record<string, string> = {}): ObjectType {
  return {
    id,
    name: id.replace(/([a-z])([A-Z])/g, "$1 $2"),
    description: `What ${id} is.`,
    folder,
    properties: [],
    actions: [],
    links: Object.entries(links).map(([name, targetObjectTypeId]) => ({
      id: name,
      name,
      targetObjectTypeId,
      cardinality: "one",
    })),
  }
}

const types = [
  type("Contract", "contracts", { client: "Organization" }),
  type("ContractVersion", "contracts", { contract: "Contract" }),
  type("Organization", "network"),
  type("Note", "notes", { about: "*" }),
]

function openMap(query = "") {
  return open(`/console/object-types?view=map${query}`)
}

function open(address: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), { authenticated: false, authEnabled: false })
  queryClient.setQueryData(listObjectTypesQueryKey(), types)
  queryClient.setQueryData(objectCountQueryKey(), 1234)
  for (const { id } of types) {
    queryClient.setQueryData(objectCountQueryKey({ query: { objectTypeId: id } }), 20)
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[address]}>
        <SectionsProvider>
          <Routes>
            <Route path="/console/object-types" element={<ConsoleObjectTypesPage />} />
            <Route path="/console/graph" element={<ConsoleGraphRedirect />} />
          </Routes>
          <Address />
        </SectionsProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/** React sees typing through a keyup: it loaded before the window, so it does without `input`. */
function search(field: HTMLElement, value: string) {
  fireEvent.focusIn(field)
  fireEvent.input(field, { target: { value } })
  fireEvent.keyUp(field, { key: value.at(-1) })
}

function Address() {
  const { pathname, search } = useLocation()
  return <output data-testid="address">{`${pathname}${search}`}</output>
}

describe("the object types map", () => {
  test("shows every type, and a type's links once it is pointed at", () => {
    const page = openMap()
    expect(page.getByText("4 types, 3 links, 1,234 objects")).toBeDefined()

    fireEvent.pointerEnter(page.getByRole("link", { name: "Organization" }), {
      pointerType: "mouse",
    })
    expect(page.getByText("What Organization is.")).toBeDefined()
    // The contract's link says more than the type it reaches, so it takes the count's place.
    expect(page.getByRole("link", { name: "Contract" }).textContent).toBe("ContractClient")
    expect(page.getByRole("link", { name: "Contract Version" }).textContent).toBe("Version20")
  })

  test("finds a type by name and opens the first match", () => {
    const page = openMap("&type=Note")
    const find = page.getByRole("textbox", { name: "Find a type" })

    search(find, "nothing")
    expect(page.getByText("No type matches “nothing”.")).toBeDefined()

    search(find, "version")
    fireEvent.submit(find)
    expect(page.getByTestId("address").textContent).toBe(
      "/console/object-types?view=map&type=ContractVersion"
    )
    // The way there stays in the header, so the type it started from is one click back.
    expect(page.getByRole("navigation", { name: "Object types" }).textContent).toBe(
      "Object types›Note›Contract Version"
    )
  })

  test("shows one type with what links to it on one side and what it links to on the other", () => {
    const page = openMap("&type=Contract")

    const sideOf = (title: string) =>
      page.getByRole("heading", { name: title }).parentElement?.textContent
    // A note may be about any type, so it links here too.
    expect(sideOf("Links here")).toBe("Links hereContractsContract VersionNoteAbout")
    expect(sideOf("Links to")).toBe("Links toOrganizationClient")
  })

  test("opens from an address of the graph it replaces, on the same type", () => {
    expect(open("/console/graph?type=Contract").getByTestId("address").textContent).toBe(
      "/console/object-types?view=map&type=Contract"
    )
  })

  test("says when no type has the address's id", () => {
    expect(openMap("&type=Gone").getByText("Not found")).toBeDefined()
  })
})
