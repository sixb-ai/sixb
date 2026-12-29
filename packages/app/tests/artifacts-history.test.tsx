import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { client, type GetArtifactResponse, type GetArtifactVersionResponse } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { startTransition, useLayoutEffect, useState } from "react"
import { MemoryRouter } from "react-router-dom"
import type { ViewerChrome } from "../src/artifacts/header-parts"
import {
  type ArtifactTarget,
  artifactLink,
  artifactTargetFromSearch,
  type ViewerTarget,
  withArtifactTarget,
} from "../src/artifacts/target"
import { Viewer } from "../src/artifacts/viewer"
import { installDom } from "./helpers/dom"

installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
  "EventTarget",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
])

// Radix picks its layout effect when it loads, a no-op without a `document`, and its menus then
// never mount. It is given React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

const ID = "art_h1st0ry001"
const bob = { type: "user", id: "usr_bob" } as const
const alice = { type: "user", id: "usr_alice" } as const
const original = client.getConfig()

/** Pads a minute into a moment of one morning, so a later revision is a later time. */
const minute = (at: number) => `2026-12-20T10:${String(at).padStart(2, "0")}:00.000Z`

type Entry = GetArtifactResponse["versions"][number]

/**
 * An artifact as the API holds it. Bob created version 1 at revision 1; version 2 is open: Bob
 * wrote revision 3, the Agent's turn replaced it with revision 4. A `restore` moves it on, and
 * keeps what it replaced.
 */
function server(access: GetArtifactResponse["access"] = "owner") {
  const text = new Map<string, string>([
    ["1", "First"],
    ["2", "By the agent"],
    ["r1", "First"],
    ["r3", "By Bob"],
  ])
  const points = [
    point(3, { reason: "turn", version: 2, createdAt: minute(4) }),
    // Taken of version 1 once it was created: the same content, which the version already names.
    point(1, { reason: "edit", version: 1, frozen: true, createdAt: minute(2) }),
  ]
  const latest: Entry = {
    version: 2,
    revision: 4,
    frozen: false,
    title: "Plan",
    author: bob,
    origin: { threadId: "thr_1", runId: "run_1" },
    createdAt: minute(2),
    updatedAt: minute(4),
  }
  const first: Entry = {
    version: 1,
    revision: 1,
    frozen: true,
    title: "Plan",
    author: bob,
    createdAt: minute(1),
    updatedAt: minute(1),
    frozenAt: minute(1),
    frozenBy: bob,
  }
  const requests: { readonly call: string; readonly body?: unknown }[] = []

  const detail = (): GetArtifactResponse => ({
    artifact: {
      id: ID,
      projectId: "proj",
      kind: "file",
      title: "Plan",
      owner: bob,
      latestVersion: 2,
      revision: latest.revision,
      createdAt: minute(1),
      updatedAt: latest.updatedAt,
    },
    versions: [latest, first],
    access,
  })
  const read = (ref: string): GetArtifactVersionResponse | null => {
    const content = text.get(ref)
    if (content === undefined) return null
    const held = points.find((entry) => `r${entry.revision}` === ref)
    const base = held ?? (ref === "1" ? first : latest)
    return {
      artifactId: ID,
      version: base.version,
      revision: base.revision,
      frozen: base.frozen,
      title: "Plan",
      entry: "plan.txt",
      files: [
        {
          path: "plan.txt",
          file: {
            blobId: `blob_${content}`,
            digest: `sha256:${content}`,
            sizeBytes: content.length,
            mediaType: "text/plain",
          },
        },
      ],
      outline: { kind: "file", mediaType: "text/plain" },
      references: [],
      author: base.author,
      createdAt: minute(1),
      updatedAt: base.updatedAt,
      ...(ref === "1" ? { frozenAt: minute(1), frozenBy: bob } : {}),
      ...(held ? { restorePoint: { reason: held.reason, createdAt: held.createdAt } } : {}),
    }
  }
  /** Writes the latest version, as anyone's change does. */
  const write = (content: string, author: Entry["author"]) => {
    latest.revision += 1
    latest.author = author
    latest.origin = undefined
    latest.updatedAt = minute(latest.revision)
    text.set("2", content)
  }

  const answer = async (input: Request): Promise<Response> => {
    const url = new URL(input.url)
    const path = url.pathname.replace(`/api/artifacts/${ID}`, "")
    const body = input.method === "GET" ? undefined : await input.json().catch(() => undefined)
    requests.push({ call: `${input.method} ${path || "/"}`, ...(body ? { body } : {}) })

    const [, ref = "", action] = /^\/versions\/([^/]+)(?:\/(.+))?$/.exec(path) ?? []
    const content = text.get(ref)
    if (path === "") return Response.json(detail())
    if (path === "/restore-points") return Response.json({ restorePoints: points })
    if (path === "/holders") return Response.json({ holders: [], hasMore: false })
    if (content === undefined) {
      const code = ref.startsWith("r") ? "restore_point_not_found" : "artifact_not_found"
      return Response.json({ error: "Not found", code }, { status: 404 })
    }
    if (action === "content") return new Response(content)
    if (action === undefined) return Response.json(read(ref))
    if (action !== "restore") return Response.json({ error: "Not found" }, { status: 404 })

    const { baseRevision } = body as { baseRevision: number }
    if (baseRevision !== latest.revision) {
      return Response.json(
        {
          error: "moved",
          code: "artifact_moved",
          latest: { version: 2, revision: latest.revision, author: latest.author },
        },
        { status: 409 }
      )
    }
    points.unshift(point(latest.revision, { reason: "restore", version: 2, createdAt: minute(30) }))
    text.set(`r${latest.revision}`, text.get("2") ?? "")
    write(content, bob)
    return Response.json({ artifact: detail().artifact, version: read("2") })
  }
  client.setConfig({
    baseUrl: "https://api.sixb.test",
    fetch: Object.assign(answer, {
      preconnect: globalThis.fetch.preconnect,
    }) as unknown as typeof fetch,
  })
  return {
    write,
    /** The restores asked for, by what each put back and from which revision. */
    restores: () =>
      requests
        .filter((request) => request.call.endsWith("/restore"))
        .map(({ call, body }) => [
          call.split("/").at(-2),
          (body as { baseRevision: number }).baseRevision,
        ]),
    asked: (call: string) => requests.some((request) => request.call === call),
  }
}

