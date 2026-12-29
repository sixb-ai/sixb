import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { BlobStorageError } from "@sixb/core/blob-storage/server"
import {
  createArtifactFrame,
  HYPERFRAMES_VERSION,
  injectFrameAssets,
} from "@sixb/core/internal/artifacts/frames"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const PROJECT_ID = "artifact-frame-tests"
const DECK = `<!doctype html>
<html lang="en">
<head><title>Q3 review</title><link rel="stylesheet" href="deck.css"></head>
<body>
<section class="slide title"><h1>Q3 review</h1></section>
<section class="slide"><h2>Revenue grew 18%</h2><img src="img/chart.svg" alt=""></section>
</body>
</html>`

function createApp() {
  const storage = new InMemoryStorage()
  const blobStorage = new InMemoryBlobStorage()
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage,
    auth: { id: "test", kind: "dev" as const },
  })
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  const put = async (path: string, body: string, mediaType: string) => ({
    path,
    file: await blobStorage.put({
      body: new TextEncoder().encode(body),
      fileName: path,
      mediaType,
    }),
  })
  return { app, storage, blobStorage, put }
}

function artifactStorage(storage: InMemoryStorage) {
  if (!storage.artifacts) throw new Error("Expected artifact storage.")
  return storage.artifacts
}

async function session(storage: InMemoryStorage, userId: string) {
  const credential = createSessionCredential(`ses_${userId}`)
  await storage.auth.users.create({
    id: userId,
    projectId: PROJECT_ID,
    email: `${userId}@acme.com`,
  })
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId: PROJECT_ID,
    userId,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-10-17T10:00:00.000Z"),
    expiresAt: new Date("2099-10-17T10:00:00.000Z"),
  })
  const cookie = `sixb_session_app=${credential.cookieValue}`
  return {
    headers: { cookie },
    mutationHeaders: {
      cookie: `${cookie}; sixb_csrf_app=csrf_1`,
      "x-sixb-csrf": "csrf_1",
      "content-type": "application/json",
    },
  }
}

const url = (path: string) => `http://localhost${path}`

type Fixture = ReturnType<typeof createApp>
type Session = Awaited<ReturnType<typeof session>>

async function publish(
  { app }: Fixture,
  as: Session,
  kind: string,
  files: Awaited<ReturnType<Fixture["put"]>>[]
) {
  const response = await app.fetch(
    new Request(url("/api/artifacts"), {
      method: "POST",
      headers: as.mutationHeaders,
      body: JSON.stringify({ kind, title: "Untitled", files }),
    })
  )
  expect(response.status).toBe(201)
  return await response.json()
}

/** Writes an artifact's open version again. */
async function rewrite(
  { app }: Fixture,
  as: Session,
  artifactId: string,
  kind: string,
  files: Awaited<ReturnType<Fixture["put"]>>[]
) {
  const response = await app.fetch(
    new Request(url(`/api/artifacts/${artifactId}/content`), {
      method: "PUT",
      headers: as.mutationHeaders,
      body: JSON.stringify({ kind, title: "Untitled", files }),
    })
  )
  expect(response.status).toBe(200)
}

/** Creates an artifact's open version: the next write opens a new one. */
async function freeze({ app }: Fixture, as: Session, artifactId: string, baseRevision: number) {
  const response = await app.fetch(
    new Request(url(`/api/artifacts/${artifactId}/freeze`), {
      method: "POST",
      headers: as.mutationHeaders,
      body: JSON.stringify({ baseRevision }),
    })
  )
  expect(response.status).toBe(200)
}

async function mint({ app }: Fixture, as: Session, artifactId: string, version = "1") {
  return app.fetch(
    new Request(url(`/api/artifacts/${artifactId}/versions/${version}/frame`), {
      method: "POST",
      headers: as.mutationHeaders,
    })
  )
}

async function remove({ app }: Fixture, as: Session, artifactId: string) {
  const response = await app.fetch(
    new Request(url(`/api/artifacts/${artifactId}`), {
      method: "DELETE",
      headers: as.mutationHeaders,
    })
  )
  expect(response.status).toBe(200)
}

/** A published deck, and a frame for its first version opened by its owner. */
async function deck() {
  const fixture = createApp()
  const alice = await session(fixture.storage, "alice")
  const files = [
    await fixture.put("index.html", DECK, "text/html"),
    await fixture.put("deck.css", ".slide { color: red }", "text/css"),
    await fixture.put(
      "img/chart.svg",
      "<svg xmlns='http://www.w3.org/2000/svg'/>",
      "image/svg+xml"
    ),
  ]
  const published = await publish(fixture, alice, "slides", files)
  const minted = await mint(fixture, alice, published.artifact.id)
  expect(minted.status).toBe(200)
  const frame = (await minted.json()) as { path: string; expiresAt: string }
  return { ...fixture, alice, published, frame }
}

/** The headers every frame response carries, whatever it answers. */
function expectFrameHeaders(response: Response, label: string) {
  expect(response.headers.get("content-security-policy"), label).toContain("sandbox allow-scripts")
  expect(response.headers.get("access-control-allow-origin"), label).toBe("*")
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer")
}

