import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"
import { client, type GetArtifactResponse, type GetArtifactVersionResponse } from "@sixb/client"
import {
  getArtifactQueryKey,
  getArtifactVersionQueryKey,
  getAuthSessionQueryKey,
  SixbEventsProvider,
} from "@sixb/client/hooks"
import { formatCanvas } from "@sixb/core/artifacts"
import { LIVE_FILES } from "@sixb/core/artifacts/live"
import { serializeAgentContextForModel } from "@sixb/core/internal/agents"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import type * as Y from "yjs"
import { commentsContext } from "../src/artifacts/comments-context"
import type { ArtifactComment } from "../src/artifacts/comments/comments"
import { commentThreads } from "../src/artifacts/comments/comments"
import { artifactFileSource } from "../src/artifacts/file-source"
import { LiveHubProvider } from "../src/artifacts/live/hooks"
import { LiveHub } from "../src/artifacts/live/session"
import { type AgentDraft, AgentDraftContext } from "../src/artifacts/view-context"
import { Viewer } from "../src/artifacts/viewer"
import { keepSharedSession } from "../src/shared-session"
import { installDom } from "./helpers/dom"
import { canvasOf, FakeServer, settle } from "./helpers/live-server"

// Comments on a canvas, as the viewer shows them: Bob reads Alice's canvas; he resolves and
// deletes his own comments, never hers, and sends the ones he picks to the Agent.

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "EventTarget",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
  "DOMMatrixReadOnly",
  "location",
])

// Radix picks its layout effect when it loads, a no-op without a `document`, and its menus and
// dialogs then never mount: it is given React's own for this file.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))
afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

const originalConfig = client.getConfig()
client.setConfig({ baseUrl: "https://api.sixb.test" })
afterEach(async () => {
  client.setConfig({ fetch: originalConfig.fetch })
  await new Promise((resolve) => setTimeout(resolve, 0))
})
afterAll(() => client.setConfig({ baseUrl: originalConfig.baseUrl }))

const ARTIFACT_ID = "art_c0mments"
const at = "2026-11-08T09:00:00.000Z"
const bob = { type: "user", id: "usr_bob" } as const
const alice = { type: "user", id: "usr_alice" } as const

const CANVAS = canvasOf({
  items: [
    {
      id: "home",
      type: "board",
      title: "Home",
      file: "boards/home.html",
      x: 0,
      y: 0,
      w: 390,
      h: 400,
    },
    { id: "ask", type: "note", x: 0, y: 560, w: 260, text: "Annual first?" },
    { id: "flow", type: "section", x: -40, y: -80, w: 480, h: 900, title: "Flow" },
  ],
})

const comment = (
  id: string,
  author: ArtifactComment["author"],
  body: string,
  extra: Partial<ArtifactComment> = {}
): ArtifactComment => ({
  artifactId: ARTIFACT_ID,
  id,
  anchor: {
    board: "home",
    element: "body>main:0>h1:0",
    label: "Welcome",
    point: { x: 0.5, y: 0.1 },
    revision: 1,
  },
  body,
  author,
  authorName: author.id === bob.id ? "Bob" : "Alice Martin",
  createdAt: at,
  ...extra,
})

/** The session of Owen, who opened a shared link to the object that holds Alice's canvas. */
const GUEST_SESSION = {
  grantId: "shr_owen",
  destinationPath: "/meetings/m1",
  expiresAt: "2099-01-01T00:00:00.000Z",
  absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
  csrfToken: "c".repeat(43),
  guestId: "shs_owen",
}
const owen = { type: "guest", id: GUEST_SESSION.guestId } as const
/** Owen's colleague, who opened the same link on her own computer. */
const ava = { type: "guest", id: "shs_ava" } as const

/**
 * Alice's canvas, which Bob reads, or may change, as the viewer reads it; or, with `guest`, which
 * Owen reads through a shared link, without having given his name yet. In the mode its
 * `theme.json` pins, when `pinned` names one.
 */