function point(
  revision: number,
  input: {
    readonly reason: "turn" | "restore" | "edit"
    readonly version: number
    readonly frozen?: boolean
    readonly createdAt: string
  }
) {
  return {
    artifactId: ID,
    revision,
    title: "Plan",
    author: bob,
    updatedAt: minute(revision),
    frozen: false,
    ...input,
  }
}

const roots: HTMLElement[] = []

/** The viewer on the artifact's own page, or as one of the panel's tabs. */
function open(place: "page" | "tab", version?: ArtifactTarget["version"]) {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queries.setQueryData(getAuthSessionQueryKey(), {
    authenticated: true,
    authEnabled: true,
    user: { id: bob.id, email: "bob@example.com", displayName: "Bob", groupIds: [] },
  })
  const actions = document.createElement("div")
  document.body.append(actions)
  roots.push(actions)
  const chrome: ViewerChrome =
    place === "page"
      ? {}
      : { tab: { actions, narrow: false, onDraft: () => {}, onDeleted: () => {} } }
  let shown: ViewerTarget | undefined
  function Host() {
    const [target, setTarget] = useState<ViewerTarget>({
      type: "artifact",
      artifactId: ID,
      ...(version === undefined ? {} : { version }),
    })
    shown = target
    // The app keeps the target in its address, which the router changes in a transition: a render
    // later than what the viewer sets itself.
    const change = (next: ViewerTarget) => startTransition(() => setTarget(next))
    return <Viewer target={target} onTargetChange={change} chrome={chrome} />
  }
  const ui = render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const press = async (name: string) => {
    const button = await ui.findByRole("button", { name })
    await act(async () => {
      fireEvent.click(button)
    })
  }
  return {
    ui,
    press,
    queries,
    /** What the address would say is shown. */
    ref: () => (shown?.type === "artifact" ? shown.version : undefined),
    /** Waits until the artifact's text is this. */
    shows: (content: string) => ui.findByText(content),
    bar: () => ui.container.querySelector("[data-artifact-past]"),
    /** Opens the history, from the pill on the page or More in a tab, and waits for its points. */
    history: async () => {
      const trigger = await ui.findByRole("button", {
        name: place === "page" ? /History$/ : "More",
      })
      await act(async () => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
      })
      if (place === "tab") {
        const entry = await ui.findByRole("menuitem", { name: /^History/ })
        await act(async () => {
          fireEvent.click(entry)
        })
      }
      await waitFor(() => expect(ui.queryByText("Loading…") === null).toBe(true))
      return ui.findAllByRole("menuitemradio")
    },
  }
}