describe("a deck's frame", () => {
  test("serves the entry with the kit and the runtime first in its head, once", async () => {
    const { app, frame } = await deck()
    expect(frame.path).toMatch(/^\/api\/artifact-frames\/[A-Za-z0-9_-]{43}\/$/)
    const response = await app.fetch(new Request(url(`${frame.path}index.html`)))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const html = await response.text()
    expect(html).toContain(
      '<head><link rel="stylesheet" href="__sixb/deck.css"><script src="__sixb/runtime.js" data-sixb-layout="deck"></script><title>'
    )
    expect(html.match(/__sixb\/runtime\.js/g)).toHaveLength(1)

    const runtime = await app.fetch(new Request(url(`${frame.path}__sixb/runtime.js`)))
    expect(runtime.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
    expect(await runtime.text()).toContain("sixb-frame/1")
    const kit = await app.fetch(new Request(url(`${frame.path}__sixb/deck.css`)))
    expect(await kit.text()).toContain("@layer sixb-kit")
  })

  test("serves a page's entry in the page layout, with the page's kit, and its data beside it", async () => {
    // Reproduce by giving a page the deck's layout in frames/entries.ts: its entry asks for the
    // deck's kit and its runtime lays it out as slides.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const page = await publish(fixture, alice, "page", [
      await fixture.put(
        "index.html",
        "<!doctype html><html><head><title>Planner</title></head><body><main></main></body></html>",
        "text/html"
      ),
      await fixture.put("data/units.json", '[{"unit":"V-12"}]', "application/json"),
    ])
    const minted = await mint(fixture, alice, page.artifact.id)
    expect(minted.status).toBe(200)
    const { path } = (await minted.json()) as { path: string }
    const html = await (await fixture.app.fetch(new Request(url(`${path}index.html`)))).text()
    expect(html).toContain(
      '<head><link rel="stylesheet" href="__sixb/page.css"><script src="__sixb/runtime.js" data-sixb-layout="page"></script><title>'
    )
    const kit = await fixture.app.fetch(new Request(url(`${path}__sixb/page.css`)))
    expect(await kit.text()).toContain(".card {")
    const data = await fixture.app.fetch(new Request(url(`${path}data/units.json`)))
    expect(await data.json()).toEqual([{ unit: "V-12" }])
  })

  test("serves a designed document in the document layout, with its paper and its sections marked", async () => {
    // Reproduce by passing no paper to injectFrameAssets in routes/artifact-frames.ts: the
    // runtime gets no sheet to cut the document into pages by.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const proposal = await publish(fixture, alice, "document", [
      await fixture.put(
        "document.html",
        '<!doctype html><html><head><link rel="stylesheet" href="design.css"></head><body><h1>Proposal</h1><h2>Pricing</h2></body></html>',
        "text/html"
      ),
      await fixture.put("design.css", "@page { size: letter; margin: 1in }", "text/css"),
    ])
    const minted = await mint(fixture, alice, proposal.artifact.id)
    expect(minted.status).toBe(200)
    const { path } = (await minted.json()) as { path: string }
    const html = await (await fixture.app.fetch(new Request(url(`${path}document.html`)))).text()
    expect(html).toContain(
      '<head><link rel="stylesheet" href="__sixb/document.css"><script src="__sixb/runtime.js" data-sixb-layout="document" data-sixb-paper="816 1056 96 96 96 96"></script>'
    )
    expect(html).toContain(
      '<h1 data-sixb-section="proposal">Proposal</h1><h2 data-sixb-section="pricing">Pricing</h2>'
    )
    const kit = await fixture.app.fetch(new Request(url(`${path}__sixb/document.css`)))
    expect(await kit.text()).toContain(".sixb-paper {")

    // Reproduce by marking a canvas's board alone for editing in routes/artifact-frames.ts: the
    // document comes back unmarked, and nothing in it takes the reader's typing.
    const editing = await (
      await fixture.app.fetch(new Request(url(`${path}document.html?sixb-edit`)))
    ).text()
    expect(editing).toContain('<h2 data-sixb-at="body>h2:0" data-sixb-edit="text" data-sixb-text="')
    expect(editing).toContain('data-sixb-section="pricing">Pricing</h2>')
  })

  test("serves a frozen designed document with the values written in, and no field to read again", async () => {
    // Reproduce by serving a frozen version's entry as stored in routes/artifact-frames.ts: its
    // frame reads its fields again, and shows what the objects hold now.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const proposal = await publish(fixture, alice, "document", [
      await fixture.put(
        "document.html",
        '<!doctype html><html><body><p data-sixb-field="number">Q-1</p><ul><li data-sixb-each="milestones">Kickoff</li></ul></body></html>',
        "text/html"
      ),
    ])
    const served = async () => {
      const minted = await mint(fixture, alice, proposal.artifact.id)
      const { path } = (await minted.json()) as { path: string }
      return (await fixture.app.fetch(new Request(url(`${path}document.html`)))).text()
    }
    expect(await served()).toContain('<p data-sixb-field="number">Q-1</p>')

    await freeze(fixture, alice, proposal.artifact.id, proposal.artifact.revision)
    const frozen = await served()
    expect(frozen).toContain("<p>Q-1</p><ul><li>Kickoff</li></ul>")
    expect(frozen).not.toContain("data-sixb-field")
    expect(frozen).not.toContain("data-sixb-each")
  })

  test("serves each of a canvas's boards as a page under one link, and its shared files as they are", async () => {
    // Reproduce by listing only a version's entry in frames/entries.ts: a canvas's entry is its
    // canvas.json, so its boards are served without the kit and the runtime.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const board = (id: string, x: number) => ({
      id,
      type: "board",
      file: `boards/${id}.html`,
      x,
      y: 0,
      w: 390,
      h: 844,
    })
    const canvas = await publish(fixture, alice, "canvas", [
      await fixture.put(
        "canvas.json",
        JSON.stringify({ items: [board("welcome", 0), board("region", 550)] }),
        "application/json"
      ),
      await fixture.put(
        "boards/welcome.html",
        "<html><head></head><body>Welcome</body></html>",
        "text/html"
      ),
      await fixture.put(
        "boards/region.html",
        "<html><head></head><body>Region</body></html>",
        "text/html"
      ),
      await fixture.put("boards/shared.css", "body { margin: 0 }", "text/css"),
    ])
    const minted = await mint(fixture, alice, canvas.artifact.id)
    expect(minted.status).toBe(200)
    const { path } = (await minted.json()) as { path: string }
    for (const id of ["welcome", "region"]) {
      const html = await (
        await fixture.app.fetch(new Request(url(`${path}boards/${id}.html`)))
      ).text()
      expect(html).toContain(
        '<head><link rel="stylesheet" href="../__sixb/page.css"><script src="../__sixb/runtime.js" data-sixb-layout="page"></script></head>'
      )
    }
    // A board in a folder finds the kit at the frame's root, where it is served. Reproduce by
    // injecting __sixb/ relative to the board: the browser asks for boards/__sixb/page.css.
    const kit = await fixture.app.fetch(new Request(url(`${path}__sixb/page.css`)))
    expect(kit.status).toBe(200)
    const css = await fixture.app.fetch(new Request(url(`${path}boards/shared.css`)))
    expect(await css.text()).toBe("body { margin: 0 }")
  })

  // Guard proof: drop the `sixb-edit` branch from the frame route; the board comes back as it is,
  // with no address for the runtime to edit by.
  test("serves a canvas's board for editing with its static elements addressed, when asked", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const canvas = await publish(fixture, alice, "canvas", [
      await fixture.put(
        "canvas.json",
        JSON.stringify({
          items: [
            {
              id: "welcome",
              type: "board",
              file: "boards/welcome.html",
              x: 0,
              y: 0,
              w: 390,
              h: 844,
            },
          ],
        }),
        "application/json"
      ),
      await fixture.put(
        "boards/welcome.html",
        "<html><head></head><body><h1>Welcome</h1></body></html>",
        "text/html"
      ),
    ])
    const { path } = (await (await mint(fixture, alice, canvas.artifact.id)).json()) as {
      path: string
    }
    const board = async (query: string) =>
      (await fixture.app.fetch(new Request(url(`${path}boards/welcome.html${query}`)))).text()

    expect(await board("")).toContain("<body><h1>Welcome</h1></body>")
    expect(await board("?sixb-edit")).toContain(
      '<body data-sixb-at="body" data-sixb-edit="box"><h1 data-sixb-at="body>h1:0" data-sixb-edit="text" data-sixb-text="'
    )
  })

  test("keeps serving a canvas's boards while only its items move, and stops once a board changes", async () => {
    // Reproduce by keeping canvas.json in frameFilesDigest: each save of a canvas edited live
    // ends the link its boards run under, and they go blank.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const files = (x: number, welcome: string) =>
      Promise.all([
        fixture.put(
          "canvas.json",
          JSON.stringify({
            items: [
              {
                id: "welcome",
                type: "board",
                file: "boards/welcome.html",
                x,
                y: 0,
                w: 390,
                h: 844,
              },
            ],
          }),
          "application/json"
        ),
        fixture.put(
          "boards/welcome.html",
          `<html><head></head><body>${welcome}</body></html>`,
          "text/html"
        ),
      ])
    const canvas = await publish(fixture, alice, "canvas", await files(0, "Welcome"))
    const id = canvas.artifact.id
    const { path } = (await (await mint(fixture, alice, id)).json()) as { path: string }
    const board = () => fixture.app.fetch(new Request(url(`${path}boards/welcome.html`)))

    await rewrite(fixture, alice, id, "canvas", await files(200, "Welcome"))
    const moved = await board()
    expect(moved.status).toBe(200)
    expect(await moved.text()).toContain("Welcome")

    await rewrite(fixture, alice, id, "canvas", await files(200, "Hello"))
    expect((await board()).status).toBe(404)
  })

  // Guard proof: leave `restorePoint` out of the grant in createArtifactFrame; the link then serves
  // the version the restore point was taken of, whose files differ, and finds nothing.
  test("serves a restore point as it was, while the version it was taken of changes", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const page = async (words: string) => [
      await fixture.put("index.html", `<!doctype html><body><p>${words}</p></body>`, "text/html"),
    ]
    const { artifact } = await publish(fixture, alice, "page", await page("First"))
    await freeze(fixture, alice, artifact.id, 1)
    await rewrite(fixture, alice, artifact.id, "page", await page("Second"))
    // Restoring version 1 keeps what it replaces, revision 3, as a restore point.
    const restored = await fixture.app.fetch(
      new Request(url(`/api/artifacts/${artifact.id}/versions/1/restore`), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ baseRevision: 3 }),
      })
    )
    expect(await restored.json()).toMatchObject({ version: { version: 2, revision: 4 } })

    const { path } = (await (await mint(fixture, alice, artifact.id, "r3")).json()) as {
      path: string
    }
    const served = () => fixture.app.fetch(new Request(url(`${path}index.html`)))
    expect(await (await served()).text()).toContain("<p>Second</p>")

    await rewrite(fixture, alice, artifact.id, "page", await page("Third"))
    expect(await (await served()).text()).toContain("<p>Second</p>")

    const gone = await mint(fixture, alice, artifact.id, "r9")
    expect(gone.status).toBe(404)
    expect(await gone.json()).toMatchObject({ code: "restore_point_not_found" })
  })

  test("serves the version's files, and nothing else, under its policy", async () => {
    const { app, frame } = await deck()
    const base = `http://api.localhost${frame.path}`
    for (const [path, status] of [
      ["deck.css", 200],
      ["img/chart.svg", 200],
      ["missing.css", 404],
      // `..` never gets here: URLs normalize it, `%2E%2E` included, out of the token's path.
      ["img/missing.svg", 404],
    ] as const) {
      const response = await app.fetch(new Request(url(`${frame.path}${path}`)))
      expect(response.status).toBe(status)
      // Every response carries the policy, 404s included.
      const policy = response.headers.get("content-security-policy") ?? ""
      // Its page reads rows as the reader, and opens no window to take them elsewhere: the app
      // opens its web links. Reproduce by putting `allow-popups` back in the frame's policy.
      expect(policy).toContain("sandbox allow-scripts allow-modals")
      expect(policy).not.toContain("allow-popups")
      expect(policy).not.toContain("allow-same-origin")
      expect(policy).toContain(`script-src ${base} 'unsafe-inline'`)
      expect(policy).toContain("frame-ancestors 'self' http://app.localhost")
      expect(response.headers.get("access-control-allow-origin")).toBe("*")
    }
    const css = await app.fetch(new Request(url(`${frame.path}deck.css`)))
    expect(css.headers.get("content-disposition")).toBe("inline")
    expect(await css.text()).toBe(".slide { color: red }")
  })

  test("is opened only by who may read the deck, and stops at its expiry", async () => {
    const fixture = await deck()
    const { app, storage, alice, published, frame } = fixture
    const bob = await session(storage, "bob")
    expect((await mint(fixture, bob, published.artifact.id)).status).toBe(403)

    const artifacts = artifactStorage(storage)
    const version = await artifacts.getVersion({
      projectId: PROJECT_ID,
      artifactId: published.artifact.id,
      version: 1,
    })
    if (!version) throw new Error("Expected the deck's version.")
    const expired = await createArtifactFrame({
      projectId: PROJECT_ID,
      storage: artifacts,
      version,
      now: new Date(Date.now() - 2 * 60 * 60 * 1000),
    })
    expect((await app.fetch(new Request(url(`${expired.path}index.html`)))).status).toBe(404)
    expect((await app.fetch(new Request(url(`${frame.path}index.html`), alice))).status).toBe(200)
    expect(
      (await app.fetch(new Request(url(`/api/artifact-frames/${"x".repeat(43)}/index.html`))))
        .status
    ).toBe(404)
  })

  test("stops serving once its deck is deleted", async () => {
    // Two guards hold this: deleting an artifact deletes its frame grants, and resolveArtifactFrame
    // answers null for a deleted version. Reproduce by dropping both (InMemoryArtifactStorage's
    // delete keeping the grants): the route then fails on the missing version, a 500.
    const fixture = await deck()
    await remove(fixture, fixture.alice, fixture.published.artifact.id)
    for (const path of ["index.html", "deck.css", "__sixb/deck.css"]) {
      const response = await fixture.app.fetch(new Request(url(`${fixture.frame.path}${path}`)))
      expect(response.status, path).toBe(404)
      expectFrameHeaders(response, path)
    }
  })

  test("takes requests from the frame's opaque origin, and no other route does", async () => {
    // Reproduce by letting isAllowedApiBrowserOrigin throw on `null` again: the CORS plugin then
    // answers what a deck loads in CORS mode with the error, under none of the frame's headers.
    // Dropping the frame prefix from rejectDisallowedBrowserOrigin refuses it with a 403.
    const { app, frame } = await deck()
    const fromFrame = await app.fetch(
      new Request(url(`${frame.path}deck.css`), { headers: { origin: "null" } })
    )
    expect(fromFrame.status).toBe(200)
    expectFrameHeaders(fromFrame, "deck.css")
    expect(fromFrame.headers.get("content-type")).toBe("text/css")
    expect(await fromFrame.text()).toBe(".slide { color: red }")
    const elsewhere = await app.fetch(
      new Request(url("/api/artifacts"), { headers: { origin: "null" } })
    )
    expect(elsewhere.status).toBe(403)
  })

  test("takes only reads from the frame's opaque origin", async () => {
    // Reproduce by dropping the method check from rejectDisallowedBrowserOrigin: these reach the
    // router, and a preflight is answered for a route that takes no writes.
    const { app, frame } = await deck()
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await app.fetch(
        new Request(url(`${frame.path}deck.css`), { method, headers: { origin: "null" } })
      )
      expect(response.status, method).toBe(403)
    }
  })

  test("opens only in a frame, never as a page of its own", async () => {
    // Reproduce by dropping the sec-fetch-dest check from the frame route: the deck opens as a page
    // on the API's origin, where its sandbox still lets it show dialogs.
    const { app, frame } = await deck()
    const page = await app.fetch(
      new Request(url(`${frame.path}index.html`), { headers: { "sec-fetch-dest": "document" } })
    )
    expect(page.status).toBe(404)
    expectFrameHeaders(page, "document")
    const framed = await app.fetch(
      new Request(url(`${frame.path}index.html`), { headers: { "sec-fetch-dest": "iframe" } })
    )
    expect(framed.status).toBe(200)
  })

  test("serves a file's heads, ranges, and revalidations under the frame's headers", async () => {
    // Reproduce by returning the file response as createFileContentResponse builds it (each of
    // these then carries the file routes' policy, not the frame's), or by not handing it the
    // request (the range is answered in full).
    const { app, frame } = await deck()
    const css = url(`${frame.path}deck.css`)
    const etag = (await app.fetch(new Request(css))).headers.get("etag") ?? ""
    const answers = {
      head: await app.fetch(new Request(css, { method: "HEAD" })),
      range: await app.fetch(new Request(css, { headers: { range: "bytes=0-5" } })),
      unsatisfiable: await app.fetch(new Request(css, { headers: { range: "bytes=999-" } })),
      unchanged: await app.fetch(new Request(css, { headers: { "if-none-match": etag } })),
      entry: await app.fetch(new Request(url(`${frame.path}index.html`), { method: "HEAD" })),
    }
    expect(answers.head.status).toBe(200)
    expect(await answers.head.text()).toBe("")
    expect(answers.range.status).toBe(206)
    expect(await answers.range.text()).toBe(".slide")
    expect(answers.unsatisfiable.status).toBe(416)
    expect(answers.unchanged.status).toBe(304)
    expect(answers.entry.status).toBe(200)
    expect(answers.entry.headers.get("content-type")).toBe("text/html; charset=utf-8")
    for (const [label, response] of Object.entries(answers)) {
      expectFrameHeaders(response, label)
      if (label !== "unsatisfiable") {
        expect(response.headers.get("cache-control"), label).toBe("private, no-cache")
      }
    }
  })

  test("answers 404, not an error, once a file's blob is gone", async () => {
    // Reproduce by opening the entry with blobStorage.open() in the frame route again: the missing
    // blob throws, and the deck's page fails with a 500.
    const { app, blobStorage, published, frame } = await deck()
    const gone = new Set<string>(
      published.version.files.map((file: { file: { blobId: string } }) => file.file.blobId)
    )
    const { open, stat } = blobStorage
    blobStorage.stat = async (blobId) => (gone.has(blobId) ? null : stat.call(blobStorage, blobId))
    blobStorage.open = async (blobId) => {
      if (gone.has(blobId)) throw new BlobStorageError(`[BlobStorage] Unknown blob '${blobId}'`)
      return open.call(blobStorage, blobId)
    }
    for (const path of ["index.html", "deck.css"]) {
      const response = await app.fetch(new Request(url(`${frame.path}${path}`)))
      expect(response.status, path).toBe(404)
      expectFrameHeaders(response, path)
    }
  })
})

