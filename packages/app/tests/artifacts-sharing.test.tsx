import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"
import {
  client,
  type GetArtifactResponse,
  type GetArtifactSharingResponse,
  type GetArtifactVersionResponse,
} from "@sixb/client"
import {
  getArtifactQueryKey,
  getArtifactSharingQueryKey,
  getArtifactVersionQueryKey,
  getAuthAccessManagementOptionsQueryKey,
  getAuthSessionQueryKey,
} from "@sixb/client/hooks"
import { LocaleProvider } from "@sixb/ui/lib/i18n"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { type ReactNode, useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { ThreadArtifactsMenu } from "../src/agent/components/thread-artifacts-menu"
import { artifactFileSource } from "../src/artifacts/file-source"
import type { ViewerChrome, ViewerTab } from "../src/artifacts/header-parts"
import { ArtifactPeopleContext } from "../src/artifacts/people"
import { ArtifactEmbed } from "../src/artifacts/references/references"
import { Viewer } from "../src/artifacts/viewer"
import { keepSharedSession } from "../src/shared-session"
import { installDom } from "./helpers/dom"

installDom([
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
  "FocusEvent",
  "PointerEvent",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "location",
])

const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })

// Radix picks its layout effect when it loads, a no-op without a `document`, and its menus and
// dialogs then never mount. It is given React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

afterEach(async () => {
  // A dialog's focus scope lets go a tick after it unmounts: unmount while the window is there.
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
})

const ARTIFACT_ID = "art_sh4r3d0001"
const alice = { type: "user", id: "usr_alice" } as const
const bob = { type: "user", id: "usr_bob" } as const
const at = "2026-10-21T09:00:00.000Z"

type Access = GetArtifactResponse["access"]
type Kind = GetArtifactResponse["artifact"]["kind"]

/** Bob reads Alice's artifact, shared with him through a conversation, with the access given. */
function sharedArtifact(kind: Kind, access: Access): QueryClient {
  const queries = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } },
  })
  queries.setQueryData(getAuthSessionQueryKey(), {
    authenticated: true,
    authEnabled: true,
    user: { id: bob.id, email: "bob@example.com", displayName: "Bob Durand", groupIds: [] },
  })

  queries.setQueryData(getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
    artifact: {
      id: ARTIFACT_ID,
      projectId: "proj",
      kind,
      title: "Regions",
      owner: alice,
      latestVersion: 3,
      revision: 3,
      createdAt: at,
      updatedAt: at,
    },
    versions: [
      // The current version, which Bob last wrote; Alice created version 2, the system version 1.
      {
        version: 3,
        revision: 3,
        frozen: false,
        title: "Regions",
        author: bob,
        createdAt: "2026-10-21T10:30:00.000Z",
        updatedAt: "2026-10-21T11:00:00.000Z",
      },
      {
        version: 2,
        revision: 2,
        frozen: true,
        title: "Regions",
        author: bob,
        createdAt: "2026-10-21T09:00:00.000Z",
        updatedAt: "2026-10-21T10:00:00.000Z",
        frozenAt: "2026-10-21T10:30:00.000Z",
        frozenBy: alice,
      },
      {
        version: 1,
        revision: 1,
        frozen: true,
        title: "Regions",
        author: { type: "system", id: "system" },
        createdAt: at,
        updatedAt: at,
        frozenAt: at,
        frozenBy: { type: "system", id: "system" },
      },
    ],
    access,
  } satisfies GetArtifactResponse)

  const texts: Record<string, string> =
    kind === "sheet"
      ? {
          "workbook.json": JSON.stringify({
            sheets: [{ name: "Regions", columns: { Visits: "number" } }],
          }),
          "sheets/Regions.csv": "Region,Visits\nNorth,1284\nSouth,1107\n",
        }
      : { "index.html": "<h1>Planner</h1>" }
  const files = Object.entries(texts).map(([path, text]) => ({
    path,
    file: {
      blobId: `blob_${path}`,
      digest: `sha256:${"0".repeat(64)}`,
      sizeBytes: text.length,
      mediaType: path.endsWith(".csv") ? "text/csv" : "application/json",
    },
  }))
  queries.setQueryData(
    getArtifactVersionQueryKey({ path: { artifactId: ARTIFACT_ID, version: "3" } }),
    {
      artifactId: ARTIFACT_ID,
      version: 3,
      title: "Regions",
      entry: kind === "sheet" ? "workbook.json" : "index.html",
      files,
      outline:
        kind === "sheet"
          ? { kind: "sheet", sheets: [], charts: [] }
          : { kind: "page", title: "Planner" },
      references: [],
      author: bob,
      createdAt: "2026-10-21T10:30:00.000Z",
      updatedAt: "2026-10-21T11:00:00.000Z",
      revision: 3,
      frozen: false,
    } satisfies GetArtifactVersionResponse
  )
  for (const file of files) {
    const source = artifactFileSource({
      artifactId: ARTIFACT_ID,
      version: 3,
      ...file,
      fileRef: file.file,
    })
    queries.setQueryData([...source.queryKey, "text"], texts[file.path])
  }

  return queries
}