async function choose(items: readonly HTMLElement[], name: string) {
  const item = items.find((entry) => entry.textContent?.startsWith(name))
  if (!item) throw new Error(`Expected "${name}" in the history.`)
  await act(async () => {
    fireEvent.click(item)
  })
}

beforeEach(() => client.setConfig({ baseUrl: "https://api.sixb.test" }))
afterEach(async () => {
  cleanup()
  for (const root of roots.splice(0)) root.remove()
  await new Promise((resolve) => setTimeout(resolve, 0))
})
afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: original.baseUrl, fetch: original.fetch })
})

for (const place of ["page", "tab"] as const) {
  describe(`an artifact's history, in the ${place}`, () => {
    test("opens what it was before the agent's turn, and comes back, changing nothing", async () => {
      const api = server()
      const viewer = open(place)
      await viewer.shows("By the agent")
      expect(viewer.bar() === null).toBe(true)

      const items = await viewer.history()
      // Newest first, versions and restore points together. Guard proof: drop the filter on
      // `frozen` in HistoryEntries, and version 1 is there twice, once as "Before edits".
      expect(items.map((item) => item.textContent?.replace(/(BO|Edited|Created).*/, ""))).toEqual([
        "Current",
        "Before the agent's turn",
        "Version 1",
      ])

      await choose(items, "Before the agent's turn")
      await viewer.shows("By Bob")
      expect(viewer.ref()).toBe("r3")
      expect(viewer.bar()?.textContent).toStartWith("Before the agent's turnDec 20")

      await viewer.press("Back to current")
      await viewer.shows("By the agent")
      expect(viewer.ref()).toBeUndefined()
      expect(viewer.bar() === null).toBe(true)
      expect(api.restores()).toEqual([])
    })

    test("restores what is on show, and undoes it", async () => {
      const api = server()
      const viewer = open(place, 1)
      await viewer.shows("First")
      expect(viewer.bar()?.textContent).toStartWith("Version 1")

      // Guard proof: clear `restored` in useRestore whenever `past` is true, not as it turns true:
      // the undo is gone before the address leaves the past.
      await viewer.press("Restore")
      await waitFor(() => expect(viewer.bar()?.textContent).toBe("RestoredUndo"))
      expect(viewer.ref()).toBeUndefined()
      await viewer.shows("First")

      await viewer.press("Undo")
      await viewer.shows("By the agent")
      expect(viewer.bar() === null).toBe(true)
      expect(api.restores()).toEqual([
        ["1", 4],
        ["r4", 5],
      ])
    })
  })
}

