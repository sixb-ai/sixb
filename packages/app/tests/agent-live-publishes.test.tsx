import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { ArtifactPanelRoot, useArtifactPanel } from "../src/agent/artifact-panel"
import { createLiveRunState, type LiveRunState } from "../src/agent/live-run"
import type { NormalizedPart } from "../src/agent/parts"
import { artifactsBeingWritten } from "../src/agent/publish-artifact/interpret"
import { useLivePublishes } from "../src/agent/publish-artifact/use-live-publishes"
import { installDom } from "./helpers/dom"
import { publishRan, ran, recorded, running } from "./helpers/published"

const browser = installDom([
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Event",
  "EventTarget",
  "MouseEvent",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

const review = { id: "art_review0001", title: "Q3 review" }
const published = [recorded(review)]

function Conversation({ live }: { readonly live: LiveRunState }) {
  useLivePublishes(live)
  const panel = useArtifactPanel()
  return (
    <>
      <button
        type="button"
        onClick={() => panel?.open({ type: "artifact", artifactId: "art_reading0002" })}
      >
        Read another
      </button>
      <output data-testid="open">{panel?.openKey ?? "none"}</output>
    </>
  )
}

/** A conversation whose run publishes its first artifact once it is on screen. */
async function publishInto(compact: boolean, runId: string, mounted = true) {
  const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
  const ui = (artifacts: LiveRunState["artifacts"]) => (
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <ArtifactPanelRoot compact={compact} scopeKey="thread">
          <Conversation live={{ ...createLiveRunState(runId), active: true, artifacts }} />
        </ArtifactPanelRoot>
      </MemoryRouter>
    </QueryClientProvider>
  )
  if (!mounted) {
    // The run published before the conversation mounted, as when a phone opens it mid-run.
    let view: ReturnType<typeof render> | undefined
    await act(async () => {
      view = render(ui(published))
    })
    return view?.getByTestId("open").textContent
  }
  const view = render(ui([]))
  expect(view.getByTestId("open").textContent).toBe("none")
  await act(async () => {
    view.rerender(ui(published))
  })
  return view.getByTestId("open").textContent
}

describe("a run's first publish", () => {
  test("opens the artifact beside the conversation", async () => {
    expect(await publishInto(false, "run_beside")).toBe("artifact:art_review0001")
  })

  test("leaves it to its card where the panel would open as a dialog", async () => {
    // A dialog takes focus, the composer's included, while the Agent is still working. The dock
    // with no room beside it opens the panel as one, as a phone does. Reproduce by dropping the
    // presentation check from useLivePublishes: the artifact opens.
    expect(await publishInto(true, "run_docked")).toBe("none")
  })

  test("leaves the reader on what they are reading, and waits in a tab of its own", async () => {
    // Reproduce by dropping `!reading` from useLivePublishes: the review takes the other's place.
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    const ui = (artifacts: LiveRunState["artifacts"]) => (
      <QueryClientProvider client={cache}>
        <MemoryRouter>
          <ArtifactPanelRoot scopeKey="thread">
            <Conversation
              live={{ ...createLiveRunState("run_reading"), active: true, artifacts }}
            />
          </ArtifactPanelRoot>
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(ui([]))
    await act(async () => view.getByText("Read another").click())
    await act(async () => view.rerender(ui(published)))
    expect(view.getByTestId("open").textContent).toBe("artifact:art_reading0002")
    expect(view.getAllByRole("tab").length).toBe(2)
    expect(view.getAllByRole("tab")[1]?.textContent).toEndWith(", Updated")
  })

  test("leaves it to its card on a phone that opens the conversation mid-run", async () => {
    // The panel learns the width after its first render. Reproduce by dropping the viewport check
    // from useLivePublishes: the artifact opens, as a dialog.
    browser.happyDOM.setViewport({ width: 390, height: 844 })
    try {
      expect(await publishInto(false, "run_phone", false)).toBe("none")
    } finally {
      browser.happyDOM.setViewport({ width: 1024, height: 768 })
    }
  })
})

describe("a run's writes to an artifact", () => {
  /** A publish that wrote the current version, version 2, at `revision`. */
  const wrote = (revision: number) => recorded({ ...review, version: 2, revision, created: false })

  test("each read the artifact again, though its version stays the same", async () => {
    // Reproduce by keeping a write by its version: the second write reads nothing again, and the
    // open version shows what the first left.
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    const invalidated: unknown[] = []
    const invalidate = cache.invalidateQueries.bind(cache)
    cache.invalidateQueries = ((filters) => {
      invalidated.push(filters?.queryKey)
      return invalidate(filters)
    }) as typeof cache.invalidateQueries
    const ui = (artifacts: LiveRunState["artifacts"]) => (
      <QueryClientProvider client={cache}>
        <MemoryRouter>
          <ArtifactPanelRoot compact={false} scopeKey="thread">
            <Conversation live={{ ...createLiveRunState("run_writes"), active: true, artifacts }} />
          </ArtifactPanelRoot>
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(ui([wrote(5)]))
    const reads = () =>
      invalidated.filter(
        (key) =>
          JSON.stringify(key) ===
          JSON.stringify([{ _id: "getArtifactVersion", path: { artifactId: "art_review0001" } }])
      ).length
    expect(reads()).toBe(1)

    await act(async () => {
      view.rerender(ui([wrote(7)]))
    })
    expect(reads()).toBe(2)
  })

  // Reproduce: return nothing from artifactsBeingWritten for a folder a pull brought; its tab then
  // says nothing while the revision is on its way.
  test("say so in its tab while a command writes it", async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    const pulled = ran("sixb artifacts pull art_review0001 work/review", {
      stdout: `${JSON.stringify({ id: "art_review0001", title: "Q3 review", folder: "work/review" })}\n`,
    })
    const ui = (parts: readonly NormalizedPart[]) => (
      <QueryClientProvider client={cache}>
        <MemoryRouter>
          <ArtifactPanelRoot scopeKey="thread">
            <Conversation
              live={{
                ...createLiveRunState("run_writing"),
                active: true,
                artifacts: published,
                parts,
              }}
            />
          </ArtifactPanelRoot>
        </MemoryRouter>
      </QueryClientProvider>
    )
    expect(artifactsBeingWritten([pulled])).toEqual([])
    const parts = [pulled, running("cd work && sixb artifacts publish review/")]
    expect(artifactsBeingWritten(parts)).toEqual(["art_review0001"])
    expect(
      artifactsBeingWritten([publishRan("review", review), running("sixb artifacts publish other")])
    ).toEqual([])

    const view = render(ui([]))
    await act(async () => view.rerender(ui(parts)))
    expect(view.getByRole("tab").querySelector(".animate-spin") === null).toBe(false)
  })
})