/** What the API was asked, and what it answers. */
function stubApi(answer: (url: URL, method: string) => Response | undefined) {
  const requests: string[] = []
  client.setConfig({
    fetch: Object.assign(
      async (input: Request) => {
        const url = new URL(input.url)
        requests.push(`${input.method} ${url.pathname}${url.search}`)
        if (url.pathname === "/api/files") {
          return Response.json(
            {
              blobId: "blob_new",
              digest: `sha256:${"1".repeat(64)}`,
              sizeBytes: 1,
              mediaType: "text/csv",
            },
            { status: 201 }
          )
        }

        return answer(url, input.method) ?? Response.json({ error: "Not found" }, { status: 404 })
      },
      { preconnect: globalThis.fetch.preconnect }
    ) as unknown as typeof fetch,
  })
  return requests
}

function Wrap({
  queries,
  locale,
  children,
}: {
  readonly queries: QueryClient
  readonly locale?: string
  readonly children: ReactNode
}) {
  return (
    <QueryClientProvider client={queries}>
      <LocaleProvider {...(locale ? { locale } : {})}>
        <MemoryRouter>{children}</MemoryRouter>
      </LocaleProvider>
    </QueryClientProvider>
  )
}

function viewer(queries: QueryClient, chrome: ViewerChrome = {}) {
  // The conversation names Alice; Bob, the reader, is "You".
  const people = (author: { readonly id: string }) =>
    author.id === alice.id ? "Alice Martin" : undefined

  return render(
    <Wrap queries={queries}>
      <ArtifactPeopleContext.Provider value={people}>
        <Viewer
          target={{ type: "artifact", artifactId: ARTIFACT_ID }}
          onTargetChange={() => {}}
          chrome={chrome}
        />
      </ArtifactPeopleContext.Provider>
    </Wrap>
  )
}

/** The viewer as one of the panel's tabs, its actions at the end of a row of their own. */
function inTab(tab: Partial<ViewerTab> = {}): ViewerChrome {
  const actions = document.createElement("div")
  document.body.append(actions)
  return {
    tab: { actions, narrow: false, onDraft: () => {}, onDeleted: () => {}, ...tab },
  }
}

/** Opens a Radix menu the way a pointer does. */
async function openMenu(trigger: HTMLElement) {
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  })
}

function typeInto(input: HTMLElement, value: string) {
  let prototype: object | null = Object.getPrototypeOf(input)
  while (prototype && !Object.getOwnPropertyDescriptor(prototype, "value")) {
    prototype = Object.getPrototypeOf(prototype)
  }
  if (!prototype) throw new Error("Expected an input.")

  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value)
  fireEvent.keyUp(input, { key: value.at(-1) ?? "" })
}