function seeded(
  access: "read" | "update" = "read",
  { guest = false, pinned }: { readonly guest?: boolean; readonly pinned?: "light" | "dark" } = {}
): QueryClient {
  const queries = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } },
  })
  if (guest) {
    keepSharedSession(queries, GUEST_SESSION)
  } else {
    queries.setQueryData(getAuthSessionQueryKey(), {
      authenticated: true,
      authEnabled: true,
      user: { id: bob.id, email: "bob@example.com", displayName: "Bob", groupIds: [] },
    })
  }
  queries.setQueryData(getArtifactQueryKey({ path: { artifactId: ARTIFACT_ID } }), {
    artifact: {
      id: ARTIFACT_ID,
      projectId: "proj",
      kind: "canvas",
      title: "Onboarding",
      owner: alice,
      latestVersion: 1,
      revision: 1,
      createdAt: at,
      updatedAt: at,
    },
    versions: [
      {
        version: 1,
        revision: 1,
        frozen: false,
        title: "Onboarding",
        author: alice,
        createdAt: at,
        updatedAt: at,
      },
    ],
    access,
  } satisfies GetArtifactResponse)
  const file = {
    blobId: "blob_canvas",
    digest: `sha256:${"0".repeat(64)}`,
    sizeBytes: 10,
    mediaType: "application/json",
  }
  const theme = {
    blobId: "blob_theme",
    digest: `sha256:${"1".repeat(64)}`,
    sizeBytes: 20,
    mediaType: "application/json",
  }
  queries.setQueryData(
    getArtifactVersionQueryKey({ path: { artifactId: ARTIFACT_ID, version: "1" } }),
    {
      artifactId: ARTIFACT_ID,
      version: 1,
      title: "Onboarding",
      entry: "canvas.json",
      files: [
        { path: "canvas.json", file },
        ...(pinned ? [{ path: "theme.json", file: theme }] : []),
      ],
      outline: { kind: "canvas", items: [] },
      references: [],
      author: alice,
      createdAt: at,
      updatedAt: at,
      revision: 1,
      frozen: false,
    } satisfies GetArtifactVersionResponse
  )
  const source = artifactFileSource({
    artifactId: ARTIFACT_ID,
    version: 1,
    path: "canvas.json",
    fileRef: file,
  })
  queries.setQueryData([...source.queryKey, "text"], formatCanvas(CANVAS))

  if (pinned) {
    const themeSource = artifactFileSource({
      artifactId: ARTIFACT_ID,
      version: 1,
      path: "theme.json",
      fileRef: theme,
    })
    queries.setQueryData([...themeSource.queryKey, "text"], JSON.stringify({ mode: pinned }))
  }

  return queries
}

/** The comments API, over a list the test changes; each request it took. */
function serveComments(initial: readonly ArtifactComment[]) {
  const state = { comments: [...initial], requests: [] as string[] }
  client.setConfig({
    fetch: Object.assign(
      async (input: Request) => {
        const url = new URL(input.url)
        const prefix = `/api/artifacts/${ARTIFACT_ID}/comments`
        if (!url.pathname.startsWith(prefix)) {
          return Response.json({ error: "Not found" }, { status: 404 })
        }
        const path = url.pathname.slice(prefix.length)
        state.requests.push(`${input.method} ${path || "/"}`)

        if (input.method === "GET") return Response.json({ comments: state.comments })
        if (input.method === "POST" && path === "") {
          const body = (await input.json()) as { body: string; parentId?: string }
          const parent = state.comments.find((each) => each.id === body.parentId)
          const created = comment(`cmt_${state.comments.length + 1}`, bob, body.body, {
            ...(parent ? { parentId: parent.id, anchor: parent.anchor } : {}),
          })
          state.comments.push(created)
          return Response.json(created, { status: 201 })
        }
        const resolved = /^\/([^/]+)\/resolve$/.exec(path)
        if (input.method === "POST" && resolved) {
          const id = resolved[1]
          state.comments = state.comments.map((each) =>
            each.id === id ? { ...each, resolvedAt: at, resolvedBy: bob } : each
          )
          return Response.json(state.comments.find((each) => each.id === id))
        }
        if (input.method === "PATCH") {
          const id = path.slice(1)
          const { body } = (await input.json()) as { body: string }
          state.comments = state.comments.map((each) =>
            each.id === id ? { ...each, body, editedAt: at } : each
          )
          return Response.json(state.comments.find((each) => each.id === id))
        }
        if (input.method === "DELETE") {
          const id = path.slice(1)
          state.comments = state.comments.filter((each) => each.id !== id)
          return Response.json({ deleted: true })
        }
        return Response.json({ error: "Not found" }, { status: 404 })
      },
      { preconnect: globalThis.fetch.preconnect }
    ) as unknown as typeof fetch,
  })
  return state
}

/** The app's event socket, which the test speaks through for the server. */
class EventsSocket {
  static opened: EventsSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor() {
    EventsSocket.opened.push(this)
  }

  send(): void {}

  close(): void {}
}

const originalWebSocket = globalThis.WebSocket
afterEach(() => {
  globalThis.WebSocket = originalWebSocket
  EventsSocket.opened = []
})

const OBSERVED_TAB = {
  actions: null,
  narrow: false,
  onDraft: () => {},
  onDeleted: () => {},
  withoutPageLink: true,
}