/** Keeps a ready proxy of the recording with `digest`, and returns the name a frame plays it by. */
async function readyProxy(fixture: Fixture, digest: string, body: string): Promise<string> {
  const proxy = await fixture.blobStorage.put({
    body: new TextEncoder().encode(body),
    fileName: "clip.proxy.mp4",
    mediaType: "video/mp4",
  })
  const pending = { status: "pending" } as const
  await artifactStorage(fixture.storage).putMedia({
    projectId: PROJECT_ID,
    digest,
    parts: {
      probe: pending,
      proxy: { status: "ready", file: proxy },
      poster: pending,
      filmstrip: pending,
      waveform: pending,
      cuts: pending,
      transcript: pending,
    },
    attempts: 1,
    updatedAt: new Date(),
  })
  return proxy.digest.replace(/^sha256:/, "").slice(0, 16)
}

describe("a video's frame", () => {
  const SCENE = `<template>
  <div data-composition-id="intro" data-width="1280" data-height="720"><h1>Hello</h1></div>
</template>`
  const INDEX = `<!doctype html>
<html><head><title>Film</title></head><body>
<div data-composition-id="main" data-width="1280" data-height="720">
  <div id="intro" data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="2"></div>
</div>
</body></html>`

  // Reproduce by leaving `video` out of frameLayout in frames/entries.ts: the mint answers 409.
  test("serves its entry with its runtime and HyperFrames' own, its scenes as they are", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const film = await publish(fixture, alice, "video", [
      await fixture.put("index.html", INDEX, "text/html"),
      await fixture.put("scenes/intro.html", SCENE, "text/html"),
    ])
    const minted = await mint(fixture, alice, film.artifact.id)
    expect(minted.status).toBe(200)
    const { path } = (await minted.json()) as { path: string }

    // No kit: a video shows as HyperFrames renders it.
    const html = await (await fixture.app.fetch(new Request(url(`${path}index.html`)))).text()
    expect(html).toContain(
      '<head><script src="__sixb/video.js"></script><script src="__sixb/hyperframes.js"></script><title>'
    )
    expect(html).not.toContain("stylesheet")

    const scene = await fixture.app.fetch(new Request(url(`${path}scenes/intro.html`)))
    expect(await scene.text()).toBe(SCENE)

    const runtime = await fixture.app.fetch(new Request(url(`${path}__sixb/hyperframes.js`)))
    expectFrameHeaders(runtime, "hyperframes.js")
    expect(runtime.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
    const body = await runtime.text()
    expect(body).toStartWith(
      `/*! HyperFrames runtime ${HYPERFRAMES_VERSION}, from @hyperframes/core`
    )
    expect(body).toContain('"hf-preview"')
  })

  // Reproduce by dropping `rewriteVideoProxies` from frameResponse: the scene keeps playing the
  // original once its proxy is ready.
  test("plays each recording's proxy once it is ready, by its own name, in its scenes too", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const clip = await fixture.put("media/clip.mov", "the original, 2 GB", "video/quicktime")
    const scene = SCENE.replace("<h1>Hello</h1>", '<video src="../media/clip.mov" muted></video>')
    const film = await publish(fixture, alice, "video", [
      await fixture.put(
        "index.html",
        INDEX.replace('data-height="720">', 'data-height="720" data-duration="2">').replace(
          "</div>\n</body>",
          '<audio src="media/clip.mov"></audio></div>\n</body>'
        ),
        "text/html"
      ),
      await fixture.put("scenes/intro.html", scene, "text/html"),
      clip,
    ])
    const minted = await mint(fixture, alice, film.artifact.id)
    const { path } = (await minted.json()) as { path: string }
    const read = async (file: string) =>
      fixture.app.fetch(
        new Request(url(`${path}${file}`), { headers: { "sec-fetch-dest": "video" } })
      )

    // Until it is ready, every recording plays its original.
    expect(await (await read("scenes/intro.html")).text()).toBe(scene)

    const name = await readyProxy(fixture, clip.file.digest, "the proxy, 20 MB")

    // The path stays as written: HyperFrames resolves it from the scene's folder as before.
    expect(await (await read("scenes/intro.html")).text()).toContain(
      `<video src="../media/clip.mov?sixb-proxy=${name}" muted>`
    )
    expect(await (await read("index.html")).text()).toContain(
      `<audio src="media/clip.mov?sixb-proxy=${name}">`
    )

    const played = await read(`media/clip.mov?sixb-proxy=${name}`)
    expect(played.headers.get("content-type")).toBe("video/mp4")
    expect(await played.text()).toBe("the proxy, 20 MB")
    // The original's address keeps serving the original, and a name that is not the proxy's none.
    expect(await (await read("media/clip.mov")).text()).toBe("the original, 2 GB")
    expect((await read("media/clip.mov?sixb-proxy=0000000000000000")).status).toBe(404)
  })

  // Reproduce by leaving the frame's targets out of videoRecordings, or serving a lent file's
  // proxy only for the video's own files in frameResponse: the scene keeps playing the borrowed
  // 4K original, and the proxy's address answers 404. Drop the target check from the lent branch,
  // and a reader issued no target for the footage gets its proxy all the same.
  test("plays a recording another artifact lends it through its proxy, while its reader may read it", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const clip = await fixture.put("clip.mov", "the original, 4K", "video/quicktime")
    const footage = await publish(fixture, alice, "file", [clip])
    const id = footage.artifact.id
    const scene = SCENE.replace(
      "<h1>Hello</h1>",
      `<video src="artifact:${id}/clip.mov" muted></video>`
    )
    const film = await publish(fixture, alice, "video", [
      await fixture.put("index.html", INDEX, "text/html"),
      await fixture.put("scenes/intro.html", scene, "text/html"),
    ])
    const minted = await mint(fixture, alice, film.artifact.id)
    const { path } = (await minted.json()) as { path: string }
    const read = async (frame: string, file: string) =>
      fixture.app.fetch(
        new Request(url(`${frame}${file}`), { headers: { "sec-fetch-dest": "video" } })
      )
    const lent = `__sixb/ref/${id}@latest/clip.mov`

    // Until its proxy is ready, the borrowed recording plays its original.
    expect(await (await read(path, "scenes/intro.html")).text()).toContain(
      `<video src="../${lent}" muted data-sixb-ref="">`
    )
    expect(await (await read(path, lent)).text()).toBe("the original, 4K")

    const name = await readyProxy(fixture, clip.file.digest, "the proxy, 720p")
    expect(await (await read(path, "scenes/intro.html")).text()).toContain(
      `<video src="../${lent}?sixb-proxy=${name}" muted data-sixb-ref="">`
    )
    const played = await read(path, `${lent}?sixb-proxy=${name}`)
    expect(played.headers.get("content-type")).toBe("video/mp4")
    expect(await played.text()).toBe("the proxy, 720p")
    expect(await (await read(path, lent)).text()).toBe("the original, 4K")
    expect((await read(path, `${lent}?sixb-proxy=0000000000000000`)).status).toBe(404)

    // A reader who may read the film but not the footage is issued no target for it: their frame
    // serves neither the original nor its proxy, and names neither.
    const artifacts = artifactStorage(fixture.storage)
    const version = await artifacts.getVersion({
      projectId: PROJECT_ID,
      artifactId: film.artifact.id,
      version: 1,
    })
    if (!version) throw new Error("Expected the film's version.")
    const unlent = await createArtifactFrame({
      projectId: PROJECT_ID,
      storage: artifacts,
      version,
      read: async () => null,
    })
    const html = await (await read(unlent.path, "scenes/intro.html")).text()
    expect(html).toContain('<video muted data-sixb-ref="unavailable">')
    expect(html).not.toContain("sixb-proxy")
    expect((await read(unlent.path, lent)).status).toBe(404)
    expect((await read(unlent.path, `${lent}?sixb-proxy=${name}`)).status).toBe(404)
  })

  test("lets the runtime load from the frame alone, and play its version's media", async () => {
    // Its scenes and recordings are the version's files: the policy needs nothing beyond them.
    const { app, frame } = await deck()
    const response = await app.fetch(new Request(url(`${frame.path}__sixb/hyperframes.js`)))
    const policy = response.headers.get("content-security-policy") ?? ""
    const base = `http://api.localhost${frame.path}`
    expect(policy).toContain(`script-src ${base} 'unsafe-inline'`)
    expect(policy).toContain(`media-src ${base} data: blob:`)
    expect(policy).toContain(`connect-src ${base}`)
    expect(policy).toContain("sandbox allow-scripts allow-modals")
    expect(policy).not.toContain("allow-same-origin")
  })
})