describe("an artifact shared in a conversation", () => {
  test("is edited by its owner and participants, and only read by an observer", () => {
    // Reproduce by letting any access publish in useArtifactEdit: the observer gets Edit too.
    for (const chrome of [{}, inTab()]) {
      for (const [access, editable] of [
        ["owner", true],
        ["update", true],
        ["read", false],
      ] as const) {
        const ui = viewer(sharedArtifact("sheet", access), chrome)
        expect(ui.queryByRole("button", { name: "Edit" }) !== null).toBe(editable)
        ui.unmount()
      }
    }
  })

  test("is deleted by its owner only", async () => {
    // Reproduce by offering Delete for any access in ArtifactMenu: a participant's sheet gets a
    // More menu. In a tab, do the same in MoreMenu: theirs has Delete in it.
    for (const access of ["update", "read"] as const) {
      const page = viewer(sharedArtifact("sheet", access))
      expect(page.queryByRole("button", { name: "More" })).toBeNull()
      page.unmount()

      const tab = viewer(sharedArtifact("sheet", access), inTab())
      await openMenu(tab.getByRole("button", { name: "More" }))
      expect(await tab.findByRole("menuitem", { name: /^Versions/ })).toBeDefined()
      expect(tab.queryByRole("menuitem", { name: /^Delete/ })).toBeNull()
      tab.unmount()
    }
  })

  for (const place of ["page", "tab"] as const) {
    test(`is deleted after asking, and its ${place} is left`, async () => {
      const requests = stubApi((url, method) =>
        method === "DELETE" && url.pathname === `/api/artifacts/${ARTIFACT_ID}`
          ? Response.json({ deleted: true })
          : undefined
      )
      const left = mock(() => {})
      const chrome = place === "page" ? { onBack: left } : inTab({ onDeleted: left })
      const ui = viewer(sharedArtifact("sheet", "owner"), chrome)

      await openMenu(ui.getByRole("button", { name: "More" }))
      await act(async () => {
        fireEvent.click(await ui.findByRole("menuitem", { name: /^Delete/ }))
      })

      const dialog = await ui.findByRole("alertdialog")
      expect(within(dialog).getByText("Delete “Regions”?")).toBeDefined()
      expect(requests).toEqual([])

      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }))
      })
      await waitFor(() => expect(left).toHaveBeenCalledTimes(1))
      expect(requests).toEqual([`DELETE /api/artifacts/${ARTIFACT_ID}`])
    })
  }

  test("names who wrote the current version and who created each other: the reader as you, the conversation's people by name", async () => {
    // Reproduce by naming each version's last writer: version 2 reads Bob, who wrote it, not
    // Alice, who created it.
    const ui = viewer(sharedArtifact("sheet", "update"))
    await openMenu(ui.getByRole("button", { name: "Current · Versions" }))

    const items = (await ui.findAllByRole("menuitemradio")).map((item) => item.textContent ?? "")
    expect(items).toHaveLength(3)
    expect(items[0]).toStartWith("CurrentBDEdited by you · Oct 21")
    expect(items[1]).toStartWith("Version 2AMCreated by Alice Martin · Oct 21")
    // The system is nobody the reader knows: its version says only when.
    expect(items[2]).toStartWith("Version 1Created Oct 21")
  })

  test("keeps no data for an observer, who has nothing to reset", () => {
    // Reproduce by dropping `access !== "read"` from ArtifactMenu: the observer's page gets More.
    for (const [access, more] of [
      ["update", true],
      ["read", false],
    ] as const) {
      const queries = sharedArtifact("page", access)
      queries.setQueryData(["artifact-state", ARTIFACT_ID], new Map([["crew", 12]]))
      const ui = viewer(queries)
      expect(ui.queryByRole("button", { name: "More" }) !== null).toBe(more)
      ui.unmount()
    }
  })

  test("tells a participant who saves that everyone in the conversation sees it", async () => {
    // Reproduce by never setting savedShared in useArtifactEdit: the save says nothing.
    for (const [access, says] of [
      ["update", true],
      ["owner", false],
    ] as const) {
      stubApi((url) =>
        url.pathname === `/api/artifacts/${ARTIFACT_ID}/content`
          ? Response.json({
              artifact: {},
              version: {
                artifactId: ARTIFACT_ID,
                version: 3,
                revision: 4,
                frozen: false,
                title: "Regions",
                entry: "workbook.json",
                files: [],
                outline: { kind: "sheet", sheets: [], charts: [] },
                references: [],
                author: bob,
                createdAt: "2026-10-21T10:30:00.000Z",
                updatedAt: "2026-10-21T12:00:00.000Z",
              },
            })
          : undefined
      )
      const ui = viewer(sharedArtifact("sheet", access))

      await act(async () => {
        fireEvent.click(ui.getByRole("button", { name: "Edit" }))
      })
      const cell = ui.container.querySelector('[role="grid"] [data-row="1"][data-column="1"]')
      await act(async () => {
        fireEvent.doubleClick(cell as Element)
      })
      const input = ui.container.querySelector('[role="grid"] input') as HTMLInputElement
      await act(async () => typeInto(input, "1300"))
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" })
      })
      await act(async () => {
        fireEvent.click(ui.getByRole("button", { name: "Save" }))
      })

      await waitFor(() => expect(ui.queryByRole("button", { name: "Save" }) === null).toBe(true))
      const status = ui.queryByText("Saved — everyone in this conversation sees it.")
      expect(status !== null).toBe(says)
      ui.unmount()
    }
  })

  test("is said to be not shared, calmly, where the reader can't open it", async () => {
    // Reproduce by dropping `notShared` from Pending: the embed reads "Unavailable".
    stubApi((url) =>
      url.pathname.startsWith("/api/artifacts/art_pr1vat3000")
        ? Response.json({ error: "Not shared", code: "not_shared" }, { status: 403 })
        : undefined
    )
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const ui = render(
      <Wrap queries={queries}>
        <ArtifactEmbed address="artifact:art_pr1vat3000" caption="Margins" />
        <div data-testid="slide" style={{ width: 400, height: 300 }}>
          <ArtifactEmbed address="artifact:art_pr1vat3000" caption="" fill />
        </div>
        <ArtifactEmbed address="artifact:art_g0n3000000" caption="Gone" />
      </Wrap>
    )
    await waitFor(() => expect(ui.getAllByText("Not shared in this conversation")).toHaveLength(2))
    expect(ui.getAllByText("It belongs to someone who hasn't shared it here.")).toHaveLength(2)
    // An artifact that no longer exists is another matter.
    expect(ui.getByText("Unavailable")).toBeDefined()

    const opened = render(
      <Wrap queries={queries}>
        <Viewer
          target={{ type: "artifact", artifactId: "art_pr1vat3000" }}
          onTargetChange={() => {}}
        />
      </Wrap>
    )
    expect(await opened.findByText("This artifact isn't shared with you")).toBeDefined()
  })

  test("says so in French too", async () => {
    stubApi(() => Response.json({ error: "Not shared", code: "not_shared" }, { status: 403 }))
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const ui = render(
      <Wrap queries={queries} locale="fr">
        <ArtifactEmbed address="artifact:art_pr1vat3000" caption="Marges" />
      </Wrap>
    )
    expect(await ui.findByText("Non partagé dans cette conversation")).toBeDefined()
  })
})