async function open(
  options: {
    readonly draft?: (draft: AgentDraft) => void
    readonly edits?: boolean
    /** The app's event socket is open, as the app opens it, and the test plays the server. */
    readonly events?: boolean
    /** Owen reads it through a shared link. */
    readonly guest?: boolean
    /** The mode the canvas's `theme.json` pins. */
    readonly pinned?: "light" | "dark"
    /** Shown in an observer's tab, who has no artifact page to link to. */
    readonly observed?: boolean
  } = {}
) {
  const server = new FakeServer(ARTIFACT_ID, CANVAS)
  server.access = options.edits ? "edit" : "watch"
  const hub = new LiveHub(server.open)
  if (options.events) globalThis.WebSocket = EventsSocket as unknown as typeof WebSocket

  const viewer = (
    <MemoryRouter>
      <AgentDraftContext.Provider value={options.draft ?? null}>
        <LiveHubProvider hub={hub}>
          <Viewer
            target={{ type: "artifact", artifactId: ARTIFACT_ID }}
            onTargetChange={() => {}}
            {...(options.observed ? { chrome: { tab: OBSERVED_TAB } } : {})}
          />
        </LiveHubProvider>
      </AgentDraftContext.Provider>
    </MemoryRouter>
  )
  const ui = render(
    <QueryClientProvider
      client={seeded(options.edits ? "update" : "read", {
        ...(options.guest ? { guest: true } : {}),
        ...(options.pinned ? { pinned: options.pinned } : {}),
      })}
    >
      {options.events ? <SixbEventsProvider>{viewer}</SixbEventsProvider> : viewer}
    </QueryClientProvider>
  )
  await act(settle)

  // The board's code loads apart, as the viewer loads it.
  await ui.findByRole("region", { name: "Canvas Onboarding" })
  return { ui, server }
}

/**
 * Lets the requests in flight answer, and what they set off render, until `done` holds: the panel
 * changes once the API answered.
 */
async function until(done: () => boolean) {
  await act(async () => {
    while (!done()) await new Promise((next) => setTimeout(next, 0))
  })
}

/** The server tells the app's event socket that a comment changed. */
async function commented(commentId: string) {
  const [socket] = EventsSocket.opened
  if (!socket) throw new Error("Expected the app's event socket.")

  const event = {
    id: `evt_${commentId}`,
    cursor: `c_${commentId}`,
    projectId: "proj",
    occurredAt: at,
    type: "artifact.commented",
    topic: "artifacts",
    partitionKey: ARTIFACT_ID,
    payload: { artifactId: ARTIFACT_ID, commentId, action: "created" },
  }
  await act(async () => {
    socket.onmessage?.({ data: JSON.stringify({ type: "event", event }) })
  })
}

async function openPanel(ui: ReturnType<typeof render>) {
  const toggle = await waitFor(() => ui.getByRole("button", { name: /^Comments/ }))
  await act(async () => {
    fireEvent.click(toggle)
  })
  return ui.getByRole("complementary", { name: "Comments" })
}

/**
 * Types into a field as React reads it here: it loaded before the window existed, so it follows a
 * field's words from the key that changed them.
 */
function type(field: HTMLElement, value: string) {
  fireEvent.focusIn(field)
  fireEvent.input(field, { target: { value } })
  fireEvent.keyUp(field, { key: value.at(-1) })
}

const thread = (panel: HTMLElement, id: string) => {
  const found = panel.querySelector<HTMLElement>(`[data-comment-thread="${id}"]`)
  if (!found) throw new Error(`Expected thread ${id}.`)
  return found
}