describe("a frame for anything but a deck", () => {
  test("is refused when asked for, and served by no link", async () => {
    // Reproduce by dropping the kind check from createArtifactFrame (the mint answers 200 and the
    // call resolves) or from resolveArtifactFrame (the link serves document.md as a page, kit and
    // all).
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const notes = await publish(fixture, alice, "document", [
      await fixture.put("document.md", "# Notes\n\nNothing to present.\n", "text/markdown"),
    ])
    const minted = await mint(fixture, alice, notes.artifact.id)
    expect(minted.status).toBe(409)
    expect(await minted.json()).toEqual({
      error: `[Sixb] '${notes.artifact.id}' is a document, which does not open in a frame. Read its files instead.`,
      code: "artifact_kind_mismatch",
    })

    const artifacts = artifactStorage(fixture.storage)
    const version = await artifacts.getVersion({
      projectId: PROJECT_ID,
      artifactId: notes.artifact.id,
      version: 1,
    })
    if (!version) throw new Error("Expected the document's version.")
    await expect(
      createArtifactFrame({ projectId: PROJECT_ID, storage: artifacts, version })
    ).rejects.toMatchObject({ code: "artifact_kind_mismatch" })

    // A link for it all the same, such as one stored before only decks had frames, serves nothing.
    const token = "a".repeat(43)
    await artifacts.createFrameGrant({
      projectId: PROJECT_ID,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      artifactId: notes.artifact.id,
      version: 1,
      filesDigest: "f".repeat(64),
      targets: [],
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
    const served = await fixture.app.fetch(
      new Request(url(`/api/artifact-frames/${token}/document.md`))
    )
    expect(served.status).toBe(404)
  })
})

describe("a deck's images from other artifacts", () => {
  const SVG = "<svg xmlns='http://www.w3.org/2000/svg'/>"

  /** Publishes a deck that shows `markup` on its one slide. */
  async function deckShowing(
    fixture: Fixture,
    as: Session,
    markup: string,
    files: Awaited<ReturnType<Fixture["put"]>>[] = []
  ) {
    const deck = await publish(fixture, as, "slides", [
      await fixture.put("index.html", `<section class="slide">${markup}</section>`, "text/html"),
      ...files,
    ])
    const minted = await mint(fixture, as, deck.artifact.id)
    expect(minted.status).toBe(200)
    return ((await minted.json()) as { path: string }).path
  }

  test("are served under its frame, those it shows and no others, while its reader may read them", async () => {
    // Reproduce by matching a lent file on its artifact, version, and revision alone in the frame
    // route: the lender's other files are served too.
    const fixture = createApp()
    const { app, put } = fixture
    const alice = await session(fixture.storage, "alice")
    const figures = (
      await publish(fixture, alice, "slides", [
        await put("index.html", '<section class="slide"><h1>Figures</h1></section>', "text/html"),
        await put("img/flow.svg", SVG, "image/svg+xml"),
        await put("img/other.svg", SVG, "image/svg+xml"),
      ])
    ).artifact.id
    const appendix = (
      await publish(fixture, alice, "slides", [
        await put("index.html", '<section class="slide"><h1>Appendix</h1></section>', "text/html"),
        await put("img/map.svg", SVG, "image/svg+xml"),
      ])
    ).artifact.id
    const deck = await publish(fixture, alice, "slides", [
      await put(
        "index.html",
        `<section class="slide"><img src="artifact:${figures}/img/flow.svg" alt=""><img src="artifact:${appendix}/img/map.svg" alt=""></section>`,
        "text/html"
      ),
    ])
    // The appendix is gone by the time the deck is opened: its reader can no longer see the map.
    await remove(fixture, alice, appendix)
    const frame = (await (await mint(fixture, alice, deck.artifact.id)).json()) as { path: string }

    const html = await (await app.fetch(new Request(url(`${frame.path}index.html`)))).text()
    expect(html).toContain(
      `<img src="__sixb/ref/${figures}@latest/img/flow.svg" alt="" data-sixb-ref="">`
    )
    expect(html).toContain('<img alt="" data-sixb-ref="unavailable">')

    const shown = await app.fetch(
      new Request(url(`${frame.path}__sixb/ref/${figures}@latest/img/flow.svg`))
    )
    expect(shown.status).toBe(200)
    expect(shown.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
    // The same artifact's other files, and its entry, are not the deck's to show.
    for (const path of [
      `${figures}@latest/img/other.svg`,
      `${figures}@latest/index.html`,
      `${appendix}@latest/img/map.svg`,
    ]) {
      expect((await app.fetch(new Request(url(`${frame.path}__sixb/ref/${path}`)))).status).toBe(
        404
      )
    }
  })

  // Guard proofs: drop the revision check from resolveArtifactFrame, and the frame serves the
  // deck's new slides under the link issued for its old ones. Check a lent file's revision against
  // the one the frame was issued with in the frame route, and the figure written since answers 404
  // instead of showing as it is now; serve a pinned figure from the lender's latest version, and it
  // shows what was written after the version it names.
  test("serve one revision of the deck, and its figures as their addresses name them", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const figures = await publish(fixture, alice, "slides", [
      await fixture.put("index.html", '<section class="slide"></section>', "text/html"),
      await fixture.put("flow.svg", SVG, "image/svg+xml"),
    ])
    const id = figures.artifact.id
    const markup = `<img src="artifact:${id}/flow.svg" alt=""><img src="artifact:${id}@1/flow.svg" alt="">`
    await freeze(fixture, alice, id, 1)
    const deck = await publish(fixture, alice, "slides", [
      await fixture.put("index.html", `<section class="slide">${markup}</section>`, "text/html"),
    ])
    const frame = (
      (await (await mint(fixture, alice, deck.artifact.id)).json()) as { path: string }
    ).path
    const fetch = (path: string) => fixture.app.fetch(new Request(url(`${frame}${path}`)))
    const html = await (await fetch("index.html")).text()
    expect(html).toContain(`<img src="__sixb/ref/${id}@latest/flow.svg" alt="" data-sixb-ref="">`)
    expect(html).toContain(`<img src="__sixb/ref/${id}@1/flow.svg" alt="" data-sixb-ref="">`)

    // The figure is written again, in a version 2: the unpinned address follows it, the pinned
    // one keeps showing version 1.
    const drawn = "<svg xmlns='http://www.w3.org/2000/svg'><g/></svg>"
    await rewrite(fixture, alice, id, "slides", [
      await fixture.put("index.html", '<section class="slide"></section>', "text/html"),
      await fixture.put("flow.svg", drawn, "image/svg+xml"),
    ])
    const latest = await fetch(`__sixb/ref/${id}@latest/flow.svg`)
    expect(latest.status).toBe(200)
    expect(await latest.text()).toBe(drawn)
    const pinned = await fetch(`__sixb/ref/${id}@1/flow.svg`)
    expect(pinned.status).toBe(200)
    expect(await pinned.text()).toBe(SVG)
    expect((await fetch(`__sixb/ref/${id}@2/flow.svg`)).status).toBe(404)
    expect((await fetch("index.html")).status).toBe(200)

    // The deck is written again: its link serves nothing, and a new one serves the new slides.
    await rewrite(fixture, alice, deck.artifact.id, "slides", [
      await fixture.put("index.html", '<section class="slide">New</section>', "text/html"),
    ])
    expect((await fetch("index.html")).status).toBe(404)
  })

  test("stop being served once the artifact lending them is deleted", async () => {
    // Reproduce by dropping the missing-lender check from the frame route: the route fails on the
    // deleted version instead of answering 404.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const figures = await publish(fixture, alice, "file", [
      await fixture.put("flow.svg", SVG, "image/svg+xml"),
    ])
    const frame = await deckShowing(
      fixture,
      alice,
      `<img src="artifact:${figures.artifact.id}/flow.svg" alt="">`
    )
    const lent = url(`${frame}__sixb/ref/${figures.artifact.id}@latest/flow.svg`)
    expect((await fixture.app.fetch(new Request(lent))).status).toBe(200)

    await remove(fixture, alice, figures.artifact.id)
    const response = await fixture.app.fetch(new Request(lent))
    expect(response.status).toBe(404)
    expectFrameHeaders(response, "lent")
  })

  test("are found by the address the browser reads, entities decoded", async () => {
    // Reproduce by matching the src attribute as written in rewriteFrameReferences: `&amp;` is not
    // the `&` publishing recorded, and the image is drawn unavailable.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const figures = await publish(fixture, alice, "file", [
      await fixture.put("q3&q4.svg", SVG, "image/svg+xml"),
    ])
    const id = figures.artifact.id
    const frame = await deckShowing(
      fixture,
      alice,
      `<img src="artifact:${id}/q3&amp;q4.svg" alt="">`
    )

    const html = await (await fixture.app.fetch(new Request(url(`${frame}index.html`)))).text()
    expect(html).toContain(
      `<img src="__sixb/ref/${id}@latest/q3%26q4.svg" alt="" data-sixb-ref="">`
    )
    const shown = await fixture.app.fetch(
      new Request(url(`${frame}__sixb/ref/${id}@latest/q3%26q4.svg`))
    )
    expect(shown.status).toBe(200)
  })

  test("play videos and sounds, with their posters and captions, a byte range at a time", async () => {
    // Reproduce by reading and rewriting `img[src]` alone, or dropping `track` from
    // HTML_FILE_ATTRIBUTES: publishing records no reference for the clip or its captions, the frame
    // is issued no target for them, and the slide keeps the `artifact:` address.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const clip = "0123456789".repeat(10)
    const media = await publish(fixture, alice, "slides", [
      await fixture.put("index.html", '<section class="slide"></section>', "text/html"),
      await fixture.put("clip.mp4", clip, "video/mp4"),
      await fixture.put("poster.svg", SVG, "image/svg+xml"),
      await fixture.put("captions.vtt", "WEBVTT\n", "text/vtt"),
      await fixture.put("theme.mp3", "ID3", "audio/mpeg"),
    ])
    const id = media.artifact.id
    const frame = await deckShowing(
      fixture,
      alice,
      [
        `<video controls poster="artifact:${id}/poster.svg"><source src="artifact:${id}/clip.mp4" type="video/mp4"><track kind="captions" src="artifact:${id}/captions.vtt"></video>`,
        `<audio controls src="artifact:${id}/theme.mp3"></audio>`,
      ].join("")
    )

    const html = await (await fixture.app.fetch(new Request(url(`${frame}index.html`)))).text()
    const lent = `__sixb/ref/${id}@latest`
    expect(html).toContain(
      `<video controls poster="${lent}/poster.svg" data-sixb-ref=""><source src="${lent}/clip.mp4" type="video/mp4" data-sixb-ref=""><track kind="captions" src="${lent}/captions.vtt" data-sixb-ref=""></video>`
    )
    expect(html).toContain(`<audio controls src="${lent}/theme.mp3" data-sixb-ref=""></audio>`)
    const captions = await fixture.app.fetch(new Request(url(`${frame}${lent}/captions.vtt`)))
    expect(captions.status).toBe(200)

    // A media element asks for the clip a piece at a time, to seek in it.
    const piece = await fixture.app.fetch(
      new Request(url(`${frame}${lent}/clip.mp4`), {
        headers: { range: "bytes=10-19", "sec-fetch-dest": "video" },
      })
    )
    expect(piece.status).toBe(206)
    expect(piece.headers.get("content-type")).toBe("video/mp4")
    expect(piece.headers.get("content-range")).toBe(`bytes 10-19/${clip.length}`)
    expect(await piece.text()).toBe("0123456789")
  })

  // A deck's clips are capped at a size a frame plays as they are, and shown full screen: a proxy
  // would cost them their quality, and swapping the bytes under a page that loaded them breaks a
  // clip that plays. Reproduce by serving a ready proxy in frameResponse.
  test("play a video's original, its own or lent, even once a proxy is derived", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const clip = await fixture.put("clip.mov", "the original, 2 GB", "video/quicktime")
    const media = await publish(fixture, alice, "file", [clip])
    const id = media.artifact.id
    const frame = await deckShowing(
      fixture,
      alice,
      `<video src="artifact:${id}/clip.mov"></video>`,
      [{ path: "own.mov", file: clip.file }]
    )
    const lent = `${frame}__sixb/ref/${id}@latest/clip.mov`
    const played = async (path: string) => {
      const response = await fixture.app.fetch(
        new Request(url(path), { headers: { "sec-fetch-dest": "video" } })
      )
      return { type: response.headers.get("content-type"), body: await response.text() }
    }
    expect(await played(lent)).toEqual({ type: "video/quicktime", body: "the original, 2 GB" })

    const proxy = await fixture.blobStorage.put({
      body: new TextEncoder().encode("the proxy, 20 MB"),
      fileName: "clip.proxy.mp4",
      mediaType: "video/mp4",
    })
    const pending = { status: "pending" } as const
    await artifactStorage(fixture.storage).putMedia({
      projectId: PROJECT_ID,
      digest: clip.file.digest,
      parts: {
        probe: pending,
        proxy: { status: "ready", file: proxy },
        poster: pending,
        filmstrip: pending,
        waveform: pending,
        cuts: pending,
        transcript: pending,
      },
      attempts: 1,
      updatedAt: new Date(),
    })

    const original = { type: "video/quicktime", body: "the original, 2 GB" }
    expect(await played(lent)).toEqual(original)
    expect(await played(`${frame}own.mov`)).toEqual(original)
  })

  test("mark a video unavailable when its clip is, whatever its poster", async () => {
    // Reproduce by marking each attribute as it is rewritten in rewriteFrameReferences: the
    // poster, rewritten after the clip, marks the video available, and it plays nothing.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const posters = await publish(fixture, alice, "file", [
      await fixture.put("poster.svg", SVG, "image/svg+xml"),
    ])
    const clips = await publish(fixture, alice, "file", [
      await fixture.put("clip.mp4", "clip", "video/mp4"),
    ])
    const deck = await publish(fixture, alice, "slides", [
      await fixture.put(
        "index.html",
        `<section class="slide"><video src="artifact:${clips.artifact.id}/clip.mp4" poster="artifact:${posters.artifact.id}/poster.svg"></video></section>`,
        "text/html"
      ),
    ])
    await remove(fixture, alice, clips.artifact.id)
    const frame = (await (await mint(fixture, alice, deck.artifact.id)).json()) as { path: string }

    const html = await (await fixture.app.fetch(new Request(url(`${frame.path}index.html`)))).text()
    expect(html).toContain(
      `<video poster="__sixb/ref/${posters.artifact.id}@latest/poster.svg" data-sixb-ref="unavailable"></video>`
    )
  })
})

