import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import { client, type GetAuthProfileResponse, type GetAuthSessionResponse } from "@sixb/client"
import {
  getAgentOptions,
  getAuthAccessManagementOptionsQueryKey,
  getAuthProfileQueryKey,
  getAuthSessionQueryKey,
  listAuthSessionsQueryKey,
} from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { SectionsProvider, SettingsPersonalPage } from "../src/pages"
import { notify } from "../src/pages/section-page"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

/** A picture that loads at 1600 by 1200, unless it is no picture. */
class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 1600
  naturalHeight = 1200

  set src(url: string) {
    queueMicrotask(() => (unreadable.has(url) ? this.onerror?.() : this.onload?.()))
  }
}
const unreadable = new Set<string>()

const dom = installDom(
  [
    "document",
    "navigator",
    "Node",
    "NodeFilter",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLFormElement",
    "Event",
    "CustomEvent",
    "EventTarget",
    "MouseEvent",
    "KeyboardEvent",
    "FocusEvent",
    "PointerEvent",
    "WheelEvent",
    "DOMRect",
    "MutationObserver",
    "ResizeObserver",
    "DocumentFragment",
    "getComputedStyle",
    "matchMedia",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ],
  { values: { Image: FakeImage } }
)
const apiUrl = "https://api.sixb.test"
const originalConfig = client.getConfig()
let sockets: ReturnType<typeof stubWebSockets> | undefined
client.setConfig({ baseUrl: apiUrl })

// Radix picks its layout effect when it loads, a no-op without a `document`, and its menus and
// dialogs then never mount. It is given React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

// What the canvas was asked to keep of the picture: left, top, width, height.
const cuts: (readonly number[])[] = []
const restores: (() => void)[] = []

beforeAll(() => {
  sockets = stubWebSockets()

  const canvas = dom.HTMLCanvasElement.prototype as unknown as Record<string, unknown>
  canvas.getContext = () => ({
    fillRect: () => {},
    drawImage: (_image: unknown, ...numbers: number[]) => {
      cuts.push(numbers.slice(0, 4))
    },
  })
  canvas.toBlob = (done: (blob: Blob) => void) => done(new Blob(["cut"], { type: "image/webp" }))

  let made = 0
  const createUrl = spyOn(URL, "createObjectURL").mockImplementation((file) => {
    const url = `blob:picture-${++made}`
    if (file instanceof File && !file.type.startsWith("image/")) unreadable.add(url)
    return url
  })
  const revokeUrl = spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  restores.push(
    () => createUrl.mockRestore(),
    () => revokeUrl.mockRestore()
  )
})

afterEach(async () => {
  // A dialog's focus scope lets go a tick after it unmounts: unmount while the window is there.
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
  cuts.length = 0
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
  for (const restore of restores) restore()
})

const uploadedUrl = `${apiUrl}/api/avatars/user-1/new.webp`

function sessionOf(avatarUrl?: string): GetAuthSessionResponse {
  return {
    authenticated: true,
    user: {
      id: "user-1",
      email: "morgan@example.com",
      displayName: "Morgan Reyes",
      groupIds: [],
      ...(avatarUrl ? { avatarUrl } : {}),
    },
    access: {
      console: false,
      logs: false,
      members: false,
      serviceAccounts: false,
      usage: false,
      activity: false,
      branches: false,
    },
    session: { id: "session-1", expiresAt: "2026-10-15T00:00:00.000Z" },
  }
}

function profileOf(
  avatarUrl?: string,
  managedFields: GetAuthProfileResponse["managedFields"] = []
): GetAuthProfileResponse {
  return {
    profile: {
      id: "user-1",
      email: "morgan@example.com",
      displayName: "Morgan Reyes",
      status: "active",
      attributes: {},
      ...(avatarUrl ? { avatarUrl } : {}),
    },
    managedFields,
  }
}

function renderPersonal(
  input: {
    readonly avatarUrl?: string
    readonly managedFields?: GetAuthProfileResponse["managedFields"]
  } = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), sessionOf(input.avatarUrl))
  queryClient.setQueryData(
    getAuthProfileQueryKey(),
    profileOf(input.avatarUrl, input.managedFields)
  )
  queryClient.setQueryData(getAuthAccessManagementOptionsQueryKey(), { groups: [] })
  queryClient.setQueryData(listAuthSessionsQueryKey(), { sessions: [] })
  queryClient.setQueryData([...getAgentOptions().queryKey], null)

  return render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={["/settings/personal"]}>
          <SettingsPersonalPage />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
}

/** A server that holds one picture, and what it was asked to change. */
function serveProfile(options: { readonly avatarUrl?: string; readonly failures?: number } = {}) {
  let avatarUrl = options.avatarUrl
  let failures = options.failures ?? 0
  const changes: string[] = []

  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.method === "GET") return Response.json(sessionOf(avatarUrl))

    const body = await request.text()
    changes.push(`${request.method} ${body}`)
    if (failures-- > 0) return new Response(null, { status: 503 })
    avatarUrl = request.method === "PUT" ? uploadedUrl : undefined
    return Response.json(profileOf(avatarUrl))
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
  return changes
}