describe("comments on a canvas", () => {
  // A canvas that pins light mode keeps it on its boards; the surface they lie on and the comments
  // beside it are the app's, in the app's mode, or a dark app shows a white canvas.
  // Guard proof: put the pinned mode back on the board's surface wrapper in canvas.tsx; the
  // surface and React Flow are then light.
  test("are the app's, in its mode, beside a canvas that pins its own", async () => {
    document.documentElement.classList.add("dark")
    try {
      serveComments([comment("cmt_1", alice, "Warmer colors")])
      const { ui } = await open({ pinned: "light" })
      const panel = await openPanel(ui)

      // The boards, and only the boards, are light.
      const canvas = ui.getByRole("region", { name: "Canvas Onboarding" })
      await waitFor(() => {
        const board = canvas.querySelector(".react-flow__node-board .sixb-canvas-surface.light")
        expect(board !== null).toBe(true)
      })
      expect(canvas.querySelector(".react-flow")?.classList.contains("dark")).toBe(true)
      expect(canvas.querySelector(".light .react-flow") === null).toBe(true)
      expect(canvas.closest(".light")).toBeNull()
      expect(panel.closest(".light")).toBeNull()
      ui.unmount()
    } finally {
      document.documentElement.classList.remove("dark")
    }
  })

  // Guard proof: return true from `can.manage` for anyone; Alice's thread then offers Bob Resolve.
  test("are resolved and deleted by their author, the reader's others left alone", async () => {
    const api = serveComments([
      comment("cmt_1", bob, "Tighten the title"),
      comment("cmt_2", alice, "Warmer colors"),
    ])
    const { ui } = await open()
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_2")).toBeTruthy())

    expect(within(thread(panel, "cmt_2")).queryByRole("button", { name: "Resolve" })).toBeNull()
    // Each is named as the API names its author, the reader's own as theirs.
    // Guard proof: drop `authorName` from useCommentAuthors; Alice is then "Someone".
    expect(within(thread(panel, "cmt_1")).getByText("You")).toBeTruthy()
    expect(within(thread(panel, "cmt_2")).getByText("Alice Martin")).toBeTruthy()

    await act(async () => {
      fireEvent.click(within(thread(panel, "cmt_1")).getByRole("button", { name: "Resolve" }))
    })
    await until(() => panel.querySelector('[data-comment-thread="cmt_1"]') === null)
    expect(within(panel).getByRole("button", { name: /^Resolved/ }).textContent).toBe("Resolved1")
    expect(api.requests).toContain("POST /cmt_1/resolve")

    // Reopened from the resolved ones, then deleted, replies and all.
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: /^Resolved/ }))
    })
    const more = within(thread(panel, "cmt_1")).getByRole("button", { name: "More actions" })
    await act(async () => {
      fireEvent.pointerDown(more, { button: 0, pointerType: "mouse" })
    })
    await act(async () => {
      fireEvent.click(await waitFor(() => ui.getByRole("menuitem", { name: "Delete" })))
    })
    await act(async () => {
      fireEvent.click(await waitFor(() => ui.getByRole("button", { name: "Delete" })))
    })
    await until(() => panel.querySelector('[data-comment-thread="cmt_1"]') === null)
    expect(api.requests).toContain("DELETE /cmt_1")
    ui.unmount()
  })

  // Guard proof: let `can.edit` take whoever `can.manage` does; Bob, who edits the canvas, is then
  // offered to edit Alice's words.
  test("are edited where they read, by who wrote them", async () => {
    const parent = comment("cmt_1", alice, "Warmer colors")
    const api = serveComments([
      parent,
      comment("cmt_2", bob, "Like the new brnad", { parentId: "cmt_1", anchor: parent.anchor }),
      comment("cmt_3", bob, "Done", {
        parentId: "cmt_1",
        anchor: parent.anchor,
        origin: { threadId: "thr_1", runId: "run_1" },
      }),
    ])
    const { ui } = await open({ edits: true })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())
    const card = within(thread(panel, "cmt_1"))

    const choose = async (menu: HTMLElement | undefined) => {
      if (!menu) throw new Error("Expected a comment's menu.")
      await act(async () => {
        fireEvent.pointerDown(menu, { button: 0, pointerType: "mouse" })
      })
      return waitFor(() => ui.getByRole("menu"))
    }

    // Alice's thread is Bob's to delete, not to reword; of the replies, only his own has a menu.
    const menus = card.getAllByRole("button", { name: "More actions" })
    expect(menus).toHaveLength(2)
    const hers = await choose(menus[0])
    expect(within(hers).queryByRole("menuitem", { name: "Edit" }) === null).toBe(true)
    await act(async () => {
      fireEvent.keyDown(hers, { key: "Escape" })
    })
    await waitFor(() => expect(ui.queryByRole("menu") === null).toBe(true))

    const edit = async () => {
      const menu = await choose(card.getAllByRole("button", { name: "More actions" })[1])
      await act(async () => {
        fireEvent.click(within(menu).getByRole("menuitem", { name: "Edit" }))
      })
      return card.getByRole<HTMLTextAreaElement>("textbox", { name: "Edit comment" })
    }

    // Given up, or saved unchanged, it stays as it was and nothing is sent.
    const given = await edit()
    expect(given.value).toBe("Like the new brnad")
    type(given, "Never mind")
    await act(async () => {
      fireEvent.keyDown(given, { key: "Escape" })
    })
    expect(card.getByText("Like the new brnad")).toBeTruthy()

    const same = await edit()
    await act(async () => {
      fireEvent.keyDown(same, { key: "Enter" })
    })
    expect(card.queryByRole("textbox", { name: "Edit comment" }) === null).toBe(true)

    const field = await edit()
    type(field, "Like the new brand")
    await act(async () => {
      fireEvent.click(card.getByRole("button", { name: "Save" }))
    })
    await until(() => card.queryByText("Like the new brand") !== null)
    expect(card.getByText("· edited")).toBeTruthy()
    expect(card.queryByRole("textbox", { name: "Edit comment" }) === null).toBe(true)
    expect(api.requests.filter((each) => each.startsWith("PATCH"))).toEqual(["PATCH /cmt_2"])
    ui.unmount()
  })

  test("take a reply under the comment it answers", async () => {
    const api = serveComments([comment("cmt_1", alice, "Warmer colors")])
    const { ui } = await open()
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    await act(async () => {
      fireEvent.click(within(thread(panel, "cmt_1")).getByRole("button", { name: "Reply" }))
    })
    const input = within(thread(panel, "cmt_1")).getByRole("textbox", { name: "Reply" })
    type(input, "On it")
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" })
    })

    await until(() => thread(panel, "cmt_1").textContent?.includes("On it") === true)
    expect(within(thread(panel, "cmt_1")).getByText("On it")).toBeTruthy()
    expect(api.requests).toContain("POST /")
    ui.unmount()
  })

  // Guard proof: drop the `artifact.commented` branch in useArtifactUpdates; Alice's new comment
  // never shows.
  test("are read again when the events socket says one changed", async () => {
    const api = serveComments([comment("cmt_1", alice, "Warmer colors")])
    const { ui } = await open({ events: true })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    api.comments.push(comment("cmt_2", alice, "And a bigger button"))
    await commented("cmt_2")

    expect(await within(panel).findByText("And a bigger button")).toBeTruthy()
    ui.unmount()
  })

  // Guard proof: send every open thread from the panel instead of those chosen; the context then
  // carries the third. Put the quotes back in the draft's text; the person reads addresses.
  test("send the chosen ones to the Agent as context of the reader's message, their words theirs", async () => {
    serveComments([
      comment("cmt_1", alice, "Warmer colors"),
      comment("cmt_2", alice, "Bigger button", {
        anchor: { board: "home", revision: 1 },
      }),
      comment("cmt_3", alice, "Leave this one"),
    ])
    const drafts: AgentDraft[] = []
    const { ui } = await open({ draft: (draft) => drafts.push(draft) })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_3")).toBeTruthy())

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Send to agent" }))
    })
    for (const number of [1, 2]) {
      await act(async () => {
        fireEvent.click(within(panel).getByRole("checkbox", { name: `Select comment ${number}` }))
      })
    }
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Send 2 comments to the agent" }))
    })

    expect(drafts).toHaveLength(1)
    const [draft] = drafts
    expect(draft?.text).toBe("Please address these comments.")
    expect(draft?.context).toMatchObject({
      kind: "app-state",
      id: `artifact-comments:${ARTIFACT_ID}`,
      label: "2 comments · Onboarding",
      value: {
        artifactId: ARTIFACT_ID,
        title: "Onboarding",
        comments: [
          {
            id: "cmt_1",
            quote:
              '[home · body>main:0>h1:0 · "Welcome" · revision 1 · comment cmt_1 · from Alice Martin] Warmer colors',
            author: "Alice Martin",
            body: "Warmer colors",
            replies: [],
          },
          {
            id: "cmt_2",
            quote: "[home · revision 1 · comment cmt_2 · from Alice Martin] Bigger button",
            body: "Bigger button",
          },
        ],
      },
    })
    expect(draft?.text).not.toContain("body>")
    expect(within(panel).getByText("Added to your message to the agent")).toBeTruthy()
    ui.unmount()
  })

  // Guard proof: leave the quote out of commentsContext's entries; the Agent no longer finds where
  // the comments are.
  test("reach the Agent with where they are, quoted as its skill reads them", () => {
    const { context, sent } = commentsContext({
      kind: "canvas",
      artifactId: ARTIFACT_ID,
      title: "Onboarding",
      label: (count) => `${count} comments · Onboarding`,
      threads: commentThreads([
        comment("cmt_1", alice, "Warmer colors"),
        comment("cmt_2", bob, "Agreed,\n warmer", { parentId: "cmt_1" }),
      ]),
    })
    expect(sent).toBe(1)

    const block = serializeAgentContextForModel([{ type: "context", context, origin: "explicit" }])
    expect(block).toContain(`<id>artifact-comments:${ARTIFACT_ID}</id>`)
    expect(block).toContain("comment cmt_1 · from Alice Martin] Warmer colors")
    expect(block).toContain("body&gt;main:0&gt;h1:0")
    expect(block).toContain("Agreed, warmer")
  })

  // Guard proof: drop `.closest(COMMENTS)` from the canvas's key handler; Delete on the panel's
  // button deletes the board the reader selected.
  test("keep their keys: Delete in the panel deletes nothing of the canvas", async () => {
    serveComments([comment("cmt_1", alice, "Warmer colors")])
    const { ui, server } = await open({ edits: true })
    // Whoever may change a live canvas edits it as it opens.
    await ui.findByRole("button", { name: "Add a note" })
    const note = ui.container.querySelector('.react-flow__node[data-id="ask"]')
    if (!note) throw new Error("Expected the note.")
    await act(async () => {
      fireEvent.click(note)
    })
    expect(ui.container.querySelectorAll(".react-flow__node.selected").length).toBe(1)
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    const resolve = within(thread(panel, "cmt_1")).getByRole("button", { name: "Resolve" })
    await act(async () => {
      fireEvent.keyDown(resolve, { key: "Delete" })
      fireEvent.keyDown(resolve, { key: "Backspace" })
      await settle()
    })
    const structure = server.doc.getMap<Y.Map<unknown>>(LIVE_FILES).get("canvas.json")
    expect((structure?.get("items") as Y.Map<unknown>).has("ask")).toBe(true)
    ui.unmount()
  })

  // Guard proof: drop the focus and pointer check from the C shortcut; a C typed anywhere on the
  // page, out of the canvas, starts placing a comment.
  test("start being placed with C only while the canvas has the focus or the pointer", async () => {
    serveComments([])
    const { ui } = await open()
    const tool = await waitFor(() => ui.getByRole("button", { name: /^Comments/ }))

    await act(async () => {
      fireEvent.keyDown(document.body, { key: "c" })
    })
    expect(tool.getAttribute("aria-pressed")).toBe("false")

    const canvas = ui.getByRole("region", { name: "Canvas Onboarding" })
    await act(async () => {
      fireEvent.pointerEnter(canvas)
      fireEvent.keyDown(document.body, { key: "c" })
    })
    expect(tool.getAttribute("aria-pressed")).toBe("true")
    ui.unmount()
  })

  test("leave an opened board read until its own Edit is pressed, for whoever edits the canvas", async () => {
    // Reproduce by handing BoardFocus "edit" whenever the canvas is edited live: whoever may
    // change the canvas can no longer press anything in a board they open.
    serveComments([])
    const { ui } = await open({ edits: true })
    await ui.findByRole("button", { name: "Add a note" })
    const home = ui.container.querySelector('.react-flow__node[data-id="home"]')
    if (!home) throw new Error("Expected the board.")
    await act(async () => {
      fireEvent.doubleClick(home)
    })
    const dialog = await ui.findByRole("dialog", { name: /Home/ })
    const edit = within(dialog).getByRole("button", { name: "Edit this board" })
    const hint = "Click an element to edit it. Type to change its words."
    expect(edit.getAttribute("aria-pressed")).toBe("false")
    expect(within(dialog).queryByText(hint) === null).toBe(true)

    await act(async () => {
      fireEvent.click(edit)
    })
    expect(edit.getAttribute("aria-pressed")).toBe("true")
    expect(within(dialog).queryByText(hint) === null).toBe(false)
    ui.unmount()
  })

  test("are placed and listed from one button, which ends both", async () => {
    // Reproduce by dropping setPanel(true) from the canvas's toggleComments: the button starts
    // placing a comment and leaves the panel closed.
    serveComments([])
    const { ui } = await open()
    const button = await waitFor(() => ui.getByRole("button", { name: /^Comments/ }))
    const panel = () => ui.queryByRole("complementary", { name: "Comments" })
    expect(panel() === null).toBe(true)

    await act(async () => {
      fireEvent.click(button)
    })
    expect(button.getAttribute("aria-pressed")).toBe("true")
    expect(panel() === null).toBe(false)
    // Placing a comment, neither Select nor Hand is in use.
    expect(ui.getByRole("button", { name: "Select" }).getAttribute("aria-pressed")).toBe("false")

    await act(async () => {
      fireEvent.click(button)
    })
    expect(button.getAttribute("aria-pressed")).toBe("false")
    expect(panel() === null).toBe(true)
    ui.unmount()
  })

  // Guard proof: drop the `origin` branch from useCommentAuthors; the Agent's reply reads as
  // Alice's own.
  test("say when the Agent wrote one, and for whom", async () => {
    serveComments([
      comment("cmt_1", alice, "Warmer colors"),
      comment("cmt_2", alice, "Done: the title is warmer.", {
        parentId: "cmt_1",
        origin: { threadId: "thr_1", runId: "run_1" },
      }),
    ])
    const { ui } = await open()
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    expect(within(thread(panel, "cmt_1")).getByText("Agent, for Alice Martin")).toBeTruthy()
    ui.unmount()
  })

  // Guard proof: drop the `resolved.length > 0` branch in the panel; it then invites the first
  // comment of a canvas whose comments are all resolved.
  test("say none is open once all are resolved, rather than inviting the first", async () => {
    serveComments([comment("cmt_1", alice, "Warmer colors", { resolvedAt: at, resolvedBy: bob })])
    const { ui } = await open()
    const panel = await openPanel(ui)
    await waitFor(() => expect(within(panel).getByText("No open comments")).toBeTruthy())
    expect(within(panel).queryByText("No comments yet")).toBeNull()
    ui.unmount()
  })
})

