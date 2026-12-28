import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { client, type GetArtifactVersionResponse } from "@sixb/client"
import { configureSixbSharedBrowserClient } from "@sixb/client/browser"
import { SMALL_BOARD_PREVIEW_WIDTH } from "@sixb/core/artifacts"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, waitFor } from "@testing-library/react"
import { ArtifactPreview } from "../src"
import { artifactVersion, seedVersion, textFiles } from "./helpers/artifacts"
import { installDom } from "./helpers/dom"

// `ArtifactPreview` as a project's page mounts it: an id in, everything else read from the API.
// What each kind's picture looks like belongs to the tests of the cards that share it.

installDom([
  "document",
  "navigator",
  "location",
  "localStorage",
  "sessionStorage",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLIFrameElement",
  "Event",
  "MessageEvent",
  "EventTarget",
  "MutationObserver",
  "getComputedStyle",
])

// The box the page gives each preview. Happy DOM lays nothing out, and a page or a designed document
// opens once it knows how wide it is drawn.
const CARD = { width: 320, height: 200 }
let box = CARD
let unlay = () => {}

beforeAll(() => {
  const prototype = HTMLElement.prototype
  const before = ["clientWidth", "clientHeight"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(prototype, name)] as const
  )
  Object.defineProperties(prototype, {
    clientWidth: { configurable: true, get: () => box.width },
    clientHeight: { configurable: true, get: () => box.height },
  })
  unlay = () => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor)
      else Reflect.deleteProperty(prototype, name)
    }
  }
})

afterAll(() => unlay())

const BOARD = { id: "home", type: "board", file: "boards/home.html", x: 0, y: 0, w: 1000, h: 500 }

interface Sample {
  readonly version: GetArtifactVersionResponse
  readonly texts: Readonly<Record<string, string>>
}

function sample(
  artifactId: string,
  outline: GetArtifactVersionResponse["outline"],
  texts: Readonly<Record<string, string>>,
  more: Partial<GetArtifactVersionResponse> = {}
): Sample {
  const entry = Object.keys(texts)[0] ?? ""
  return {
    texts,
    version: artifactVersion({
      artifactId,
      title: `Title of ${artifactId}`,
      entry,
      outline,
      files: textFiles(texts, artifactId),
      ...more,
    }),
  }
}

function file(artifactId: string, name: string, mediaType: string, text = "bytes"): Sample {
  const made = sample(artifactId, { kind: "file", mediaType }, { [name]: text })
  const files = made.version.files.map((each) => ({ ...each, file: { ...each.file, mediaType } }))
  return { ...made, version: { ...made.version, files } }
}

const SAMPLES = {
  canvas: sample(
    "art_canvas",
    {
      kind: "canvas",
      items: [{ id: "home", type: "board", file: "boards/home.html", renderKey: "key-home" }],
    } as GetArtifactVersionResponse["outline"],
    { "canvas.json": JSON.stringify({ items: [BOARD] }) },
    { boardPreviews: { home: "ready" } }
  ),
  document: sample(
    "art_markdown",
    { kind: "document", headings: [] },
    { "document.md": "# Quarterly review\n\nEvery site is back in service.\n" }
  ),
  designed: sample(
    "art_designed",
    { kind: "document", format: "html", headings: [] },
    { "document.html": "<h1>Proposal</h1>" }
  ),
  sheet: sample(
    "art_sheet",
    {
      kind: "sheet",
      sheets: [{ name: "Parts", rows: 1, columns: ["Part", "On hand"] }],
      charts: [],
    } as GetArtifactVersionResponse["outline"],
    {
      "workbook.json": JSON.stringify({ sheets: [{ name: "Parts" }] }),
      "sheets/Parts.csv": "Part,On hand\nFan motor,22\n",
    }
  ),
  slides: sample(
    "art_slides",
    { kind: "slides", slides: [{ title: "Launch plan" }] },
    { "index.html": '<section class="slide"><h1>Launch plan</h1></section>' }
  ),
  page: sample(
    "art_page",
    { kind: "page", title: "Dispatch board" },
    { "index.html": "<h1>Dispatch board</h1>" }
  ),
  video: sample(
    "art_video",
    {
      kind: "video",
      width: 1280,
      height: 720,
      fps: 30,
      durationMs: 4000,
      scenes: [],
    } as unknown as GetArtifactVersionResponse["outline"],
    { "index.html": "<div></div>" }
  ),
  image: file("art_image", "photo.png", "image/png"),
  csv: file("art_csv", "visits.csv", "text/csv", "Site,Visits\nNorth,1284\n"),
  text: file("art_text", "notes.txt", "text/plain", "Left the unit running."),
  pdf: file("art_pdf", "agreement.pdf", "application/pdf"),
} as const