describe("preparing a check", () => {
  async function prepare({ app }: Fixture, as: Session, artifactId: string) {
    return app.fetch(
      new Request(url(`/api/artifacts/${artifactId}/versions/latest/check`), {
        method: "POST",
        headers: as.mutationHeaders,
      })
    )
  }

  test("hands over the version's frame and the themes its reader sees it in, to its readers only", async () => {
    const { published, alice, ...fixture } = await deck()
    const response = await prepare(fixture, alice, published.artifact.id)
    expect(response.status).toBe(200)
    const { revision, check } = await response.json()
    expect(revision).toBe(1)
    expect(check).toMatchObject({ layout: "deck", entry: "index.html" })
    expect(Object.keys(check.themes)).toEqual(["light", "dark"])
    const entry = await fixture.app.fetch(new Request(url(`${check.frame}index.html`)))
    expect(await entry.text()).toContain("Q3 review")

    const bob = await session(fixture.storage, "bob")
    expect((await prepare(fixture, bob, published.artifact.id)).status).toBe(403)
  })

  test("draws a canvas on the app's surface, in light mode, its theme on its boards alone", async () => {
    // Reproduce by drawing the whole overview in the canvas's theme: one that pins dark is checked
    // on a dark surface, which no reader in a light app opens it on.
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const items = [
      { id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 },
      { id: "why", type: "note", x: 0, y: 900, w: 280, text: "Ask <why> first" },
    ]
    const { artifact } = await publish(fixture, alice, "canvas", [
      await fixture.put("canvas.json", JSON.stringify({ items }), "application/json"),
      await fixture.put("welcome.html", "<h1>Welcome</h1>", "text/html"),
      await fixture.put(
        "theme.json",
        JSON.stringify({ mode: "dark", tokens: { "--card": "#101827" } }),
        "application/json"
      ),
    ])

    const { check } = await (await prepare(fixture, alice, artifact.id)).json()
    expect(check).toMatchObject({
      layout: "canvas",
      boards: [{ id: "welcome", file: "welcome.html", w: 390, h: 844 }],
      overview: { width: 1440, height: 900 },
    })
    expect(Object.keys(check.themes)).toEqual(["dark"])
    expect(check.themes.dark.tokens["--card"]).toBe("#101827")

    const { html } = check.overview
    const rule = (selector: string) =>
      html.split("\n").find((line: string) => line.startsWith(`${selector} {`)) ?? ""
    expect(html).toContain('<img src="boards/welcome.png"')
    expect(html).toContain("Ask &lt;why&gt; first")
    expect(rule(":root")).not.toContain("#101827")
    expect(rule(".surface")).toContain("--card: #101827;")
  })

  test("has nothing for a kind the app draws itself", async () => {
    const fixture = createApp()
    const alice = await session(fixture.storage, "alice")
    const { artifact } = await publish(fixture, alice, "document", [
      await fixture.put("document.md", "# Notes\n", "text/markdown"),
    ])
    const { check } = await (await prepare(fixture, alice, artifact.id)).json()
    expect(check).toEqual({ layout: null })
  })
})