describe("comments through a shared link", () => {
  /** The comments API as Owen reaches it, and the route that keeps his name. */
  function serveGuest(initial: readonly ArtifactComment[]) {
    const state = { comments: [...initial], requests: [] as string[], name: null as string | null }
    client.setConfig({
      fetch: Object.assign(
        async (input: Request) => {
          const url = new URL(input.url)
          state.requests.push(`${input.method} ${url.pathname}`)

          if (url.pathname === `/api/shared-access/${GUEST_SESSION.grantId}/name`) {
            state.name = ((await input.json()) as { name: string }).name.trim()
            return Response.json({ ...GUEST_SESSION, guestName: state.name })
          }
          if (input.method === "GET") return Response.json({ comments: state.comments })

          const body = (await input.json()) as { body: string; parentId?: string }
          const parent = state.comments.find((each) => each.id === body.parentId)
          const created = comment(`cmt_${state.comments.length + 1}`, owen, body.body, {
            authorName: state.name,
            ...(parent ? { parentId: parent.id, anchor: parent.anchor } : {}),
          })
          state.comments.push(created)
          return Response.json(created, { status: 201 })
        },
        { preconnect: globalThis.fetch.preconnect }
      ) as unknown as typeof fetch,
    })
    return state
  }

  // Guard proof: drop `naming` from CommentComposer; Owen's reply then goes without a name, which
  // the API refuses.
  test("ask a guest's name once, before their first, and carry it as a guest's", async () => {
    const api = serveGuest([comment("cmt_1", ava, "Warmer colors", { authorName: "Ava Stone" })])
    const { ui } = await open({ guest: true })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    await act(async () => {
      fireEvent.click(within(thread(panel, "cmt_1")).getByRole("button", { name: "Reply" }))
    })
    type(within(thread(panel, "cmt_1")).getByRole("textbox", { name: "Your name" }), "Owen Reed")
    const input = within(thread(panel, "cmt_1")).getByRole("textbox", { name: "Reply" })
    type(input, "Could we start at 8:30?")
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" })
    })

    await until(() => thread(panel, "cmt_1").textContent?.includes("8:30") === true)
    // The name goes first: the API refuses a guest's comment without one.
    expect(api.requests.filter((request) => !request.startsWith("GET"))).toEqual([
      `PUT /api/shared-access/${GUEST_SESSION.grantId}/name`,
      `POST /api/artifacts/${ARTIFACT_ID}/comments`,
    ])

    // His own, as theirs to him, marked as a guest's; and nothing to resolve.
    const reply = thread(panel, "cmt_1")
    expect(within(reply).getByText("You")).toBeTruthy()
    expect(within(reply).getAllByText("Guest")).toHaveLength(2)
    expect(within(reply).queryByRole("button", { name: "Resolve" })).toBeNull()

    // Named once: the next reply asks for nothing more.
    await act(async () => {
      fireEvent.click(within(reply).getByRole("button", { name: "1 reply" }))
    })
    expect(within(thread(panel, "cmt_1")).queryByRole("textbox", { name: "Your name" })).toBeNull()
    ui.unmount()
  })

  // Guard proof: drop the guest branch from useCommentAuthors; Owen's comment then reads to Bob
  // as a member's.
  test("mark a guest's comment as a guest's for members too", async () => {
    serveComments([comment("cmt_1", owen, "Could we start at 8:30?", { authorName: "Owen Reed" })])
    const { ui } = await open()
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    expect(within(thread(panel, "cmt_1")).getByText("Owen Reed")).toBeTruthy()
    expect(within(thread(panel, "cmt_1")).getByText("Guest")).toBeTruthy()
    ui.unmount()
  })

  // Guard proofs: drop `notice` from the reply's composer in ThreadCard, and Bob is not told Owen
  // reads his reply; drop `guestsHere` from `internal`, and Alice's thread is marked on a canvas
  // no guest comments on.
  test("tell a member who reads a reply, and mark the team's own threads once guests comment", async () => {
    // Alice is no longer known to the project: a member reads her as someone, not a team member.
    const api = serveComments([comment("cmt_1", alice, "Warmer colors", { authorName: null })])
    const { ui } = await open({ events: true })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())
    expect(within(panel).queryByText("Internal")).toBeNull()
    expect(within(thread(panel, "cmt_1")).getByText("Someone")).toBeTruthy()

    api.comments.push(
      comment("cmt_2", owen, "Could we start at 8:30?", { authorName: "Owen Reed" })
    )
    await commented("cmt_2")
    await waitFor(() => expect(thread(panel, "cmt_2")).toBeTruthy())

    // Alice's thread is the team's, Owen's is his.
    expect(within(thread(panel, "cmt_1")).getByText("Internal")).toBeTruthy()
    expect(within(thread(panel, "cmt_2")).queryByText("Internal")).toBeNull()

    for (const id of ["cmt_1", "cmt_2"]) {
      await act(async () => {
        fireEvent.click(within(thread(panel, id)).getByRole("button", { name: "Reply" }))
      })
    }
    expect(
      within(thread(panel, "cmt_2")).getByText("Owen Reed (guest) will see your reply")
    ).toBeTruthy()
    expect(thread(panel, "cmt_1").textContent).not.toContain("will see your reply")
    ui.unmount()
  })

  // What a guest reads is what the API lists: their link's threads, with the team's replies, a
  // member without a profile name as a team member. Guard proofs: drop `member` from the thread's
  // `guest` in CommentsPanel, and Owen is told Ava will see his reply, as a member would be; drop
  // `unnamed` from useCommentAuthors, and Alice is "Someone" to him.
  test("show a guest their link's threads, with no word of the team's", async () => {
    serveGuest([
      comment("cmt_1", ava, "Warmer colors", { authorName: "Ava Stone" }),
      comment("cmt_2", alice, "On it", { parentId: "cmt_1", authorName: null }),
    ])
    const { ui } = await open({ guest: true })
    const panel = await openPanel(ui)
    await waitFor(() => expect(thread(panel, "cmt_1")).toBeTruthy())

    expect(within(thread(panel, "cmt_1")).getByText("On it")).toBeTruthy()
    expect(within(thread(panel, "cmt_1")).getByText("Team member")).toBeTruthy()
    expect(panel.textContent).not.toContain("Someone")
    expect(within(panel).getByRole("button", { name: /^Open/ }).textContent).toBe("Open1")
    await act(async () => {
      fireEvent.click(within(thread(panel, "cmt_1")).getByRole("button", { name: "1 reply" }))
    })
    expect(panel.textContent).not.toContain("Internal")
    expect(panel.textContent).not.toContain("will see your reply")
    ui.unmount()
  })

  // A customer knows no shortcut. Guard proof: put "Press C" back in the empty hint; it then
  // names a key instead of the control Owen sees.
  test("lead to the first comment by the control the reader sees", async () => {
    serveGuest([])
    const { ui } = await open({ guest: true })
    const panel = await openPanel(ui)

    await waitFor(() => expect(within(panel).getByText("No comments yet")).toBeTruthy())
    expect(panel.textContent).toContain("Click")
    expect(panel.textContent).toContain("then a board to leave the first one.")
    expect(panel.textContent).not.toContain("Press C")
    expect(within(panel).getByLabelText("Comment")).toBeTruthy()
    ui.unmount()
  })

  // Guard proof: drop `guest` from the copy link's condition in ArtifactPageHeader; Owen is then
  // offered a link that opens nothing for anyone else.
  test("give a guest nothing to edit, and no link to pass on", async () => {
    serveGuest([])
    const { ui } = await open({ guest: true })
    await waitFor(() => expect(ui.getByRole("button", { name: /^Comments/ })).toBeTruthy())

    expect(ui.queryByRole("button", { name: "Copy link" })).toBeNull()
    expect(ui.queryByRole("button", { name: "Edit" })).toBeNull()
    ui.unmount()
  })
})