describe("restoring from the past", () => {
  // Guard proof: restore from `detail.artifact.revision` in useRestore. The viewer hears of Alice's
  // change while Bob reads the past, and his restore replaces it without a word.
  test("stops when someone else changed the artifact meanwhile, then goes over it if asked again", async () => {
    const api = server()
    const viewer = open("page")
    await viewer.shows("By the agent")
    await choose(await viewer.history(), "Before the agent's turn")
    await viewer.shows("By Bob")

    api.write("By Alice", alice)
    await act(async () => {
      await viewer.queries.invalidateQueries()
    })
    await viewer.press("Restore")
    await waitFor(() =>
      expect(viewer.bar()?.textContent).toContain(
        "It changed while you were looking. Restore again to replace it."
      )
    )
    expect(viewer.ref()).toBe("r3")

    await viewer.press("Restore")
    await waitFor(() => expect(viewer.bar()?.textContent).toBe("RestoredUndo"))
    expect(api.restores()).toEqual([
      ["r3", 4],
      ["r3", 5],
    ])
  })

  // Guard proof: drop `own` from useRestore. A live document saves what Bob typed a moment after he
  // opened the past, and his restore is refused for his own change.
  test("goes over what the reader changed themselves right before", async () => {
    const api = server()
    const viewer = open("page")
    await viewer.shows("By the agent")
    await choose(await viewer.history(), "Before the agent's turn")
    await viewer.shows("By Bob")

    api.write("Typed by Bob", bob)
    await act(async () => {
      await viewer.queries.invalidateQueries()
    })
    await viewer.press("Restore")
    await waitFor(() => expect(viewer.bar()?.textContent).toBe("RestoredUndo"))
    expect(api.restores()).toEqual([["r3", 5]])
  })

  test("undoes nothing once someone else changed the artifact", async () => {
    // Guard proof: undo from the artifact's revision now, not the one the restore left.
    const api = server()
    const viewer = open("page", 1)
    await viewer.shows("First")
    await viewer.press("Restore")
    await waitFor(() => expect(viewer.bar()?.textContent).toBe("RestoredUndo"))

    api.write("By Alice", alice)
    await act(async () => {
      await viewer.queries.invalidateQueries()
    })
    await viewer.press("Undo")
    await waitFor(() =>
      expect(viewer.bar()?.textContent).toBe("RestoredIt changed since, so it was not undone.")
    )
    await viewer.shows("By Alice")
  })

  test("is for whoever may change the artifact: a reader opens the created versions alone", async () => {
    // Guard proof: pass `canRestore` whatever the access in ArtifactView, or read the restore
    // points for any reader in useArtifactHistory.
    const api = server("read")
    const viewer = open("page")
    await viewer.shows("By the agent")
    const items = await viewer.history()
    expect(items).toHaveLength(2)
    expect(api.asked("GET /restore-points")).toBe(false)

    await choose(items, "Version 1")
    await viewer.shows("First")
    expect(viewer.ui.queryByRole("button", { name: "Restore" }) === null).toBe(true)
    expect(viewer.ui.queryByRole("button", { name: "Back to current" }) !== null).toBe(true)
  })
})

describe("a link to the past", () => {
  test("names a restore point beside the versions, and drops the version that is current", () => {
    const params = (search: string) => new URLSearchParams(search)
    expect(artifactTargetFromSearch(params(`artifact=${ID}&v=r12`))?.version).toBe("r12")
    expect(artifactTargetFromSearch(params(`artifact=${ID}&v=2`))?.version).toBe(2)
    for (const malformed of ["r0", "r", "0", "-1", "1.5", "latest", "r1x"]) {
      const target = artifactTargetFromSearch(params(`artifact=${ID}&v=${malformed}`))
      expect(target, malformed).toEqual({ type: "artifact", artifactId: ID })
    }

    const target: ArtifactTarget = { type: "artifact", artifactId: ID, version: "r12" }
    expect(withArtifactTarget(params(""), target).toString()).toBe(`artifact=${ID}&v=r12`)
    expect(artifactLink(target, 2, "https://app.sixb.test")).toBe(
      `https://app.sixb.test/artifacts/${ID}?v=r12`
    )
    expect(artifactLink({ ...target, version: 2 }, 2, "https://app.sixb.test")).toBe(
      `https://app.sixb.test/artifacts/${ID}`
    )
  })

  test("says when its restore point is no longer kept, with the way back to the current one", async () => {
    // Guard proof: show LoadFailure for every error in ArtifactView: it says the artifact is gone.
    for (const [ref, says] of [
      ["r2", "This restore point is no longer kept"],
      [9, "This version does not exist"],
    ] as const) {
      server()
      const viewer = open("page", ref)
      await viewer.shows(says)
      await viewer.press("Back to current")
      await viewer.shows("By the agent")
      viewer.ui.unmount()
    }
  })
})