const photo = () => new File(["photo"], "me.jpg", { type: "image/jpeg" })

function choose(view: ReturnType<typeof renderPersonal>, file: File) {
  const input = view.getByLabelText("Picture file")
  Object.defineProperty(input, "files", { configurable: true, value: [file] })
  fireEvent.change(input)
}

describe("your picture on Settings › Personal", () => {
  test("you choose a picture, position it, and it shows", async () => {
    const changes = serveProfile()
    const view = renderPersonal()
    expect(view.getByRole("button", { name: "Add a picture" })).toBeDefined()

    choose(view, photo())
    fireEvent.keyDown(await view.findByRole("application"), { key: "ArrowLeft", shiftKey: true })
    fireEvent.click(view.getByRole("button", { name: "Save" }))

    const button = await view.findByRole("button", { name: "Change your picture" })
    expect(button.querySelector("img")?.getAttribute("src")).toBe(uploadedUrl)
    // The largest square of 1600 by 1200, a tenth of its side right of the middle.
    expect(cuts).toEqual([[320, 0, 1200, 1200]])
    expect(changes).toEqual(["PUT cut"])
    await waitFor(() => expect(view.queryByRole("application") === null).toBe(true))
  })

  // Removal proof: drop the `failure` from the cropper; nothing says why the dialog stays.
  test("a save that fails keeps your crop, says so, and can be tried again", async () => {
    const changes = serveProfile({ failures: 1 })
    const view = renderPersonal()

    choose(view, photo())
    fireEvent.keyDown(await view.findByRole("application"), { key: "ArrowLeft", shiftKey: true })
    fireEvent.click(view.getByRole("button", { name: "Save" }))
    expect((await view.findByRole("alert")).textContent).toContain("Could not save your picture")

    fireEvent.click(view.getByRole("button", { name: "Save" }))
    await view.findByRole("button", { name: "Change your picture" })
    expect(cuts).toEqual([
      [320, 0, 1200, 1200],
      [320, 0, 1200, 1200],
    ])
    expect(changes).toEqual(["PUT cut", "PUT cut"])
  })

  test("a file that is no picture is refused without a dialog", async () => {
    serveProfile()
    const errors = spyOn(notify, "error")
    const view = renderPersonal()

    try {
      choose(view, new File(["hello"], "notes.txt", { type: "text/plain" }))

      await waitFor(() =>
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("can't be opened as a picture"))
      )
      expect(view.queryByRole("application") === null).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  test("a picture dropped on your profile is chosen too", async () => {
    serveProfile()
    const view = renderPersonal()
    const name = view.getByText("Morgan Reyes")
    const dataTransfer = { types: ["Files"], files: [photo()], dropEffect: "none" }

    fireEvent.dragOver(name, { dataTransfer })
    expect(view.getByText("Drop your new picture here")).toBeDefined()
    fireEvent.drop(name, { dataTransfer })

    expect(await view.findByRole("application")).toBeDefined()
    expect(view.queryByText("Drop your new picture here") === null).toBe(true)
  })

  // Removal proof: read the picture after it is removed; its URL then answers 404, with no Undo.
  test("you remove your picture, and can take that back", async () => {
    const changes = serveProfile({ avatarUrl: uploadedUrl })
    const undoable = spyOn(notify, "undoable")
    const fetched = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          new Response(changes.length === 0 ? "kept" : null, {
            status: changes.length === 0 ? 200 : 404,
          }),
        { preconnect: fetch.preconnect }
      )
    )
    const view = renderPersonal({ avatarUrl: uploadedUrl })

    try {
      fireEvent.keyDown(view.getByRole("button", { name: "Change your picture" }), { key: "Enter" })
      fireEvent.click(await view.findByRole("menuitem", { name: "Remove picture" }))

      expect(await view.findByRole("button", { name: "Add a picture" })).toBeDefined()
      expect(changes).toEqual(['PATCH {"avatarUrl":null}'])

      await waitFor(() => expect(undoable).toHaveBeenCalled())
      undoable.mock.calls[0]?.[1].onUndo()
      expect(await view.findByRole("button", { name: "Change your picture" })).toBeDefined()
      expect(changes.at(-1)).toBe("PUT kept")
    } finally {
      undoable.mockRestore()
      fetched.mockRestore()
    }
  })

  // Removal proof: drop `!pictureManaged` from pictureEditable; the button shows.
  test("a picture your identity provider sets stays read-only, and says where it comes from", () => {
    const view = renderPersonal({
      avatarUrl: "https://idp.example/morgan.png",
      managedFields: ["avatarUrl"],
    })

    expect(view.queryByRole("button", { name: /picture/ }) === null).toBe(true)
    expect(view.queryByLabelText("Picture file") === null).toBe(true)
    expect(view.getByText(/Your picture comes from your identity provider/)).toBeDefined()
    expect(view.getByRole("button", { name: "Edit your name" })).toBeDefined()
  })
})