describe("links to a part of a canvas", () => {
  const link = (name: string) => `Copy link to ${name}`

  test("open the canvas on a board or a section, or the board full screen where it is copied", async () => {
    // Reproduce by dropping `{ open: true }` from the canvas's BoardFocus: both links are one.
    const copied: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    })
    try {
      serveComments([])
      const { ui } = await open()
      const press = (name: string, within = ui.container) =>
        act(async () => {
          const button = within.querySelector(`button[aria-label="${name}"]`)
          if (!button) throw new Error(`Expected ${name}.`)
          fireEvent.click(button)
        })

      await press(link("Home"))
      await press(link("Flow"))
      await press("Open Home")
      const board = ui.getByRole("dialog")
      await press(link("Home"), board)
      expect(within(board).getByRole("button", { name: "Link copied" })).toBeTruthy()

      const page = `${location.origin}/artifacts/${ARTIFACT_ID}`
      expect(copied).toEqual([`${page}?part=home`, `${page}?part=flow`, `${page}?part=home&open=1`])
    } finally {
      Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  test("are copied by Enter on the button, which opens no board", async () => {
    // A browser presses a button whose Enter nobody took. Reproduce by dropping the canvas's
    // check for Enter on a button: read, Home opens as well; edited with Home selected, the key
    // is taken, so nothing is copied, and Home opens.
    for (const edits of [false, true]) {
      serveComments([])
      const { ui } = await open({ edits })
      const home = ui.container.querySelector('.react-flow__node[data-id="home"]')
      if (!home) throw new Error("Expected the board.")
      if (edits) {
        await act(async () => {
          fireEvent.click(home)
        })
        expect(home.classList.contains("selected")).toBe(true)
      }

      const button = ui.getByRole("button", { name: link("Home") })
      await act(async () => {
        expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true)
      })
      expect(ui.queryByRole("dialog") === null).toBe(true)

      // On the board itself, it still opens it.
      await act(async () => {
        fireEvent.keyDown(home, { key: "Enter" })
      })
      expect(ui.getByRole("dialog")).toBeTruthy()
      ui.unmount()
    }
  })

  test("start no comment while one is being placed", async () => {
    // Reproduce by dropping the button check from the placing `onNodeClick`: the press on the
    // link's button places a comment on Home.
    serveComments([])
    const { ui } = await open()
    await openPanel(ui)
    const writing = () => ui.queryByRole("textbox") !== null

    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: link("Home") }))
    })
    expect(writing()).toBe(false)

    const home = ui.container.querySelector('.react-flow__node[data-id="home"]')
    if (!home) throw new Error("Expected the board.")
    await act(async () => {
      fireEvent.click(home)
    })
    expect(writing()).toBe(true)
    ui.unmount()
  })

  test("are not offered to a reader without the artifact's page", async () => {
    // Reproduce by dropping `links` from usePartLink: both are offered it.
    for (const reader of [{ guest: true }, { observed: true }]) {
      serveComments([])
      const { ui } = await open(reader)
      expect(ui.getByRole("button", { name: "Open Home" })).toBeTruthy()
      expect(ui.queryByRole("button", { name: link("Home") }) === null).toBe(true)
      expect(ui.queryByRole("button", { name: link("Flow") }) === null).toBe(true)
      ui.unmount()
    }
  })
})