describe("a conversation's artifacts menu", () => {
  test("names a created version, and leaves the current one unnamed", async () => {
    // The current version changes in place. Reproduce by naming every latest version: the
    // current one reads v3.
    for (const [frozen, detail] of [
      [true, "Sheet · v3"],
      [false, "Sheet"],
    ] as const) {
      const requests = stubApi((url) =>
        url.pathname === "/api/artifacts"
          ? Response.json({
              artifacts: [
                {
                  id: ARTIFACT_ID,
                  projectId: "proj",
                  kind: "sheet",
                  title: "Regions",
                  owner: alice,
                  latestVersion: 3,
                  revision: 3,
                  createdAt: at,
                  updatedAt: at,
                },
              ],
              hasMore: false,
            })
          : url.pathname === `/api/artifacts/${ARTIFACT_ID}/versions/3`
            ? Response.json({
                artifactId: ARTIFACT_ID,
                version: 3,
                revision: 3,
                frozen,
                title: "Regions",
                entry: "workbook.json",
                files: [],
                outline: { kind: "sheet", sheets: [], charts: [] },
                references: [],
                author: alice,
                createdAt: at,
                updatedAt: at,
              })
            : undefined
      )
      const ui = render(
        <Wrap queries={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ThreadArtifactsMenu threadId="thr_1" onOpen={() => {}} withGallery={false} />
        </Wrap>
      )
      await openMenu(await ui.findByRole("button", { name: "1 artifact in this conversation" }))
      const item = await ui.findByRole("menuitem", { name: /Regions/ })
      // Once its latest version is read, it says what it is.
      await waitFor(() =>
        expect(requests).toContain(`GET /api/artifacts/${ARTIFACT_ID}/versions/3`)
      )
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(item.textContent).toBe(`Regions${detail}`)
      ui.unmount()
    }
  })

  test("opens an artifact where there is no panel, as an observer's header does", async () => {
    // Reproduce by dropping `onOpen ??` from ThreadArtifactsMenu: outside a panel it shows nothing.
    const requests = stubApi((url) =>
      url.pathname === "/api/artifacts"
        ? Response.json({
            artifacts: [
              {
                id: ARTIFACT_ID,
                projectId: "proj",
                kind: "sheet",
                title: "Regions",
                owner: alice,
                latestVersion: 3,
                createdAt: at,
                updatedAt: at,
              },
            ],
            hasMore: false,
          })
        : undefined
    )
    const opened = mock((_target: unknown) => {})
    const ui = render(
      <Wrap queries={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThreadArtifactsMenu threadId="thr_1" onOpen={opened} withGallery={false} />
      </Wrap>
    )

    await openMenu(await ui.findByRole("button", { name: "1 artifact in this conversation" }))
    await act(async () => {
      fireEvent.click(await ui.findByRole("menuitem", { name: /Regions/ }))
    })
    expect(opened).toHaveBeenCalledWith({ type: "artifact", artifactId: ARTIFACT_ID })
    expect(requests[0]).toBe("GET /api/artifacts?thread=thr_1")
    // An observer's gallery holds none of these: no way to it.
    expect(ui.queryByRole("menuitem", { name: "All artifacts" })).toBeNull()
  })
})

describe("the version menu", () => {
  /** What the API was asked, with each request's body, and what it answers. */
  function recordApi(answer: (url: URL, method: string) => Response | undefined) {
    const requests: { readonly call: string; readonly body: unknown }[] = []
    client.setConfig({
      fetch: Object.assign(
        async (input: Request) => {
          const url = new URL(input.url)
          const body = input.method === "GET" ? undefined : await input.json().catch(() => null)
          requests.push({ call: `${input.method} ${url.pathname}`, body })
          return answer(url, input.method) ?? Response.json({ error: "Not found" }, { status: 404 })
        },
        { preconnect: globalThis.fetch.preconnect }
      ) as unknown as typeof fetch,
    })
    return requests
  }

  const turn = {
    artifactId: ARTIFACT_ID,
    revision: 2,
    version: 3,
    frozen: false,
    title: "Regions",
    author: bob,
    origin: { threadId: "thr_1", runId: "run_1" },
    updatedAt: "2026-10-21T10:45:00.000Z",
    reason: "turn" as const,
    turnRunId: "run_1",
    createdAt: "2026-10-21T10:50:00.000Z",
  }

  test("creates a version from the current one, from the revision the reader saw", async () => {
    // Reproduce by freezing without baseRevision: a change made meanwhile would be frozen unseen.
    const requests = recordApi((url) =>
      url.pathname === `/api/artifacts/${ARTIFACT_ID}/freeze`
        ? Response.json({ artifact: {}, version: { version: 3 } })
        : undefined
    )
    const ui = viewer(sharedArtifact("sheet", "update"))
    await openMenu(ui.getByRole("button", { name: "Current · Versions" }))

    const create = await ui.findByRole("menuitem", { name: /Create version/ })
    expect(create.textContent).toContain("Keep what it holds now as version 3.")
    await act(async () => {
      fireEvent.click(create)
    })

    await waitFor(() => expect(ui.getByRole("status").textContent).toBe("Version 3 created"))
    // Said on a phone too, under the header. The test DOM applies no container queries, so this
    // reads the classes: reproduce by hiding the status below the md width, as it once was.
    expect(ui.getByRole("status").className.split(" ")).not.toContain("hidden")
    expect(requests).toContainEqual({
      call: `POST /api/artifacts/${ARTIFACT_ID}/freeze`,
      body: { baseRevision: 3 },
    })
  })

  test("creates nothing when the latest version is already created, and nothing for an observer", async () => {
    // Reproduce by enabling Create version whatever the latest: it would freeze nothing new.
    const created = sharedArtifact("sheet", "update")
    const detail = created.getQueryData<GetArtifactResponse>(
      getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } })
    ) as GetArtifactResponse
    created.setQueryData(getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
      ...detail,
      versions: detail.versions.map((entry) =>
        entry.version === 3
          ? { ...entry, frozen: true, frozenAt: entry.updatedAt, frozenBy: bob }
          : entry
      ),
    })
    const ui = viewer(created)
    await openMenu(ui.getByRole("button", { name: "Current · Versions" }))
    const create = await ui.findByRole("menuitem", { name: /Create version/ })
    expect(create.getAttribute("aria-disabled")).toBe("true")
    expect(create.textContent).toContain("Nothing changed since version 3.")
    ui.unmount()

    const observer = viewer(sharedArtifact("sheet", "read"))
    await openMenu(observer.getByRole("button", { name: "Current · Versions" }))
    await observer.findAllByRole("menuitemradio")
    expect(observer.queryByRole("menuitem", { name: /Create version/ })).toBeNull()
    expect(observer.queryByRole("group", { name: "Restore" })).toBeNull()
  })

  test("restores a point after asking, from the revision the reader saw, and says when it changed", async () => {
    // Reproduce by restoring without baseRevision: a change made meanwhile would be replaced unseen.
    let moved = false
    const requests = recordApi((url, method) => {
      const points = `/api/artifacts/${ARTIFACT_ID}/restore-points`
      const versions = `/api/artifacts/${ARTIFACT_ID}/versions`
      if (url.pathname === points) return Response.json({ restorePoints: [turn] })
      if (url.pathname === `${versions}/r2` && method === "GET") {
        return Response.json({
          ...turn,
          entry: "workbook.json",
          files: [],
          outline: { kind: "sheet", sheets: [], charts: [] },
          references: [],
        })
      }
      if (url.pathname === `${versions}/r2/restore`) {
        return moved
          ? Response.json(
              {
                error: "moved",
                code: "artifact_moved",
                latest: { version: 3, revision: 5, author: alice },
              },
              { status: 409 }
            )
          : Response.json({ artifact: {}, version: { version: 3 } })
      }
      return undefined
    })

    const restore = async () => {
      const ui = viewer(sharedArtifact("sheet", "update"))
      await openMenu(ui.getByRole("button", { name: "Current · Versions" }))
      const point = await ui.findByRole("menuitem", { name: /Before the agent's turn/ })
      await act(async () => {
        fireEvent.click(point)
      })
      const dialog = await ui.findByRole("alertdialog")
      expect(dialog.textContent).toContain("Restore “Before the agent's turn”")
      expect(dialog.textContent).toContain("It held “Regions”, as the agent left it.")
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }))
      })
      return ui
    }

    const ui = await restore()
    await waitFor(() => expect(ui.queryByRole("alertdialog") === null).toBe(true))
    expect(requests).toContainEqual({
      call: `POST /api/artifacts/${ARTIFACT_ID}/versions/r2/restore`,
      body: { baseRevision: 3 },
    })
    ui.unmount()

    // Someone changed it while the dialog was open: it stays, and says so.
    moved = true
    const again = await restore()
    await waitFor(() =>
      expect(again.getByRole("alert").textContent).toBe(
        "It changed while this was open. Look at it again, then restore."
      )
    )
  })
})