interface Asked {
  readonly path: string
  readonly grant: string | null
}

const original = client.getConfig()

/** The API's side: each sample by its id, a frame for what opens in one, and refusals by id. */
function api(): { readonly asked: Asked[]; readonly fetch: typeof fetch } {
  const asked: Asked[] = []
  const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const { pathname, searchParams } = new URL(request.url)
    asked.push({ path: pathname, grant: request.headers.get("x-sixb-share-grant") })

    const [, artifactId = "", rest = ""] =
      /^\/api\/artifacts\/([^/]+)\/versions\/[^/]+(.*)$/.exec(pathname) ?? []
    if (artifactId === "art_private") {
      return Response.json({ error: "Not shared", code: "not_shared" }, { status: 403 })
    }
    const found = Object.values(SAMPLES).find((each) => each.version.artifactId === artifactId)
    if (!found) return Response.json({ error: "Artifact not found" }, { status: 404 })

    if (rest === "") return Response.json(found.version)
    if (rest === "/content") return new Response(found.texts[searchParams.get("path") ?? ""])
    if (rest === "/frame") {
      return Response.json({
        path: `/api/artifact-frames/${artifactId}/`,
        expiresAt: "2099-01-01T00:00:00.000Z",
      })
    }
    return Response.json({ error: "Not found" }, { status: 404 })
  }
  return { asked, fetch: Object.assign(answer, { preconnect: fetch.preconnect }) }
}

function signedIn() {
  const server = api()
  client.setConfig({ baseUrl: "https://api.sixb.test", fetch: server.fetch })
  return server
}

/** With the retries the app's own query client has. */
function mount(...artifactIds: readonly string[]) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } })
  return render(
    <QueryClientProvider client={cache}>
      {artifactIds.map((artifactId, index) => (
        <ArtifactPreview key={index} artifactId={artifactId} />
      ))}
    </QueryClientProvider>
  )
}

afterEach(() => {
  box = CARD
  client.setConfig({ baseUrl: original.baseUrl, fetch: original.fetch })
})

/** What each kind shows once it is read: some of its own words, or an address it loads. */
const SHOWN: Readonly<
  Record<keyof typeof SAMPLES, { readonly text: string } | { readonly loads: string }>
> = {
  canvas: { loads: "/api/artifacts/art_canvas/versions/1/boards/home/preview" },
  document: { text: "Every site is back in service." },
  designed: { loads: "/api/artifact-frames/art_designed/document.html" },
  sheet: { text: "Fan motor" },
  slides: { loads: "/api/artifact-frames/art_slides/index.html" },
  page: { loads: "/api/artifact-frames/art_page/index.html" },
  video: { loads: "/api/artifacts/art_video/versions/1/poster" },
  image: { loads: "/api/artifacts/art_image/versions/1/content" },
  csv: { text: "1,284" },
  text: { text: "Left the unit running." },
  pdf: { text: "agreement.pdf" },
}

/** Every address the preview loads without the client: its pictures and its frame. */
function loads(container: Element): string[] {
  return [...container.querySelectorAll("img, image, iframe")].map(
    (element) => element.getAttribute("src") ?? element.getAttribute("href") ?? ""
  )
}