describe("injecting the kit and the runtime", () => {
  const tag = '<link rel="stylesheet" href="__sixb/deck.css">'

  test("goes in the head, else the html element, else after the doctype", () => {
    expect(injectFrameAssets("<html><head><meta charset=utf-8></head></html>", "deck")).toStartWith(
      `<html><head>${tag}`
    )
    expect(injectFrameAssets('<html lang="en"><body></body></html>', "deck")).toStartWith(
      `<html lang="en">${tag}`
    )
    expect(
      injectFrameAssets("<!DOCTYPE html>\n<section class=slide></section>", "deck")
    ).toStartWith(`<!DOCTYPE html>${tag}`)
  })

  test("finds the head and the html element as elements, not as text in a comment or a script", () => {
    // Reproduce by choosing the element with a regular expression over the text again: it finds
    // the comment's <head> and the string's <html>, the rewriter finds neither element, and the
    // deck gets no kit and no runtime.
    for (const [html, start] of [
      ['<!-- uses <head> later --><section class="slide"></section>', tag],
      [
        '<!doctype html><script>"<html lang=en>"</script><section class="slide"></section>',
        `<!doctype html>${tag}`,
      ],
    ] as const) {
      const injected = injectFrameAssets(html, "deck")
      expect(injected, html).toStartWith(start)
      expect(injected.match(/__sixb\/runtime\.js/g), html).toHaveLength(1)
    }
  })
})