describe("an artifact shared from its page", () => {
  /** Alice's artifact, with whom she shared it, as the API answers. */
  function owned() {
    const queries = sharedArtifact("sheet", "owner")
    queries.setQueryData(getAuthSessionQueryKey(), {
      authenticated: true,
      authEnabled: true,
      user: { id: alice.id, email: "alice@example.com", displayName: "Alice Martin", groupIds: [] },
    })
    queries.setQueryData(getArtifactSharingQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
      owner: { principal: alice, name: "Alice Martin" },
      people: [
        { principal: bob, name: "Bob Durand", role: "viewer", addedBy: alice, addedAt: at },
        {
          principal: { type: "group", id: "finance" },
          name: "Finance team",
          role: "editor",
          addedBy: alice,
          addedAt: at,
        },
      ],
      conversations: [{ threadId: "thr_q3", title: "Q3 numbers" }],
      holders: { holders: [], hasMore: false },
      links: [],
    } satisfies GetArtifactSharingResponse)
    return queries
  }

  test("offers everyone Share, with the page's link, and only its owner changes it", async () => {
    // Reproduce by passing `manage` whatever the access: Bob, who only reads it, gets the field to
    // add people and the menus that change their roles.
    const written: string[] = []
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    try {
      for (const access of ["owner", "read"] as const) {
        const queries = owned()
        if (access === "read") {
          queries.setQueryData(getAuthSessionQueryKey(), {
            authenticated: true,
            authEnabled: true,
            user: { id: bob.id, email: "bob@example.com", displayName: "Bob Durand", groupIds: [] },
          })
          const key = getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } })
          const detail = queries.getQueryData<GetArtifactResponse>(key) as GetArtifactResponse
          queries.setQueryData(key, { ...detail, access })
        }
        const ui = viewer(queries)
        await act(async () => {
          fireEvent.click(ui.getByRole("button", { name: "Share" }))
        })
        const dialog = await ui.findByRole("dialog")
        // Whose it is, by name, whoever reads it.
        expect(within(dialog).getByText("Alice Martin")).toBeDefined()
        expect(within(dialog).queryByRole("combobox") !== null, access).toBe(access === "owner")
        const bobsRow = within(dialog).getByText("Bob Durand").closest("li") as HTMLElement
        expect(within(bobsRow).queryByRole("button") !== null, access).toBe(access === "owner")
        expect(bobsRow.textContent).toContain("Can view")
        // Bob, reading it, finds himself among them.
        expect(bobsRow.textContent?.includes("You"), access).toBe(access === "read")

        await act(async () => {
          fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }))
        })
        expect(written.at(-1)).toBe(`https://app.sixb.test/artifacts/${ARTIFACT_ID}`)
        ui.unmount()
      }
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
      else Reflect.deleteProperty(navigator, "clipboard")
    }

    // Someone observing the conversation it is in passes nothing on: it isn't shared with them.
    // Reproduce by dropping `pageLink !== undefined` from `shareable` in `useShareable`.
    const watched = owned()
    const key = getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } })
    const detail = watched.getQueryData<GetArtifactResponse>(key) as GetArtifactResponse
    watched.setQueryData(key, { ...detail, access: "read" })
    const watcher = viewer(watched, inTab({ withoutPageLink: true }))
    expect(watcher.queryByRole("button", { name: "Share" })).toBeNull()
  })

  test("lists whom it is shared with, and changes a role or removes someone", async () => {
    const requests: string[] = []
    client.setConfig({
      fetch: Object.assign(
        async (input: Request) => {
          const url = new URL(input.url)
          const body = input.method === "GET" ? "" : ` ${await input.text()}`
          requests.push(`${input.method} ${url.pathname}${url.search}${body}`)
          if (url.pathname.endsWith("/sharing/people")) {
            return input.method === "DELETE"
              ? Response.json({ removed: true })
              : Response.json({ people: [] })
          }
          return Response.json({ error: "Not found" }, { status: 404 })
        },
        { preconnect: globalThis.fetch.preconnect }
      ) as unknown as typeof fetch,
    })
    const ui = viewer(owned())

    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Share" }))
    })
    const dialog = await ui.findByRole("dialog")
    expect(within(dialog).getByText("Share “Regions”")).toBeDefined()
    expect(within(dialog).getByText("Alice Martin")).toBeDefined()
    expect(within(dialog).getByText("Owner · You")).toBeDefined()
    expect(within(dialog).getByText("Bob Durand")).toBeDefined()
    expect(within(dialog).getByText("Finance team")).toBeDefined()
    expect(within(dialog).getByText("Everyone in the project")).toBeDefined()
    expect(within(dialog).getByText("Q3 numbers")).toBeDefined()

    // Everyone in the project, as viewers: what makes the page's link open for every member.
    const everyoneRow = within(dialog).getByText("Everyone in the project").closest("li")
    if (!everyoneRow) throw new Error("Expected the row for everyone in the project.")
    await openMenu(within(everyoneRow).getByRole("button", { name: /No access/ }))
    await act(async () => {
      fireEvent.click(await ui.findByRole("menuitem", { name: "Can view" }))
    })
    await waitFor(() =>
      expect(requests).toContain(
        `POST /api/artifacts/${ARTIFACT_ID}/sharing/people {"entries":[{"principal":{"type":"project"},"role":"viewer"}]}`
      )
    )

    const [bobsRole] = within(dialog).getAllByRole("button", { name: /Can view/ })
    if (!bobsRole) throw new Error("Expected Bob's role.")
    await openMenu(bobsRole)
    await act(async () => {
      fireEvent.click(await ui.findByRole("menuitem", { name: "Remove" }))
    })
    await waitFor(() =>
      expect(requests).toContain(
        `DELETE /api/artifacts/${ARTIFACT_ID}/sharing/people?type=user&id=usr_bob `
      )
    )
  })

  test("offers its owner's groups among the people to add, but none it is shared with", async () => {
    // Reproduce by dropping the sharedGroups filter from AddPeople: Finance, which can edit it
    // already, is offered again.
    const requests: string[] = []
    client.setConfig({
      fetch: Object.assign(
        async (input: Request) => {
          const url = new URL(input.url)
          const body = input.method === "GET" ? "" : ` ${await input.text()}`
          requests.push(`${input.method} ${url.pathname}${body}`)
          return url.pathname.endsWith("/sharing/people")
            ? Response.json({ people: [] })
            : Response.json({ error: "Not found" }, { status: 404 })
        },
        { preconnect: globalThis.fetch.preconnect }
      ) as unknown as typeof fetch,
    })
    const queries = owned()
    queries.setQueryData(getAuthAccessManagementOptionsQueryKey(), {
      groups: [
        { id: "finance", label: "Finance team" },
        { id: "ops", label: "Operations" },
      ],
    })
    const ui = viewer(queries)

    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Share" }))
    })
    const dialog = await ui.findByRole("dialog")
    const field = within(dialog).getByRole("combobox")
    expect(field.getAttribute("placeholder")).toBe("Add people or groups")
    await act(async () => {
      fireEvent.focus(field)
    })
    const offered = await within(dialog).findAllByRole("option")
    expect(offered.map((option) => option.textContent)).toEqual(["OperationsGroup"])

    await act(async () => {
      fireEvent.click(offered[0] as HTMLElement)
    })
    expect(within(dialog).getByRole("button", { name: "Don't add Operations" })).toBeDefined()
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Share" }))
    })
    await waitFor(() =>
      expect(requests).toContain(
        `POST /api/artifacts/${ARTIFACT_ID}/sharing/people {"entries":[{"principal":{"type":"group","id":"ops"},"role":"viewer"}]}`
      )
    )
  })

  test("keeps its suggestions in place until a press elsewhere is over", async () => {
    // A press on a role menu or on Share takes the field's focus before the release: the list
    // closing then moved them from under the pointer, and the release changed a role or did
    // nothing. Reproduce by closing the list on blur again: it is gone while the press lasts.
    const queries = owned()
    queries.setQueryData(getAuthAccessManagementOptionsQueryKey(), {
      groups: [{ id: "ops", label: "Operations" }],
    })
    const ui = viewer(queries)
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Share" }))
    })
    const dialog = await ui.findByRole("dialog")
    const field = within(dialog).getByRole("combobox")
    const suggested = () => within(dialog).queryAllByRole("option").length > 0

    await act(async () => {
      fireEvent.focus(field)
    })
    expect(suggested()).toBe(true)
    const heading = within(dialog).getByText("People with access")
    await act(async () => {
      fireEvent.pointerDown(heading)
      fireEvent.blur(field)
    })
    expect(suggested()).toBe(true)
    await act(async () => {
      fireEvent.pointerUp(heading)
      fireEvent.click(heading)
    })
    await waitFor(() => expect(suggested()).toBe(false))

    // Leaving the field by keyboard closes it at once.
    await act(async () => {
      fireEvent.focus(field)
    })
    expect(suggested()).toBe(true)
    await act(async () => {
      fireEvent.blur(field)
    })
    expect(suggested()).toBe(false)
  })

  test("turns on a link anyone may view it with, copies it, resets it after asking, and turns it off", async () => {
    // Reproduce by dropping the revoke loop from setLink: turning it off asks nothing of the API.
    // Revoke before creating, and the replace that fails leaves no link at all.
    const requests: string[] = []
    let links: GetArtifactSharingResponse["links"] = []
    let failing = false
    const written: string[] = []
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    client.setConfig({
      fetch: Object.assign(
        async (input: Request) => {
          const url = new URL(input.url)
          requests.push(`${input.method} ${url.pathname}`)
          if (url.pathname === `/api/artifacts/${ARTIFACT_ID}/sharing`) {
            return Response.json({
              owner: { principal: alice, name: "Alice Martin" },
              people: [],
              conversations: [],
              holders: { holders: [], hasMore: false },
              links,
            } satisfies GetArtifactSharingResponse)
          }
          if (url.pathname === `/api/artifacts/${ARTIFACT_ID}/links`) {
            if (failing) return Response.json({ error: "Unavailable" }, { status: 503 })
            const n = requests.filter((request) => request.endsWith("/links")).length
            const link = {
              id: `shr_link${n}`,
              artifactId: ARTIFACT_ID,
              owner: alice,
              createdAt: at,
              url: `https://app.sixb.test/s/${n}`,
            }
            links = [link, ...links]
            return Response.json({ link }, { status: 201 })
          }
          const revoked = url.pathname.match(/^\/api\/artifacts\/links\/(\w+)\/revoke$/)?.[1]
          if (revoked) {
            const link = links.find((each) => each.id === revoked)
            links = links.filter((each) => each.id !== revoked)
            return Response.json({ link: { ...link, revokedAt: at, revokedBy: alice } })
          }
          return Response.json({ error: "Not found" }, { status: 404 })
        },
        { preconnect: globalThis.fetch.preconnect }
      ) as unknown as typeof fetch,
    })
    const queries = owned()
    // The dialog reads whom it is shared with again after each change.
    queries.setQueryDefaults(getArtifactSharingQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
      enabled: true,
    })
    const ui = viewer(queries)

    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Share" }))
    })
    const dialog = await ui.findByRole("dialog")
    const row = within(dialog).getByText("Anyone with the link").closest("li")
    if (!row) throw new Error("Expected the link's row.")
    expect(within(row).queryByRole("button", { name: "Copy the link anyone can open" })).toBeNull()

    await openMenu(within(row).getByRole("button", { name: /No access/ }))
    await act(async () => {
      fireEvent.click(await ui.findByRole("menuitem", { name: "Can view" }))
    })
    await waitFor(() => expect(within(row).queryByText("app.sixb.test/s/1") !== null).toBe(true))
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Copy the link anyone can open" }))
    })
    expect(written).toEqual(["https://app.sixb.test/s/1"])

    // The address people have stops opening, so it is asked first: the dialog's answer, not the
    // menu's entry, makes the new one. Reproduce by resetting from the menu's onSelect.
    const reset = async () => {
      await openMenu(within(row).getByRole("button", { name: /Can view/ }))
      const asked = requests.length
      await act(async () => {
        fireEvent.click(await ui.findByRole("menuitem", { name: "Reset link" }))
      })
      const dialog = await ui.findByRole("alertdialog")
      expect(requests.slice(asked).filter((request) => request.startsWith("POST"))).toEqual([])
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Reset link" }))
      })
    }
    // A new link that can't be made leaves the one it would replace opening.
    failing = true
    await reset()
    await waitFor(() => expect(ui.queryByRole("alert") !== null).toBe(true))
    expect(links.map((link) => link.id)).toEqual(["shr_link1"])
    expect(within(row).queryByText("app.sixb.test/s/1") !== null).toBe(true)

    failing = false
    await reset()
    await waitFor(() => expect(within(row).queryByText("app.sixb.test/s/3") !== null).toBe(true))
    expect(links.map((link) => link.id)).toEqual(["shr_link3"])

    await openMenu(within(row).getByRole("button", { name: /Can view/ }))
    await act(async () => {
      fireEvent.click(await ui.findByRole("menuitem", { name: "No access" }))
    })
    await waitFor(() => expect(within(row).queryByText("app.sixb.test/s/3") === null).toBe(true))
    expect(requests).toContain("POST /api/artifacts/links/shr_link3/revoke")
    expect(links).toEqual([])
    expect(within(row).getByRole("button", { name: /No access/ })).toBeDefined()
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
    else Reflect.deleteProperty(navigator, "clipboard")
  })

  test("tells whoever may change it, in its header, that anyone with the link sees each change", () => {
    // Only whoever may change it is told of a link, so Share's globe shows to them alone. Reproduce
    // by dropping useLinkOn from ShareButton: Share says nothing while the link is on.
    const notice = "Anyone with the link can view"
    for (const [access, links, says] of [
      ["owner", 1, true],
      ["update", 1, true],
      ["read", 0, false],
      ["owner", 0, false],
    ] as const) {
      const queries = sharedArtifact("sheet", access)
      queries.setQueryData(getArtifactSharingQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
        owner: { principal: alice, name: "Alice Martin" },
        people: [],
        conversations: [],
        holders: { holders: [], hasMore: false },
        links: links
          ? [{ id: "shr_l1nk", artifactId: ARTIFACT_ID, owner: alice, createdAt: at }]
          : [],
      } satisfies GetArtifactSharingResponse)
      const ui = viewer(queries)
      const share = ui.getByRole("button", { name: "Share" })
      expect(share.getAttribute("title") === notice, access).toBe(says)
      ui.unmount()
    }
  })

  test("shows a link's guest its latest version alone", async () => {
    // The server says so: a guest of a link to an object lands on the same page and reads every
    // version. Reproduce by reading the session's landing page in the viewer instead of
    // `latestOnly`: the object link's guest then loses the Versions menu.
    for (const [latestOnly, versions] of [
      [true, false],
      [undefined, true],
    ] as const) {
      const queries = sharedArtifact("sheet", "read")
      const key = getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } })
      queries.setQueryData(key, (detail: GetArtifactResponse | undefined) =>
        detail && latestOnly ? { ...detail, latestOnly } : detail
      )
      keepSharedSession(queries, {
        grantId: "shr_l1nk",
        destinationPath: `/artifacts/${ARTIFACT_ID}`,
        expiresAt: "2099-01-01T00:00:00.000Z",
        absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
        csrfToken: "c".repeat(43),
        guestId: "shs_owen",
      })
      const ui = viewer(queries)
      expect(ui.queryByRole("button", { name: "Current · Versions" }) !== null).toBe(versions)
      ui.unmount()

      // In a tab, reproduce by dropping `versioned` from MoreMenu.
      const tab = viewer(queries, inTab())
      await openMenu(tab.getByRole("button", { name: "More" }))
      expect(await tab.findByRole("menuitem", { name: /Full page|Download/ })).toBeDefined()
      expect(tab.queryByRole("menuitem", { name: /^Versions/ }) !== null).toBe(versions)
      tab.unmount()
    }
  })
})