describe("an artifact's preview on a page of the project's", () => {
  test.each(Object.entries(SHOWN))(
    "shows a %s from its id alone, as a picture",
    async (name, shown) => {
      const { asked } = signedIn()
      const { artifactId } = SAMPLES[name as keyof typeof SAMPLES].version
      const { container } = mount(artifactId)

      await waitFor(() => {
        const there =
          "text" in shown
            ? container.textContent?.includes(shown.text)
            : loads(container).some((address) => address.includes(shown.loads))
        expect(there).toBe(true)
      })
      expect(asked[0]?.path).toBe(`/api/artifacts/${artifactId}/versions/latest`)

      // The project's own link and title are around it: it is not read out, clicked or focused.
      const picture = container.firstElementChild
      expect(picture?.getAttribute("aria-hidden")).toBe("true")
      expect(picture?.classList.contains("pointer-events-none")).toBe(true)
      expect(container.querySelectorAll("a, button, input, [tabindex='0']")).toHaveLength(0)
      expect([...container.querySelectorAll("iframe")].every((frame) => frame.inert)).toBe(true)
    }
  )

  // Reproduce by reading at once, without `useNearScreen`: both are read as they mount.
  test("reads nothing until it nears the screen, and an artifact shown twice once", async () => {
    const near: (() => void)[] = []
    class Observer {
      constructor(callback: IntersectionObserverCallback) {
        near.push(() => callback([{ isIntersecting: true }] as never, this as never))
      }
      observe() {}
      disconnect() {}
    }
    Object.assign(globalThis, { IntersectionObserver: Observer })
    try {
      const { asked } = signedIn()
      const { container } = mount("art_markdown", "art_markdown", "art_pdf")
      const [first, second] = near

      await act(async () => {
        first?.()
        second?.()
      })
      await waitFor(() =>
        expect(container.textContent?.split("Every site is back in service.")).toHaveLength(3)
      )
      // The third, still far down the page, asked for nothing, and the first two shared their reads.
      expect(asked.map(({ path }) => path)).toEqual([
        "/api/artifacts/art_markdown/versions/latest",
        "/api/artifacts/art_markdown/versions/1/content",
      ])
    } finally {
      Reflect.deleteProperty(globalThis, "IntersectionObserver")
    }
  })

  test.each([
    ["is gone", "art_gone", "lucide-file-x"],
    ["the reader can't open", "art_private", "lucide-lock"],
  ])("marks an artifact that %s without a word, and asks once", async (_, artifactId, mark) => {
    const { asked } = signedIn()
    const { container } = mount(artifactId)

    await waitFor(() => expect(container.querySelector(`.${mark}`) === null).toBe(false))
    expect(container.textContent).toBe("")
    expect(asked).toHaveLength(1)
  })

  // Reproduce by drawing the canvas as its card does, from the small pictures alone: the board
  // stays the small one in a box twice as wide as it.
  test("pictures a board at full size only where its small picture would blur", async () => {
    signedIn()
    const picture = async () => {
      const { container, unmount } = mount("art_canvas")
      await waitFor(() => expect(loads(container).length).toBe(1))
      const [address = ""] = loads(container)
      unmount()
      return new URL(address).searchParams.get("size")
    }

    expect(await picture()).toBe("small")
    box = { width: SMALL_BOARD_PREVIEW_WIDTH * 2, height: SMALL_BOARD_PREVIEW_WIDTH }
    // The full size is the address's default.
    expect(await picture()).toBeNull()
  })

  // Reproduce by dropping the key on what the preview shows: the second video's poster, missing,
  // leaves the first on its dark screen when it is shown again.
  test("starts afresh for another artifact, whatever the last one was missing", async () => {
    signedIn()
    const cache = new QueryClient()
    const other = artifactVersion({ ...SAMPLES.video.version, artifactId: "art_other_video" })
    for (const version of [SAMPLES.video.version, other]) {
      seedVersion(cache, version, {}, { as: "latest" })
    }
    const page = (artifactId: string) => (
      <QueryClientProvider client={cache}>
        <ArtifactPreview artifactId={artifactId} />
      </QueryClientProvider>
    )
    const { container, rerender } = render(page("art_other_video"))
    const missing = container.querySelector("img")
    expect(missing?.getAttribute("src")).toContain("/art_other_video/versions/1/poster")

    act(() => void missing?.dispatchEvent(new Event("error")))
    expect(loads(container)).toEqual([])

    rerender(page("art_video"))
    expect(loads(container).map((address) => new URL(address).pathname)).toEqual([
      "/api/artifacts/art_video/versions/1/poster",
    ])
  })

  // Reproduce by building an address without `withSharedAccess`, such as a board's: an `<img>`
  // sends no header, so the server refuses a guest's.
  test("reads as a shared link's guest: each request and each picture names the grant", async () => {
    const server = api()
    const guest = configureSixbSharedBrowserClient(
      { api: { baseUrl: "https://api.sixb.test" }, auth: { enabled: true } } as never,
      { grantId: "shr_guest", fetch: server.fetch }
    )
    try {
      const { container } = mount(
        ...Object.values(SAMPLES).map(({ version }) => version.artifactId)
      )
      await waitFor(() => {
        const addresses = loads(container)
        for (const shown of Object.values(SHOWN)) {
          if ("loads" in shown) {
            expect(addresses.some((address) => address.includes(shown.loads))).toBe(true)
          } else expect(container.textContent?.includes(shown.text)).toBe(true)
        }
      })

      const requests = server.asked.filter(({ path }) => path.startsWith("/api/artifacts/"))
      expect(requests.length).toBeGreaterThan(Object.keys(SAMPLES).length)
      expect(requests.filter(({ grant }) => grant !== "shr_guest")).toEqual([])
      // A frame's address is its own credential: the link it was minted under named the grant.
      const pictures = loads(container).filter((address) => !address.includes("/artifact-frames/"))
      expect(pictures).toHaveLength(3)
      expect(
        pictures.filter(
          (address) => new URL(address).searchParams.get("shareGrant") !== "shr_guest"
        )
      ).toEqual([])
    } finally {
      guest.dispose()
    }
  })
})
